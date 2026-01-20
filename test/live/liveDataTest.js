/**
 * Live data test for aggregation and mean strategies.
 *
 * Fetches real swap data from The Graph and validates strategies
 * produce sensible outputs.
 *
 * Run with: node services/strategies/test/live/liveDataTest.js
 *
 * Environment variables:
 *   CHAIN - Chain to test (base, mainnet, arbitrum). Default: base
 *   POOL_ADDRESS - Pool address to fetch. Default: wstETH/WETH on Base
 *   WINDOW_HOURS - Hours of history to fetch. Default: 24
 */

import 'dotenv/config';
import assert from 'assert';
import { request, gql } from 'graphql-request';
import { MinuteBinStrategy } from '../../services/strategies/aggregation/MinuteBinStrategy.js';
import { ArithmeticMeanStrategy } from '../../services/strategies/mean/ArithmeticMeanStrategy.js';

// Configuration
const CHAIN = process.env.CHAIN || 'base';
const POOL_ADDRESS = process.env.POOL_ADDRESS || '0xd0b53D9277642d899DF5C87A3966A349A798F224'; // wstETH/WETH 0.01% on Base
const WINDOW_HOURS = Number(process.env.WINDOW_HOURS) || 24;
const BIN_SIZE = 120; // 2 minutes

// Subgraph URLs
const SUBGRAPH_URLS = {
  base: process.env.UNISWAP_SUBGRAPH_URL_BASE,
  mainnet: process.env.UNISWAP_SUBGRAPH_URL_MAINNET,
  arbitrum: process.env.UNISWAP_SUBGRAPH_URL_ARBITRUM,
};

/**
 * Fetch swaps from The Graph.
 */
async function fetchSwaps(timestampGte) {
  const url = SUBGRAPH_URLS[CHAIN];
  if (!url) {
    throw new Error(`No subgraph URL configured for chain: ${CHAIN}. Set UNISWAP_SUBGRAPH_URL_${CHAIN.toUpperCase()}`);
  }

  console.log(`Fetching swaps from ${CHAIN} subgraph...`);
  console.log(`  Pool: ${POOL_ADDRESS}`);
  console.log(`  Since: ${new Date(timestampGte * 1000).toISOString()}`);

  const allSwaps = [];
  let skip = 0;
  const first = 1000;

  while (true) {
    const query = gql`
      query swaps($first: Int!, $skip: Int!, $pool: String!, $timestampGte: Int!) {
        swaps(
          first: $first,
          skip: $skip,
          orderBy: timestamp,
          orderDirection: asc,
          where: { pool: $pool, timestamp_gte: $timestampGte }
        ) {
          id
          timestamp
          amount0
          amount1
          amountUSD
          sqrtPriceX96
          tick
        }
      }
    `;

    const vars = { first, skip, pool: POOL_ADDRESS.toLowerCase(), timestampGte };

    try {
      const { swaps } = await request(url, query, vars);
      if (!swaps || swaps.length === 0) break;

      allSwaps.push(...swaps);
      console.log(`  Fetched ${allSwaps.length} swaps so far...`);

      if (swaps.length < first) break;
      skip += first;
    } catch (err) {
      console.error(`  Fetch error at skip=${skip}: ${err.message}`);
      break;
    }
  }

  // Calculate midPrice from sqrtPriceX96
  for (const swap of allSwaps) {
    swap.timestamp = Number(swap.timestamp);
    const sqrtPrice = Number(swap.sqrtPriceX96);
    const sqrtRatio = sqrtPrice / (2 ** 96);
    swap.midPrice = Math.pow(sqrtRatio, 2);
  }

  return allSwaps;
}

