/**
 * Live subscription test for aggregation strategies.
 *
 * Subscribes to Swap events via WebSocket, collects them for a period,
 * then tests aggregation strategies on the live data.
 *
 * Run with: node services/strategies/test/live/subscriptionTest.js
 *
 * Environment variables:
 *   CHAIN - Chain to test (base, mainnet). Default: base
 *   POOL_ADDRESS - Pool address. Default: wstETH/WETH on Base
 *   DURATION_SECONDS - How long to collect swaps. Default: 60
 */

import 'dotenv/config';
import assert from 'assert';
import { WebSocketProvider, Contract } from 'ethers';
import { wsUrl } from '../../config/urls.js';
import { uniswapPoolAbi as poolAbi } from '../../config/abis/index.js';
import { MinuteBinStrategy } from '../../services/strategies/aggregation/MinuteBinStrategy.js';
import { ArithmeticMeanStrategy } from '../../services/strategies/mean/ArithmeticMeanStrategy.js';

// Configuration
const CHAIN = process.env.CHAIN || 'base';
const POOL_ADDRESS = process.env.POOL_ADDRESS || '0xd0b53D9277642d899DF5C87A3966A349A798F224';
const DURATION_SECONDS = Number(process.env.DURATION_SECONDS) || 60;
const BIN_SIZE = Number(process.env.BIN_SIZE) || 30; // 30 seconds default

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
  console.log('Live Subscription Test for Aggregation Strategies');
  console.log('='.repeat(60));
  console.log();
  console.log(`Chain: ${CHAIN}`);
  console.log(`Pool: ${POOL_ADDRESS}`);
  console.log(`Duration: ${DURATION_SECONDS} seconds`);
  console.log(`Bin size: ${BIN_SIZE} seconds`);
  console.log();

  // Connect to WebSocket
  console.log('Connecting to WebSocket...');
  const provider = new WebSocketProvider(wsUrl[CHAIN]);
  const pool = new Contract(POOL_ADDRESS, poolAbi, provider);

  // Collect swaps
  const swaps = [];
  const blockSwaps = new Map(); // blockNumber -> swaps[]

  console.log('Subscribing to Swap events...');
  console.log(`Collecting for ${DURATION_SECONDS} seconds. Press Ctrl+C to stop early.\n`);

  const startTime = Date.now();

  pool.on('Swap', async (sender, recipient, amount0, amount1, sqrtPriceX96, liquidity, tick, event) => {
    const arrivalMs = Date.now();
    const log = event.log || event;
    const blockNumber = log.blockNumber ?? event.blockNumber;
    const logIndex = log.index ?? log.logIndex ?? event.index ?? -1;

    // Get block timestamp
    let timestamp;
    try {
      const block = await event.getBlock();
      timestamp = block.timestamp;
    } catch (err) {
      timestamp = Math.floor(Date.now() / 1000);
    }

    // Calculate midPrice from sqrtPriceX96
    const sqrtPrice = Number(sqrtPriceX96);
    const sqrtRatio = sqrtPrice / (2 ** 96);
    const midPrice = Math.pow(sqrtRatio, 2);

    const swap = {
      timestamp,
      blockNumber,
      logIndex,
      amount0: amount0.toString(),
      amount1: amount1.toString(),
      amountUSD: '0', // Not available from event
      midPrice,
      arrivalMs,
    };

    swaps.push(swap);

    // Track by block
    if (!blockSwaps.has(blockNumber)) {
      blockSwaps.set(blockNumber, []);
    }
    blockSwaps.get(blockNumber).push(swap);

    const elapsed = ((arrivalMs - startTime) / 1000).toFixed(1);
    console.log(
      `[${elapsed}s] Block #${blockNumber} logIdx=${logIndex} ` +
      `price=${midPrice.toPrecision(6)} (${swaps.length} total)`
    );
  });

  // Also track blocks
  let blockCount = 0;
  provider.on('block', (blockNumber) => {
    blockCount++;
  });

  // Wait for duration
  await new Promise(resolve => setTimeout(resolve, DURATION_SECONDS * 1000));

  // Cleanup
  console.log('\nStopping subscription...');
  pool.removeAllListeners('Swap');
  provider.removeAllListeners('block');
  await provider.destroy();

  // ========== Results ==========
  console.log('\n' + '='.repeat(60));
  console.log('Collection Results');
  console.log('='.repeat(60));
  console.log(`Blocks observed: ${blockCount}`);
  console.log(`Total swaps collected: ${swaps.length}`);
  console.log(`Blocks with swaps: ${blockSwaps.size}`);

  if (swaps.length === 0) {
    console.log('\nNo swaps collected. Try a more active pool or longer duration.');
    process.exit(0);
  }

  // Sort by timestamp then logIndex
  swaps.sort((a, b) => a.timestamp - b.timestamp || a.logIndex - b.logIndex);

  console.log(`First swap: Block #${swaps[0].blockNumber}, price=${swaps[0].midPrice.toPrecision(6)}`);
  console.log(`Last swap: Block #${swaps[swaps.length - 1].blockNumber}, price=${swaps[swaps.length - 1].midPrice.toPrecision(6)}`);

  // Check arrival order
  let outOfOrder = 0;
  for (const [blockNum, blockSwapList] of blockSwaps.entries()) {
    if (blockSwapList.length > 1) {
      // Sort by arrival time
      const byArrival = [...blockSwapList].sort((a, b) => a.arrivalMs - b.arrivalMs);
      for (let i = 1; i < byArrival.length; i++) {
        if (byArrival[i].logIndex < byArrival[i - 1].logIndex) {
          outOfOrder++;
        }
      }
    }
  }
  console.log(`Out-of-order arrivals (by logIndex): ${outOfOrder}`);

  // ========== Aggregation Tests ==========
  console.log('\n' + '-'.repeat(60));
  console.log('MinuteBinStrategy Tests');
  console.log('-'.repeat(60));

  let passed = 0;
  let failed = 0;

  const strategy = new MinuteBinStrategy({ binSize: BIN_SIZE });

  // Mock getCurrentUnitKey to use the last swap's timestamp
  const lastTs = swaps[swaps.length - 1].timestamp;
  strategy.getCurrentUnitKey = () => Math.floor(lastTs / BIN_SIZE) * BIN_SIZE;

  const cleanData = strategy.buildCleanData(swaps, []);

  if (test('buildCleanData produces output from live swaps', () => {
    assert.ok(cleanData.length > 0, `Expected clean data, got ${cleanData.length}`);
    console.log(`  Produced ${cleanData.length} bins from ${swaps.length} swaps`);
  })) passed++; else failed++;

  if (test('bins have correct structure', () => {
    for (const rec of cleanData) {
      assert.ok('timestamp' in rec, 'Missing timestamp');
      assert.ok('lastMidPrice' in rec, 'Missing lastMidPrice');
      assert.ok('amount0' in rec, 'Missing amount0');
    }
  })) passed++; else failed++;

  if (test('lastMidPrice matches last swap in bin', () => {
    // Check first non-empty bin
    const nonEmpty = cleanData.find(c => c.amount0 > 0);
    if (nonEmpty) {
      const binStart = nonEmpty.timestamp;
      const binEnd = binStart + BIN_SIZE;
      const binSwaps = swaps.filter(s => s.timestamp >= binStart && s.timestamp < binEnd);
      if (binSwaps.length > 0) {
        const lastSwap = binSwaps[binSwaps.length - 1];
        assert.strictEqual(nonEmpty.lastMidPrice, lastSwap.midPrice,
          `lastMidPrice ${nonEmpty.lastMidPrice} != last swap price ${lastSwap.midPrice}`);
        console.log(`  Verified: bin lastMidPrice matches last swap's midPrice`);
      }
    }
  })) passed++; else failed++;

  // ========== Mean Strategy Tests ==========
  console.log('\n' + '-'.repeat(60));
  console.log('ArithmeticMeanStrategy Tests');
  console.log('-'.repeat(60));

  const meanStrategy = new ArithmeticMeanStrategy();

  if (test('computeThresholds works on live subscription data', () => {
    const result = meanStrategy.computeThresholds(cleanData, {
      highPct: 95,
      lowPct: 5,
      requireLido: false,
    });

    if (cleanData.length < 2) {
      console.log('  Skipped: insufficient data');
      return;
    }

    assert.ok(result.mu !== null, 'mu should not be null');
    console.log(`  mu=${result.mu.toPrecision(6)}, percentile=${result.currentValuePercentile?.toFixed(2)}%`);
  })) passed++; else failed++;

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
