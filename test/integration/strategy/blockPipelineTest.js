/**
 * Integration test for BlockLastPriceStrategy pipeline.
 *
 * Tests the full data flow:
 *   Swap subscription → DataStore → CleanDataManager → BlockLastPriceStrategy → Signal
 *
 * Also tests block header subscription triggering hard finalization.
 *
 * Run with: node services/strategies/test/integration/blockPipelineTest.js
 */

import 'dotenv/config';
import assert from 'assert';
import EventEmitter from 'events';
import { request, gql } from 'graphql-request';
import { computeThresholds } from '../../../services/meanRevertSignal.js';
import { BlockLastPriceStrategy } from '../../../services/strategies/aggregation/BlockLastPriceStrategy.js';
import { DataStore } from '../../../services/dataStore.js';
import { CleanDataManager } from '../../../services/cleanDataManager.js';
import { blockSwapFixtures, generateBlockSwaps } from '../../fixtures/swapFixtures.js';

// Configuration
const CHAIN = process.env.CHAIN || 'base';
const POOL_ADDRESS = process.env.POOL_ADDRESS || '0xd0b53D9277642d899DF5C87A3966A349A798F224';
const WINDOW_HOURS = Number(process.env.WINDOW_HOURS) || 1;

const SUBGRAPH_URLS = {
  base: process.env.UNISWAP_SUBGRAPH_URL_BASE,
  mainnet: process.env.UNISWAP_SUBGRAPH_URL_MAINNET,
};

/**
 * Fetch swaps from The Graph with block-based fields.
 */
async function fetchSwapsByBlock(blockGte) {
  const url = SUBGRAPH_URLS[CHAIN];
  if (!url) throw new Error(`No subgraph URL for chain: ${CHAIN}`);

  console.log(`Fetching swaps since block ${blockGte}...`);
  const allSwaps = [];
  let skip = 0;
  const first = 1000;

  while (true) {
    const query = gql`
      query swaps($first: Int!, $skip: Int!, $pool: String!, $blockGte: Int!) {
        swaps(first: $first, skip: $skip, orderBy: timestamp, orderDirection: asc,
              where: { pool: $pool, transaction_: { blockNumber_gte: $blockGte } }) {
          id timestamp amount0 amount1 amountUSD sqrtPriceX96 tick logIndex
          transaction { blockNumber }
        }
      }
    `;
    const vars = { first, skip, pool: POOL_ADDRESS.toLowerCase(), blockGte };
    try {
      const { swaps } = await request(url, query, vars);
      if (!swaps || swaps.length === 0) break;
      allSwaps.push(...swaps);
      if (swaps.length < first) break;
      skip += first;
    } catch (err) {
      console.error('Query error:', err.message);
      break;
    }
  }

  // Normalize swaps
  for (const swap of allSwaps) {
    swap.timestamp = Number(swap.timestamp);
    swap.blockNumber = Number(swap.transaction?.blockNumber);
    swap.logIndex = Number(swap.logIndex);
    swap.amount0 = Number(swap.amount0);
    swap.amount1 = Number(swap.amount1);
    swap.amountUSD = Number(swap.amountUSD);
    const sqrtPrice = Number(swap.sqrtPriceX96);
    const sqrtRatio = sqrtPrice / (2 ** 96);
    swap.midPrice = Math.pow(sqrtRatio, 2);
  }

  // Sort by blockNumber then logIndex
  allSwaps.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);

  return allSwaps;
}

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