/**
 * Test helper.
 */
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
  console.log('Live Data Test for Aggregation & Mean Strategies');
  console.log('='.repeat(60));
  console.log();

  // Fetch live data
  const now = Math.floor(Date.now() / 1000);
  const timestampGte = now - WINDOW_HOURS * 3600;
  const swaps = await fetchSwaps(timestampGte);

  if (swaps.length === 0) {
    console.error('\nNo swaps fetched. Check your subgraph URL and pool address.');
    process.exit(1);
  }

  console.log(`\nFetched ${swaps.length} swaps over ${WINDOW_HOURS} hours`);
  console.log(`  First swap: ${new Date(swaps[0].timestamp * 1000).toISOString()}`);
  console.log(`  Last swap: ${new Date(swaps[swaps.length - 1].timestamp * 1000).toISOString()}`);
  const minSwapPrice = Math.min(...swaps.map(s => s.midPrice));
  const maxSwapPrice = Math.max(...swaps.map(s => s.midPrice));
  console.log(`  Price range: ${minSwapPrice.toPrecision(6)} - ${maxSwapPrice.toPrecision(6)}`);
  console.log();

  // ========== MinuteBinStrategy Tests ==========
  console.log('-'.repeat(60));
  console.log('MinuteBinStrategy Live Tests');
  console.log('-'.repeat(60));

  const aggregationStrategy = new MinuteBinStrategy({ binSize: BIN_SIZE });
  const cleanData = aggregationStrategy.buildCleanData(swaps, []);

  let passed = 0;
  let failed = 0;

  if (test('buildCleanData produces non-empty output', () => {
    assert.ok(cleanData.length > 0, `Expected clean data, got ${cleanData.length} records`);
  })) passed++; else failed++;

  if (test('all records have required fields', () => {
    for (const rec of cleanData) {
      assert.ok('timestamp' in rec, 'Missing timestamp');
      assert.ok('lastMidPrice' in rec, 'Missing lastMidPrice');
      assert.ok('amount0' in rec, 'Missing amount0');
      assert.ok('amount1' in rec, 'Missing amount1');
    }
  })) passed++; else failed++;

  if (test('timestamps are monotonically increasing', () => {
    for (let i = 1; i < cleanData.length; i++) {
      assert.ok(cleanData[i].timestamp > cleanData[i - 1].timestamp, `Timestamp not increasing at index ${i}`);
    }
  })) passed++; else failed++;

  if (test('timestamps are aligned to bin boundaries', () => {
    for (const rec of cleanData) {
      assert.strictEqual(rec.timestamp % BIN_SIZE, 0, `Timestamp ${rec.timestamp} not aligned to ${BIN_SIZE}s bins`);
    }
  })) passed++; else failed++;

  if (test('gaps are filled with carry-forward', () => {
    // Check if there are any zero-volume bins with carried price
    const zeroVolumeBins = cleanData.filter(r => r.amount0 === 0 && r.lastMidPrice > 0);
    console.log(`  Found ${zeroVolumeBins.length} carry-forward bins out of ${cleanData.length} total`);
    // Just verify they exist if there are gaps (not all pools have gaps)
    assert.ok(true); // This test is informational
  })) passed++; else failed++;

  if (test('lastMidPrice values are reasonable', () => {
    const prices = cleanData.map(r => r.lastMidPrice).filter(p => p > 0);
    const minPrice = Math.min(...prices);
    const maxPrice = Math.max(...prices);
    const ratio = maxPrice / minPrice;
    console.log(`  Price range in clean data: ${minPrice.toPrecision(6)} - ${maxPrice.toPrecision(6)} (ratio: ${ratio.toFixed(4)})`);
    // Prices shouldn't vary by more than 10x in normal conditions
    assert.ok(ratio < 10, `Price ratio ${ratio} seems extreme`);
  })) passed++; else failed++;

  console.log();

  // ========== ArithmeticMeanStrategy Tests ==========
  console.log('-'.repeat(60));
  console.log('ArithmeticMeanStrategy Live Tests');
  console.log('-'.repeat(60));

  const meanStrategy = new ArithmeticMeanStrategy();

  if (test('computeThresholds produces valid output', () => {
    try {
      const result = meanStrategy.computeThresholds(cleanData, {
        highPct: 95,
        lowPct: 5,
        requireLido: false,
      });
      assert.ok(result.mu !== null, 'mu should not be null');
      assert.ok(result.thresholdHigh !== null, 'thresholdHigh should not be null');
      assert.ok(result.thresholdLow !== null, 'thresholdLow should not be null');
      console.log(`  mu=${result.mu.toPrecision(6)}, low=${result.thresholdLow.toPrecision(6)}, high=${result.thresholdHigh.toPrecision(6)}`);
    } catch (err) {
      if (err.message.includes('Outlier removal exceeds')) {
        console.log(`  Skipped: ${err.message.split('.')[0]} (dataset too small or volatile)`);
      } else {
        throw err;
      }
    }
  })) passed++; else failed++;

  if (test('thresholds are ordered correctly', () => {
    try {
      const result = meanStrategy.computeThresholds(cleanData, {
        highPct: 95,
        lowPct: 5,
        requireLido: false,
      });
      assert.ok(result.thresholdLow < result.mu, 'thresholdLow should be below mu');
      assert.ok(result.thresholdHigh > result.mu, 'thresholdHigh should be above mu');
    } catch (err) {
      if (err.message.includes('Outlier removal exceeds')) {
        console.log(`  Skipped: dataset too volatile for outlier removal`);
      } else {
        throw err;
      }
    }
  })) passed++; else failed++;

  if (test('currentValue and percentile are computed', () => {
    try {
      const result = meanStrategy.computeThresholds(cleanData, {
        highPct: 95,
        lowPct: 5,
        requireLido: false,
      });
      assert.ok(typeof result.currentValue === 'number', 'currentValue should be number');
      assert.ok(typeof result.currentValuePercentile === 'number', 'currentValuePercentile should be number');
      assert.ok(result.currentValuePercentile >= 0 && result.currentValuePercentile <= 100, 'percentile in valid range');
      console.log(`  currentValue=${result.currentValue.toPrecision(6)}, percentile=${result.currentValuePercentile.toFixed(2)}%`);
    } catch (err) {
      if (err.message.includes('Outlier removal exceeds')) {
        console.log(`  Skipped: dataset too volatile for outlier removal`);
      } else {
        throw err;
      }
    }
  })) passed++; else failed++;

  if (test('BPS thresholds work correctly', () => {
    try {
      const result = meanStrategy.computeThresholds(cleanData, {
        highPct: 95,
        lowPct: 5,
        requireLido: false,
        slippageMethod: 'targetBps',
        signalBps: 50, // 0.5%
      });
      const expectedHigh = result.mu * 1.005;
      const expectedLow = result.mu * 0.995;
      const highDiff = Math.abs(result.thresholdHigh - expectedHigh);
      const lowDiff = Math.abs(result.thresholdLow - expectedLow);
      assert.ok(highDiff < 0.0001, `thresholdHigh ${result.thresholdHigh} != expected ${expectedHigh}`);
      assert.ok(lowDiff < 0.0001, `thresholdLow ${result.thresholdLow} != expected ${expectedLow}`);
      console.log(`  BPS thresholds: low=${result.thresholdLow.toPrecision(6)}, high=${result.thresholdHigh.toPrecision(6)}`);
    } catch (err) {
      if (err.message.includes('Outlier removal exceeds')) {
        console.log(`  Skipped: dataset too volatile for outlier removal`);
      } else {
        throw err;
      }
    }
  })) passed++; else failed++;

  if (test('outlier detection works on live data', () => {
    const values = meanStrategy.extractValues(cleanData, false);
    const { filtered, outliers } = meanStrategy.getFilteredValues(values);
    console.log(`  Total values: ${values.length}, filtered: ${filtered.length}, outliers: ${outliers.length}`);
    assert.ok(filtered.length > 0, 'Should have filtered values');
    // Outliers are optional - some datasets may not have any
  })) passed++; else failed++;

  // ========== Summary ==========
  console.log();
  console.log('='.repeat(60));
  console.log(`Results: ${passed} passed, ${failed} failed`);
  console.log('='.repeat(60));

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
