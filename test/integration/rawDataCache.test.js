/**
 * Integration Test: rawDataCache
 *
 * Tests cursor-based pagination against real subgraph.
 * Verifies:
 * 1. Cursor fetch returns data for a small block range
 * 2. transaction_: { blockNumber_gte, blockNumber_lte } combined filter works
 * 3. Incremental backward fetch merges correctly with no duplicates
 * 4. Forward-only append path works
 *
 * Run: node test/integration/rawDataCache.test.js
 *
 * Requires: UNISWAP_SUBGRAPH_URL_BASE in .env
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { ensureSwapsCached, readCachedSwaps } from '../../services/rawDataCache/swapCache.js';
import { getIndexerBlock } from '../../services/rawDataCache/cursorFetch.js';
import { rawDataPath, loadMeta } from '../../services/rawDataCache/helpers.js';
import { uniswapSubgraphUrl } from '../../config/urls.js';

// Use a known active pool on Base (USDC/WETH 0.05%)
const POOL = '0xd0b53D9277642d899DF5C87A3966A349A798F224';
const CHAIN = 'base';

let passed = 0;
let failed = 0;

function test(name, fn) {
  return fn()
    .then(() => { passed++; console.log(`  PASS: ${name}`); })
    .catch(err => { failed++; console.error(`  FAIL: ${name}`, err.message); });
}

async function cleanup() {
  const basePath = rawDataPath(CHAIN, 'uniswap', POOL);
  try { fs.unlinkSync(basePath + '.ndjson'); } catch {}
  try { fs.unlinkSync(basePath + '.meta.json'); } catch {}
}

async function run() {
  console.log('rawDataCache Integration Test');
  console.log('='.repeat(50));

  if (!uniswapSubgraphUrl[CHAIN]) {
    console.log('SKIP: UNISWAP_SUBGRAPH_URL_BASE not set');
    return;
  }

  await cleanup();

  // Get a recent indexer block to work with
  const indexerBlock = await getIndexerBlock(uniswapSubgraphUrl[CHAIN]);
  console.log(`Indexer block: ${indexerBlock}`);

  // Use a small window (500 blocks = ~16 min on Base)
  const SMALL_WINDOW = 500;
  const blockStart = indexerBlock - SMALL_WINDOW;

  await test('initial fetch populates cache', async () => {
    await ensureSwapsCached(CHAIN, POOL, blockStart, indexerBlock);
    const records = await readCachedSwaps(CHAIN, POOL, blockStart, indexerBlock);
    console.log(`    Got ${records.length} swaps for ${SMALL_WINDOW} blocks`);
    if (records.length === 0) throw new Error('Expected at least some swaps');

    // Verify meta was created
    const basePath = rawDataPath(CHAIN, 'uniswap', POOL);
    const meta = loadMeta(basePath + '.meta.json');
    if (!meta) throw new Error('Meta file not created');
    if (meta.oldestBlock !== blockStart) throw new Error(`oldestBlock mismatch: ${meta.oldestBlock} vs ${blockStart}`);
    if (meta.recordCount !== records.length) throw new Error(`recordCount mismatch: ${meta.recordCount} vs ${records.length}`);
  });

  await test('cache hit does not re-fetch', async () => {
    const basePath = rawDataPath(CHAIN, 'uniswap', POOL);
    const metaBefore = loadMeta(basePath + '.meta.json');
    const tsBefore = metaBefore.lastUpdated;

    // Small delay so timestamp would change if re-fetched
    await new Promise(r => setTimeout(r, 50));

    await ensureSwapsCached(CHAIN, POOL, blockStart, indexerBlock);
    const metaAfter = loadMeta(basePath + '.meta.json');
    if (metaAfter.lastUpdated !== tsBefore) {
      throw new Error('Meta was updated — should have been a cache hit');
    }
  });

  await test('backward extension merges without duplicates', async () => {
    const basePath = rawDataPath(CHAIN, 'uniswap', POOL);
    const metaBefore = loadMeta(basePath + '.meta.json');
    const countBefore = metaBefore.recordCount;

    // Extend backward by 300 blocks
    const newStart = blockStart - 300;
    await ensureSwapsCached(CHAIN, POOL, newStart, indexerBlock);

    const allRecords = await readCachedSwaps(CHAIN, POOL, newStart, indexerBlock);
    console.log(`    Got ${allRecords.length} swaps after backward extension (was ${countBefore})`);

    if (allRecords.length < countBefore) {
      throw new Error(`Record count decreased: ${allRecords.length} < ${countBefore}`);
    }

    // Check no duplicate IDs
    const ids = allRecords.map(r => r.id);
    const uniqueIds = new Set(ids);
    if (ids.length !== uniqueIds.size) {
      throw new Error(`Found ${ids.length - uniqueIds.size} duplicate IDs`);
    }

    // Verify meta updated
    const metaAfter = loadMeta(basePath + '.meta.json');
    if (metaAfter.oldestBlock > newStart) {
      throw new Error(`oldestBlock not updated: ${metaAfter.oldestBlock} > ${newStart}`);
    }
  });

  await test('forward-only append path', async () => {
    // Re-query indexer to get a fresh (possibly advanced) block
    const freshIndexer = await getIndexerBlock(uniswapSubgraphUrl[CHAIN]);
    const basePath = rawDataPath(CHAIN, 'uniswap', POOL);
    const metaBefore = loadMeta(basePath + '.meta.json');

    if (freshIndexer <= metaBefore.newestBlock) {
      console.log('    (indexer has not advanced — skipping forward test)');
      return;
    }

    const countBefore = metaBefore.recordCount;

    // Request up to freshIndexer — should trigger forward-only append
    const newStart = blockStart - 300; // same start as before
    await ensureSwapsCached(CHAIN, POOL, newStart, freshIndexer);

    const metaAfter = loadMeta(basePath + '.meta.json');
    console.log(`    Records: ${countBefore} → ${metaAfter.recordCount} (newestBlock ${metaBefore.newestBlock} → ${metaAfter.newestBlock})`);
    if (metaAfter.recordCount < countBefore) {
      throw new Error(`Record count decreased after forward fetch`);
    }
    if (metaAfter.newestBlock < metaBefore.newestBlock) {
      throw new Error(`newestBlock went backwards`);
    }
  });

  await test('records have expected fields from blockFields', async () => {
    const records = await readCachedSwaps(CHAIN, POOL, blockStart, indexerBlock);
    if (records.length === 0) throw new Error('No records to check');
    const sample = records[0];
    const requiredFields = ['id', 'timestamp', 'amount0', 'amount1', 'sqrtPriceX96', 'tick', 'logIndex', 'transaction'];
    for (const f of requiredFields) {
      if (!(f in sample)) throw new Error(`Missing field: ${f}`);
    }
    if (!sample.transaction?.blockNumber) throw new Error('Missing transaction.blockNumber');
  });

  await cleanup();

  console.log('='.repeat(50));
  console.log(`Results: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
