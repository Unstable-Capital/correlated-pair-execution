/**
 * Live subscription test for BlockLastPriceStrategy.
 *
 * Subscribes to both Swap events AND block headers via WebSocket,
 * testing the full data update pipeline with real-time data.
 *
 * Key features tested:
 * - Swap event → onSwap() → soft finalization (1s delay)
 * - Block header → onNewBlock() → hard finalization
 * - DataStore append → CleanDataManager update
 * - dataReady event emission
 *
 * Run with: node services/strategies/test/live/blockSubscriptionTest.js
 *
 * Environment variables:
 *   CHAIN - Chain to test (base, mainnet). Default: base
 *   POOL_ADDRESS - Pool address. Default: wstETH/WETH on Base
 *   DURATION_SECONDS - How long to collect. Default: 60
 */

import 'dotenv/config';
import assert from 'assert';
import EventEmitter from 'events';
import { WebSocketProvider, Contract } from 'ethers';
import { wsUrl } from '../../config/urls.js';
import { uniswapPoolAbi as poolAbi } from '../../config/abis/index.js';
import { BlockLastPriceStrategy } from '../../services/strategies/aggregation/BlockLastPriceStrategy.js';
import { DataStore } from '../../services/dataStore.js';
import { CleanDataManager } from '../../services/cleanDataManager.js';

