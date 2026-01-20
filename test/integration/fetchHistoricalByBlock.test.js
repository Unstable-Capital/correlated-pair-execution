/**
 * Integration Test: fetchHistoricalByBlock
 *
 * Tests the block-based historical fetcher against live The Graph data.
 *
 * Run with: node test/integration/fetchHistoricalByBlock.test.js
 *
 * Environment variables:
 *   CHAIN - Chain to test (base, mainnet). Default: base
 *   POOL_ADDRESS - Pool address. Default: wstETH/WETH on Base
 *   WINDOW_BLOCKS - Number of blocks to fetch. Default: 500
 */

import 'dotenv/config';
import assert from 'assert';
import fs from 'fs';
import { fetchHistoricalByBlock } from '../../services/fetchHistorical.js';
import { JsonRpcProvider } from 'ethers';
import { rpcUrl } from '../../config/urls.js';

// Configuration
const CHAIN = process.env.CHAIN || 'base';
const POOL_ADDRESS = process.env.POOL_ADDRESS || '0xd0b53D9277642d899DF5C87A3966A349A798F224';
const WINDOW_BLOCKS = Number(process.env.WINDOW_BLOCKS) || 500;

function test(name, fn) {
  try {
    fn();
    console.log(`✓ ${name}`);
    return true;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    return false;
  }
}