async function testAsync(name, fn) {
  try {
    await fn();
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
  console.log('BlockLastPriceStrategy Pipeline Integration Test');
  console.log('='.repeat(60));
  console.log(`Testing block-based aggregation with soft/hard finalization`);
  console.log(`Chain: ${CHAIN}, Pool: ${POOL_ADDRESS}`);
  console.log();

  let passed = 0;
  let failed = 0;

  // ========== Test 1: Fixture-based tests (no network) ==========
  console.log('-'.repeat(60));
  console.log('Test: Fixture-based BlockLastPriceStrategy');
  console.log('-'.repeat(60));

  const strategy = new BlockLastPriceStrategy({ windowBlocks: 100, chainId: 8453, requireLido: false });

  if (test('buildCleanData uses last logIndex price per block', () => {
    const swaps = blockSwapFixtures.singleBlock;
    const clean = strategy.buildCleanData(swaps, []);

    assert.strictEqual(clean.length, 1, 'Should have 1 block');
    assert.strictEqual(clean[0].blockNumber, 1000000);
    assert.strictEqual(clean[0].lastMidPrice, 1.010, 'Should use last logIndex (2) price');
  })) passed++; else failed++;

  if (test('buildCleanData handles empty blocks with carry-forward', () => {
    const swaps = blockSwapFixtures.multipleBlocks;
    const clean = strategy.buildCleanData(swaps, []);

    // Blocks: 1000000, 1000001 (empty), 1000002, 1000003
    assert.strictEqual(clean.length, 4, 'Should have 4 blocks');

    // Block 1000000: lastMidPrice = 1.002 (logIndex 1)
    assert.strictEqual(clean[0].lastMidPrice, 1.002);

    // Block 1000001: empty, carry forward 1.002
    assert.strictEqual(clean[1].blockNumber, 1000001);
    assert.strictEqual(clean[1].lastMidPrice, 1.002, 'Should carry forward');

    // Block 1000002: lastMidPrice = 1.005
    assert.strictEqual(clean[2].lastMidPrice, 1.005);

    // Block 1000003: lastMidPrice = 1.010 (logIndex 2)
    assert.strictEqual(clean[3].lastMidPrice, 1.010);
  })) passed++; else failed++;

  if (test('buildCleanData sorts out-of-order swaps by logIndex', () => {
    const swaps = blockSwapFixtures.outOfOrder;
    const clean = strategy.buildCleanData(swaps, []);

    // Despite arrival order (logIndex 2, 0, 1), should use logIndex 2 price
    assert.strictEqual(clean[0].lastMidPrice, 1.010, 'Should use highest logIndex price');
  })) passed++; else failed++;

  strategy.stop();

  // ========== Test 2: Swap event simulation ==========
  console.log('\n' + '-'.repeat(60));
  console.log('Test: Swap event subscription simulation');
  console.log('-'.repeat(60));

  const strategy2 = new BlockLastPriceStrategy({ windowBlocks: 100, chainId: 8453, requireLido: false });

  if (await testAsync('onSwap buffers and emits dataReady on soft finalization', async () => {
    const events = [];
    strategy2.on('dataReady', (event) => events.push(event));

    // Simulate swap arrival
    const swap = { blockNumber: 2000000, logIndex: 0, midPrice: 1.5, timestamp: Date.now() / 1000, amount0: '1', amount1: '1.5', amountUSD: '1' };
    strategy2.onSwap(swap);

    // Wait for soft finalization (1s + buffer)
    await new Promise(resolve => setTimeout(resolve, 1200));

    assert.strictEqual(events.length, 1, 'Should emit 1 dataReady event');
    assert.strictEqual(events[0].trigger, 'softFinalized');
    assert.strictEqual(events[0].blockNum, 2000000);
    assert.strictEqual(events[0].record.lastMidPrice, 1.5);
  })) passed++; else failed++;

  strategy2.stop();

  // ========== Test 3: Block event simulation ==========
  console.log('\n' + '-'.repeat(60));
  console.log('Test: Block header subscription simulation');
  console.log('-'.repeat(60));

  const strategy3 = new BlockLastPriceStrategy({ windowBlocks: 100, chainId: 8453, requireLido: false });

  if (await testAsync('onNewBlock triggers hard finalization of previous block', async () => {
    const events = [];
    strategy3.on('dataReady', (event) => events.push(event));

    // Add swap to block 3000000
    const swap = { blockNumber: 3000000, logIndex: 0, midPrice: 2.0, timestamp: Date.now() / 1000, amount0: '1', amount1: '2', amountUSD: '2' };
    strategy3.onSwap(swap);

    // Clear soft finalization timer to test hard finalization only
    const buffer = strategy3.blockBuffer.get(3000000);
    if (buffer?.timer) clearTimeout(buffer.timer);

    // Simulate next block arrival
    strategy3.onNewBlock(3000001);

    // Hard finalization should have occurred
    assert.ok(strategy3.hardFinalized.has(3000000), 'Block should be hard-finalized');
    assert.ok(!strategy3.blockBuffer.has(3000000), 'Buffer should be cleared');

    const hardEvent = events.find(e => e.trigger === 'hardFinalized');
    assert.ok(hardEvent, 'Should emit hardFinalized event');
    assert.strictEqual(hardEvent.record.lastMidPrice, 2.0);
  })) passed++; else failed++;

  strategy3.stop();

  // ========== Test 4: Full pipeline with DataStore + CleanDataManager ==========
  console.log('\n' + '-'.repeat(60));
  console.log('Test: Full pipeline (DataStore → CleanDataManager → Strategy)');
  console.log('-'.repeat(60));

  const mockSwaps = generateBlockSwaps({
    startBlock: 4000000,
    blockCount: 20,
    swapsPerBlock: 2,
    basePrice: 1.0,
    priceVariation: 0.01,
  });

  // Create temp file paths
  const tempSwapFile = `/tmp/test_swaps_${Date.now()}.ndjson`;
  const tempLidoFile = `/tmp/test_lido_${Date.now()}.ndjson`;
  const tempCleanFile = `/tmp/test_clean_${Date.now()}.ndjson`;

  // Write empty files
  const fs = await import('fs');
  fs.writeFileSync(tempSwapFile, '', 'utf8');
  fs.writeFileSync(tempLidoFile, '', 'utf8');

  const dataStore = new DataStore({
    swapFilePath: tempSwapFile,
    lidoFilePath: tempLidoFile,
    timeWindowDays: 1,
  });

  const strategy4 = new BlockLastPriceStrategy({ windowBlocks: 100, chainId: 8453, requireLido: false });

  const cleanDataManager = new CleanDataManager({
    strategy: strategy4,
    dataStore,
    cleanFilePath: tempCleanFile,
    requireLido: false,
  });

  if (test('DataStore initializes with block-based swaps', () => {
    dataStore.initialize(mockSwaps, []);
    assert.strictEqual(dataStore.getSwaps().length, mockSwaps.length);
  })) passed++; else failed++;

  if (test('CleanDataManager.buildClean produces aggregated data', () => {
    const clean = cleanDataManager.buildClean();
    assert.ok(clean.length > 0, 'Should produce clean data');
    assert.ok(clean[0].blockNumber !== undefined, 'Should have blockNumber');
    assert.ok(clean[0].lastMidPrice !== undefined, 'Should have lastMidPrice');
    console.log(`  Produced ${clean.length} blocks from ${mockSwaps.length} swaps`);
  })) passed++; else failed++;

  if (test('cleanData has correct block range', () => {
    const clean = cleanDataManager.getCleanData();
    const firstBlock = clean[0].blockNumber;
    const lastBlock = clean[clean.length - 1].blockNumber;
    assert.strictEqual(firstBlock, 4000000, 'First block should be 4000000');
    assert.ok(lastBlock >= 4000019, 'Last block should be at least 4000019');
  })) passed++; else failed++;

  strategy4.stop();

  // Cleanup temp files
  try {
    fs.unlinkSync(tempSwapFile);
    fs.unlinkSync(tempLidoFile);
    fs.unlinkSync(tempCleanFile);
  } catch (err) {
    // Non-critical: temp cleanup failure shouldn't fail tests
    console.warn('[Cleanup] Failed to remove temp files:', err.message);
  }

  // ========== Test 5: Live data (if available) ==========
  if (SUBGRAPH_URLS[CHAIN]) {
    console.log('\n' + '-'.repeat(60));
    console.log('Test: Live data from The Graph');
    console.log('-'.repeat(60));

    try {
      // Get current block estimate
      const nowSec = Math.floor(Date.now() / 1000);
      const blocksPerHour = CHAIN === 'base' ? 1800 : 300; // Base ~2s, Mainnet ~12s
      const windowBlocks = WINDOW_HOURS * blocksPerHour;
      const estimatedCurrentBlock = Math.floor(nowSec / 2) + 10000000; // Rough estimate
      const blockGte = estimatedCurrentBlock - windowBlocks;

      const swaps = await fetchSwapsByBlock(blockGte);

      if (swaps.length < 10) {
        console.log(`  Insufficient swaps (${swaps.length}). Skipping live tests.`);
      } else {
        console.log(`  Fetched ${swaps.length} swaps over ~${WINDOW_HOURS} hours`);

        const liveStrategy = new BlockLastPriceStrategy({ windowBlocks, chainId: 8453, requireLido: false });
        const cleanData = liveStrategy.buildCleanData(swaps, []);

        if (test('buildCleanData works with live data', () => {
          assert.ok(cleanData.length > 0, 'Should produce clean data');
          console.log(`  Produced ${cleanData.length} blocks`);
        })) passed++; else failed++;

        if (test('computeThresholds works with block-based clean data', () => {
          const result = computeThresholds(cleanData, 1, 95, 5, false, null, null);
          assert.ok(result.mu !== null, 'mu should not be null');
          console.log(`  mu=${result.mu.toPrecision(6)}, percentile=${result.currentValuePercentile?.toFixed(2)}%`);
        })) passed++; else failed++;

        liveStrategy.stop();
      }
    } catch (err) {
      console.log(`  Live test skipped: ${err.message}`);
    }
  }

  // ========== Summary ==========
  console.log('\n' + '='.repeat(60));
  console.log(`Results: ${passed} passed, ${failed} failed`);
  console.log('='.repeat(60));

  if (failed > 0) process.exit(1);
}

runTests().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