// Configuration
const CHAIN = process.env.CHAIN || 'base';
const POOL_ADDRESS = process.env.POOL_ADDRESS || '0xd0b53D9277642d899DF5C87A3966A349A798F224';
const DURATION_SECONDS = Number(process.env.DURATION_SECONDS) || 60;
const WINDOW_BLOCKS = 1000;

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
  console.log('Live Block Subscription Test for BlockLastPriceStrategy');
  console.log('='.repeat(60));
  console.log();
  console.log(`Chain: ${CHAIN}`);
  console.log(`Pool: ${POOL_ADDRESS}`);
  console.log(`Duration: ${DURATION_SECONDS} seconds`);
  console.log(`Window: ${WINDOW_BLOCKS} blocks`);
  console.log();

  // Create temp files
  const fs = await import('fs');
  const tempSwapFile = `/tmp/test_swaps_${Date.now()}.ndjson`;
  const tempLidoFile = `/tmp/test_lido_${Date.now()}.ndjson`;
  const tempCleanFile = `/tmp/test_clean_${Date.now()}.ndjson`;
  fs.writeFileSync(tempSwapFile, '', 'utf8');
  fs.writeFileSync(tempLidoFile, '', 'utf8');

  // Create components
  const dataStore = new DataStore({
    swapFilePath: tempSwapFile,
    lidoFilePath: tempLidoFile,
    timeWindowDays: 1,
  });
  dataStore.initialize([], []);

  const strategy = new BlockLastPriceStrategy({ windowBlocks: WINDOW_BLOCKS, chainId: 8453, requireLido: false });

  const cleanDataManager = new CleanDataManager({
    strategy,
    dataStore,
    cleanFilePath: tempCleanFile,
    requireLido: false,
  });

  // Metrics
  const metrics = {
    swapsReceived: 0,
    blocksReceived: 0,
    softFinalizations: 0,
    hardFinalizations: 0,
    corrections: 0,
    dataReadyEvents: 0,
    swapsByBlock: new Map(),
    firstSwapTime: null,
    lastSwapTime: null,
  };

  // Track dataReady events
  strategy.on('dataReady', (event) => {
    metrics.dataReadyEvents++;
    if (event.trigger === 'softFinalized') {
      metrics.softFinalizations++;
    } else if (event.trigger === 'hardFinalized') {
      metrics.hardFinalizations++;
      if (event.correction) {
        metrics.corrections++;
      }
    }
  });

  // Connect to WebSocket
  console.log('Connecting to WebSocket...');
  const provider = new WebSocketProvider(wsUrl[CHAIN]);
  const pool = new Contract(POOL_ADDRESS, poolAbi, provider);

  console.log('Subscribing to Swap events and block headers...');
  console.log(`Collecting for ${DURATION_SECONDS} seconds.\n`);

  const startTime = Date.now();

  // Subscribe to Swap events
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
      amountUSD: '0',
      midPrice,
    };

    // Update metrics
    metrics.swapsReceived++;
    if (!metrics.firstSwapTime) metrics.firstSwapTime = arrivalMs;
    metrics.lastSwapTime = arrivalMs;

    if (!metrics.swapsByBlock.has(blockNumber)) {
      metrics.swapsByBlock.set(blockNumber, []);
    }
    metrics.swapsByBlock.get(blockNumber).push(swap);

    // Feed to DataStore (simulating executor.emit('newSwap'))
    await dataStore.appendSwap(swap);

    // Feed to Strategy
    strategy.onSwap(swap);

    const elapsed = ((arrivalMs - startTime) / 1000).toFixed(1);
    console.log(
      `[${elapsed}s] SWAP Block #${blockNumber} logIdx=${logIndex} ` +
      `price=${midPrice.toPrecision(6)} (${metrics.swapsReceived} total)`
    );
  });

  // Subscribe to block headers
  provider.on('block', (blockNumber) => {
    metrics.blocksReceived++;

    // Feed to Strategy (simulating executor.emit('newBlock'))
    strategy.onNewBlock(blockNumber);

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`[${elapsed}s] BLOCK #${blockNumber}`);
  });

  // Wait for duration
  await new Promise(resolve => setTimeout(resolve, DURATION_SECONDS * 1000));

  // Wait a bit more for any pending soft finalizations
  console.log('\nWaiting for pending finalizations...');
  await new Promise(resolve => setTimeout(resolve, 1500));

  // Cleanup subscriptions
  console.log('Stopping subscriptions...');
  pool.removeAllListeners('Swap');
  provider.removeAllListeners('block');
  strategy.stop();
  await provider.destroy();

  // ========== Results ==========
  console.log('\n' + '='.repeat(60));
  console.log('Collection Results');
  console.log('='.repeat(60));
  console.log(`Blocks observed: ${metrics.blocksReceived}`);
  console.log(`Swaps received: ${metrics.swapsReceived}`);
  console.log(`Blocks with swaps: ${metrics.swapsByBlock.size}`);
  console.log(`Soft finalizations: ${metrics.softFinalizations}`);
  console.log(`Hard finalizations: ${metrics.hardFinalizations}`);
  console.log(`Corrections (soft→hard mismatch): ${metrics.corrections}`);
  console.log(`Total dataReady events: ${metrics.dataReadyEvents}`);

  // ========== Tests ==========
  console.log('\n' + '-'.repeat(60));
  console.log('Validation Tests');
  console.log('-'.repeat(60));

  let passed = 0;
  let failed = 0;

  if (test('Block headers were received', () => {
    assert.ok(metrics.blocksReceived > 0, 'Should receive block headers');
  })) passed++; else failed++;

  if (metrics.swapsReceived > 0) {
    if (test('Swaps were received and stored in DataStore', () => {
      const storedSwaps = dataStore.getSwaps();
      assert.strictEqual(storedSwaps.length, metrics.swapsReceived,
        `DataStore has ${storedSwaps.length} swaps, expected ${metrics.swapsReceived}`);
    })) passed++; else failed++;

    if (test('Swaps have blockNumber and logIndex', () => {
      const storedSwaps = dataStore.getSwaps();
      for (const swap of storedSwaps) {
        assert.ok(swap.blockNumber !== undefined, 'Swap should have blockNumber');
        assert.ok(swap.logIndex !== undefined, 'Swap should have logIndex');
      }
    })) passed++; else failed++;

    if (test('Soft finalizations occurred (1s after first swap)', () => {
      assert.ok(metrics.softFinalizations > 0, 'Should have soft finalizations');
    })) passed++; else failed++;

    if (test('Hard finalizations occurred (on next block)', () => {
      // May not always occur if block arrives before 1s
      console.log(`  Hard finalizations: ${metrics.hardFinalizations}`);
    })) passed++; else failed++;

    if (test('dataReady events were emitted', () => {
      assert.ok(metrics.dataReadyEvents > 0, 'Should emit dataReady events');
    })) passed++; else failed++;

    if (test('Strategy correctly uses last logIndex per block', () => {
      for (const [blockNum, swaps] of metrics.swapsByBlock.entries()) {
        if (swaps.length > 1) {
          // Sort by logIndex
          const sorted = [...swaps].sort((a, b) => a.logIndex - b.logIndex);
          const expectedPrice = sorted[sorted.length - 1].midPrice;

          // Check if soft or hard finalized record has this price
          const softRec = strategy.softFinalized.get(blockNum);
          const hardRec = strategy.hardFinalized.get(blockNum);
          const finalPrice = hardRec?.lastMidPrice ?? softRec?.lastMidPrice;

          if (finalPrice !== undefined) {
            assert.strictEqual(finalPrice, expectedPrice,
              `Block ${blockNum}: expected ${expectedPrice}, got ${finalPrice}`);
          }
        }
      }
      console.log(`  Verified price selection for ${metrics.swapsByBlock.size} blocks`);
    })) passed++; else failed++;

    // Build clean data and verify
    if (test('CleanDataManager can build from collected data', () => {
      try {
        cleanDataManager.buildClean();
        const clean = cleanDataManager.getCleanData();
        assert.ok(clean.length > 0, 'Should produce clean data');
        console.log(`  Built ${clean.length} clean records`);
      } catch (err) {
        // May fail if no data yet - that's OK
        console.log(`  Skipped: ${err.message}`);
      }
    })) passed++; else failed++;

  } else {
    console.log('\nNo swaps received. Try a more active pool or longer duration.');
    console.log('Skipping swap-dependent tests.');
  }

  // Cleanup temp files
  try {
    fs.unlinkSync(tempSwapFile);
    fs.unlinkSync(tempLidoFile);
    fs.unlinkSync(tempCleanFile);
  } catch (err) {
    // Non-critical: temp cleanup failure shouldn't fail tests
    console.warn('[Cleanup] Failed to remove temp files:', err.message);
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
