/**
 * Integration test for the trading pipeline with refactored strategies.
 *
 * Tests that executor.js and meanRevertSignal.js work correctly
 * after refactoring to use the strategy classes.
 *
 * Run with: node services/strategies/test/integration/pipelineTest.js
 */

import 'dotenv/config';
import assert from 'assert';
import { request, gql } from 'graphql-request';
import { computeThresholds } from '../../../services/meanRevertSignal.js';
import { MinuteBinStrategy } from '../../../services/strategies/aggregation/MinuteBinStrategy.js';

// Configuration
const CHAIN = process.env.CHAIN || 'base';
const POOL_ADDRESS = process.env.POOL_ADDRESS || '0xd0b53D9277642d899DF5C87A3966A349A798F224';
const WINDOW_HOURS = Number(process.env.WINDOW_HOURS) || 6;
const BIN_SIZE = 120; // 2 minutes

const SUBGRAPH_URLS = {
  base: process.env.UNISWAP_SUBGRAPH_URL_BASE,
  mainnet: process.env.UNISWAP_SUBGRAPH_URL_MAINNET,
};

/**
 * Fetch swaps from The Graph (same as executor does via fetchHistorical).
 */
async function fetchSwaps(timestampGte) {
  const url = SUBGRAPH_URLS[CHAIN];
  if (!url) throw new Error(`No subgraph URL for chain: ${CHAIN}`);

  console.log(`Fetching swaps since ${new Date(timestampGte * 1000).toISOString()}...`);
  const allSwaps = [];
  let skip = 0;
  const first = 1000;

  while (true) {
    const query = gql`
      query swaps($first: Int!, $skip: Int!, $pool: String!, $timestampGte: Int!) {
        swaps(first: $first, skip: $skip, orderBy: timestamp, orderDirection: asc,
              where: { pool: $pool, timestamp_gte: $timestampGte }) {
          id timestamp amount0 amount1 amountUSD sqrtPriceX96 tick
        }
      }
    `;
    const vars = { first, skip, pool: POOL_ADDRESS.toLowerCase(), timestampGte };
    try {
      const { swaps } = await request(url, query, vars);
      if (!swaps || swaps.length === 0) break;
      allSwaps.push(...swaps);
      if (swaps.length < first) break;
      skip += first;
    } catch (err) {
      break;
    }
  }

  // Calculate midPrice (same as executor.js does)
  for (const swap of allSwaps) {
    swap.timestamp = Number(swap.timestamp);
    swap.amount0 = Number(swap.amount0);
    swap.amount1 = Number(swap.amount1);
    swap.amountUSD = Number(swap.amountUSD);
    const sqrtPrice = Number(swap.sqrtPriceX96);
    const sqrtRatio = sqrtPrice / (2 ** 96);
    swap.midPrice = Math.pow(sqrtRatio, 2);
  }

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

async function runTests() {
  console.log('='.repeat(60));
  console.log('Pipeline Integration Test');
  console.log('='.repeat(60));
  console.log(`Testing executor.js and meanRevertSignal.js integration`);
  console.log(`Chain: ${CHAIN}, Pool: ${POOL_ADDRESS}`);
  console.log();

  // Fetch historical data
  const now = Math.floor(Date.now() / 1000);
  const timestampGte = now - WINDOW_HOURS * 3600;
  const swaps = await fetchSwaps(timestampGte);

  if (swaps.length < 10) {
    console.log(`Insufficient swaps (${swaps.length}). Try a more active pool.`);
    process.exit(0);
  }

  console.log(`Fetched ${swaps.length} swaps over ${WINDOW_HOURS} hours\n`);

  let passed = 0;
  let failed = 0;

  // ========== Test 1: MinuteBinStrategy.buildCleanData (used by Executor) ==========
  console.log('-'.repeat(60));
  console.log('Test: Executor buildCleanData flow');
  console.log('-'.repeat(60));

  const strategy = new MinuteBinStrategy({ binSize: BIN_SIZE, requireLido: false });
  const cleanData = strategy.buildCleanData(swaps, []);

  if (test('buildCleanData produces non-empty result', () => {
    assert.ok(cleanData.length > 0, `Expected clean data, got ${cleanData.length}`);
    console.log(`  Produced ${cleanData.length} bins from ${swaps.length} swaps`);
  })) passed++; else failed++;

  if (test('cleanData has required fields for signal computation', () => {
    const rec = cleanData[0];
    assert.ok('timestamp' in rec, 'Missing timestamp');
    assert.ok('lastMidPrice' in rec, 'Missing lastMidPrice');
    assert.ok('amount0' in rec, 'Missing amount0');
    assert.ok('amount1' in rec, 'Missing amount1');
    assert.ok('amountUSD' in rec, 'Missing amountUSD');
    assert.ok('price' in rec, 'Missing price');
  })) passed++; else failed++;

  if (test('timestamps are bin-aligned', () => {
    for (const rec of cleanData) {
      assert.strictEqual(rec.timestamp % BIN_SIZE, 0, `Timestamp ${rec.timestamp} not aligned`);
    }
  })) passed++; else failed++;

  // ========== Test 2: computeThresholds from meanRevertSignal.js ==========
  console.log('\n' + '-'.repeat(60));
  console.log('Test: meanRevertSignal.computeThresholds flow');
  console.log('-'.repeat(60));

  if (test('computeThresholds returns valid result', () => {
    const result = computeThresholds(cleanData, 1, 95, 5, false, null, null);
    assert.ok(result.mu !== null, 'mu should not be null');
    assert.ok(result.thresholdHigh !== null, 'thresholdHigh should not be null');
    assert.ok(result.thresholdLow !== null, 'thresholdLow should not be null');
    assert.ok(result.currentValue !== null, 'currentValue should not be null');
    assert.ok(result.currentValuePercentile !== null, 'currentValuePercentile should not be null');
    console.log(`  mu=${result.mu.toPrecision(6)}, current=${result.currentValue.toPrecision(6)}, pct=${result.currentValuePercentile.toFixed(2)}%`);
  })) passed++; else failed++;

  if (test('thresholds are ordered correctly', () => {
    const result = computeThresholds(cleanData, 1, 95, 5, false, null, null);
    assert.ok(result.thresholdLow < result.mu, 'thresholdLow should be < mu');
    assert.ok(result.thresholdHigh > result.mu, 'thresholdHigh should be > mu');
    console.log(`  low=${result.thresholdLow.toPrecision(6)} < mu=${result.mu.toPrecision(6)} < high=${result.thresholdHigh.toPrecision(6)}`);
  })) passed++; else failed++;

  if (test('BPS threshold mode works', () => {
    const cfg = { thresholdMethod: 'bps', signalBps: 50 };
    const result = computeThresholds(cleanData, 1, 95, 5, false, null, cfg);
    const expectedHigh = result.mu * 1.005;
    const expectedLow = result.mu * 0.995;
    const highDiff = Math.abs(result.thresholdHigh - expectedHigh) / expectedHigh;
    const lowDiff = Math.abs(result.thresholdLow - expectedLow) / expectedLow;
    assert.ok(highDiff < 0.001, `thresholdHigh diff ${highDiff} too large`);
    assert.ok(lowDiff < 0.001, `thresholdLow diff ${lowDiff} too large`);
    console.log(`  BPS mode: low=${result.thresholdLow.toPrecision(6)}, high=${result.thresholdHigh.toPrecision(6)}`);
  })) passed++; else failed++;

  if (test('percentile is in valid range', () => {
    const result = computeThresholds(cleanData, 1, 95, 5, false, null, null);
    assert.ok(result.currentValuePercentile >= 0, 'percentile >= 0');
    assert.ok(result.currentValuePercentile <= 100, 'percentile <= 100');
  })) passed++; else failed++;

  // ========== Test 3: Incremental update simulation ==========
  console.log('\n' + '-'.repeat(60));
  console.log('Test: Simulated incremental update (like Executor.updateClean)');
  console.log('-'.repeat(60));

  if (test('strategy methods work for incremental updates', () => {
    // Simulate what updateClean does
    const lastCleanTs = cleanData[cleanData.length - 1].timestamp;
    const startBin = strategy.getUnitKey({ timestamp: lastCleanTs - BIN_SIZE });
    const nowBin = strategy.getCurrentUnitKey();
    const allBins = strategy.generateUnitRange(startBin, nowBin);

    assert.ok(allBins.length >= 1, 'Should have at least 1 bin');
    assert.ok(allBins[0] === startBin, 'First bin should be startBin');

    // Test aggregate with carry-forward
    const prevRec = cleanData[cleanData.length - 2];
    const emptyAgg = strategy.aggregate(nowBin, [], prevRec);
    assert.strictEqual(emptyAgg.lastMidPrice, prevRec.lastMidPrice, 'Should carry forward price');
    assert.strictEqual(emptyAgg.amount0, 0, 'Should have zero volume');

    console.log(`  Incremental update: ${allBins.length} bins from ${startBin} to ${nowBin}`);
  })) passed++; else failed++;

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