async function runTests() {
  console.log('='.repeat(60));
  console.log('fetchHistoricalByBlock Integration Test');
  console.log('='.repeat(60));
  console.log(`Chain: ${CHAIN}`);
  console.log(`Pool: ${POOL_ADDRESS}`);
  console.log(`Window: ${WINDOW_BLOCKS} blocks`);
  console.log();

  let passed = 0;
  let failed = 0;

  // Get current block number
  console.log('Getting current block number...');
  const provider = new JsonRpcProvider(rpcUrl[CHAIN]);
  const currentBlock = await provider.getBlockNumber();
  console.log(`Current block: ${currentBlock}`);

  const startBlock = currentBlock - WINDOW_BLOCKS;
  console.log(`Fetching from block ${startBlock} to ${currentBlock}\n`);

  // Create temp file
  const tempFile = `/tmp/test_fetch_by_block_${Date.now()}.ndjson`;

  try {
    // Fetch historical data
    console.log('-'.repeat(60));
    console.log('Fetching historical swaps by block...');
    console.log('-'.repeat(60));

    const swaps = await fetchHistoricalByBlock(
      tempFile,
      POOL_ADDRESS,
      WINDOW_BLOCKS,
      CHAIN,
      currentBlock
    );

    console.log(`\nFetched ${swaps.length} swaps\n`);

    if (swaps.length === 0) {
      console.log('No swaps found in the given block range.');
      console.log('Try a more active pool or larger window.');
      process.exit(0);
    }

    // ========== Tests ==========
    console.log('-'.repeat(60));
    console.log('Validation Tests');
    console.log('-'.repeat(60));

    if (test('Returns non-empty array', () => {
      assert.ok(swaps.length > 0, 'Should return swaps');
    })) passed++; else failed++;

    if (test('Swaps have blockNumber field', () => {
      for (const swap of swaps) {
        assert.ok(swap.blockNumber !== undefined, `Swap missing blockNumber: ${JSON.stringify(swap)}`);
        assert.ok(typeof swap.blockNumber === 'number', 'blockNumber should be a number');
      }
    })) passed++; else failed++;

    if (test('Swaps have logIndex field', () => {
      for (const swap of swaps) {
        assert.ok(swap.logIndex !== undefined, `Swap missing logIndex: ${JSON.stringify(swap)}`);
        assert.ok(typeof swap.logIndex === 'number', 'logIndex should be a number');
      }
    })) passed++; else failed++;

    if (test('Swaps are sorted by blockNumber ascending', () => {
      for (let i = 1; i < swaps.length; i++) {
        assert.ok(swaps[i].blockNumber >= swaps[i - 1].blockNumber,
          `Out of order at index ${i}: ${swaps[i - 1].blockNumber} -> ${swaps[i].blockNumber}`);
      }
    })) passed++; else failed++;

    if (test('Swaps within same block are sorted by logIndex ascending', () => {
      const blockGroups = new Map();
      for (const swap of swaps) {
        if (!blockGroups.has(swap.blockNumber)) {
          blockGroups.set(swap.blockNumber, []);
        }
        blockGroups.get(swap.blockNumber).push(swap);
      }

      for (const [blockNum, blockSwaps] of blockGroups.entries()) {
        for (let i = 1; i < blockSwaps.length; i++) {
          assert.ok(blockSwaps[i].logIndex >= blockSwaps[i - 1].logIndex,
            `Block ${blockNum}: out of order logIndex at position ${i}`);
        }
      }
      console.log(`  Verified ${blockGroups.size} blocks`);
    })) passed++; else failed++;

    if (test('All swaps are >= startBlock', () => {
      for (const swap of swaps) {
        assert.ok(swap.blockNumber >= startBlock,
          `Swap at block ${swap.blockNumber} is before startBlock ${startBlock}`);
      }
    })) passed++; else failed++;

    if (test('Swaps have required price fields', () => {
      for (const swap of swaps.slice(0, 10)) { // Check first 10
        assert.ok(swap.sqrtPriceX96 !== undefined, 'Missing sqrtPriceX96');
        assert.ok(swap.timestamp !== undefined, 'Missing timestamp');
      }
    })) passed++; else failed++;

    if (test('NDJSON file was written correctly', () => {
      const content = fs.readFileSync(tempFile, 'utf8');
      const lines = content.trim().split('\n').filter(l => l);

      assert.strictEqual(lines.length, swaps.length,
        `File has ${lines.length} lines, expected ${swaps.length}`);

      // Verify first and last lines are valid JSON
      const firstParsed = JSON.parse(lines[0]);
      const lastParsed = JSON.parse(lines[lines.length - 1]);

      assert.ok(firstParsed.blockNumber !== undefined);
      assert.ok(lastParsed.blockNumber !== undefined);

      console.log(`  File has ${lines.length} valid NDJSON lines`);
    })) passed++; else failed++;

    // ========== Statistics ==========
    console.log('\n' + '-'.repeat(60));
    console.log('Statistics');
    console.log('-'.repeat(60));

    const blockGroups = new Map();
    for (const swap of swaps) {
      if (!blockGroups.has(swap.blockNumber)) {
        blockGroups.set(swap.blockNumber, []);
      }
      blockGroups.get(swap.blockNumber).push(swap);
    }

    const blocksWithSwaps = blockGroups.size;
    const totalBlocks = currentBlock - startBlock + 1;
    const swapsPerBlockWithSwaps = swaps.length / blocksWithSwaps;
    const maxSwapsInBlock = Math.max(...[...blockGroups.values()].map(s => s.length));

    console.log(`Total blocks in range: ${totalBlocks}`);
    console.log(`Blocks with swaps: ${blocksWithSwaps} (${(blocksWithSwaps / totalBlocks * 100).toFixed(1)}%)`);
    console.log(`Average swaps per active block: ${swapsPerBlockWithSwaps.toFixed(2)}`);
    console.log(`Max swaps in a single block: ${maxSwapsInBlock}`);

    // Find block with most swaps
    let maxBlock = null;
    let maxCount = 0;
    for (const [block, swapList] of blockGroups.entries()) {
      if (swapList.length > maxCount) {
        maxCount = swapList.length;
        maxBlock = block;
      }
    }
    if (maxBlock) {
      console.log(`Block with most swaps: #${maxBlock} (${maxCount} swaps)`);

      // Show logIndex ordering in that block
      const maxBlockSwaps = blockGroups.get(maxBlock);
      const logIndices = maxBlockSwaps.map(s => s.logIndex);
      console.log(`  logIndices: [${logIndices.join(', ')}]`);
    }

  } finally {
    // Cleanup
    try {
      fs.unlinkSync(tempFile);
    } catch (err) {
      // Non-critical: temp cleanup failure shouldn't fail tests
      console.warn('[Cleanup] Failed to remove temp file:', err.message);
    }
  }

  // ========== Summary ==========
  console.log('\n' + '='.repeat(60));
  console.log(`Results: ${passed} passed, ${failed} failed`);
  console.log('='.repeat(60));

  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
