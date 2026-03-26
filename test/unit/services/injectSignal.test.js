/**
 * Unit tests for Executor.injectSignal().
 *
 * Tests the signal injection method which computes a target midPrice
 * from a BPS offset relative to the mean and prepares a synthetic swap.
 *
 * Run with: node test/unit/services/injectSignal.test.js
 */

import assert from 'assert';
import EventEmitter from 'events';
import { Executor } from '../../../services/executor.js';

// Test helpers
let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    failed++;
  }
}

// ========== Mocks ==========

function createMockStrategy() {
  const strategy = new EventEmitter();
  strategy.recommendedDebounceSecs = 0;
  strategy.onSwap = () => {};
  strategy.onNewBlock = () => {};
  return strategy;
}

function createMockCleanDataManager(strategy, cleanData) {
  return {
    strategy,
    buildClean: () => {},
    updateClean: () => {},
    getCleanData: () => cleanData,
  };
}

function createMockDataStore() {
  return {
    getSwaps: () => [],
    appendSwap: async (swap) => swap,
  };
}

function createMockSignalExecutor(thresholdInfo) {
  return {
    getThresholdInfo: () => thresholdInfo,
    execute: async () => ({ position: 'NEUTRAL', action: 'NO_ACTION', signal: 'NO_SIGNAL' }),
  };
}

// ========== Tests ==========

console.log('\n--- injectSignal: basic tests ---');

test('injectSignal returns null when not paused', () => {
  const strategy = createMockStrategy();
  const cleanData = [
    { lastMidPrice: 1.0, blockNumber: 100, timestamp: 1000 },
    { lastMidPrice: 1.001, blockNumber: 101, timestamp: 1001 },
  ];
  const executor = new Executor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: createMockSignalExecutor(null),
    manualSignal: false,
  });
  const result = executor.injectSignal(5);
  assert.strictEqual(result, null);
});

test('injectSignal returns null with insufficient clean data', () => {
  const strategy = createMockStrategy();
  const cleanData = [{ lastMidPrice: 1.0, blockNumber: 100 }]; // Only 1 record
  const executor = new Executor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: createMockSignalExecutor(null),
    manualSignal: true,
  });
  const result = executor.injectSignal(5);
  assert.strictEqual(result, null);
});

test('injectSignal returns null when thresholds unavailable', () => {
  const strategy = createMockStrategy();
  const cleanData = [
    { lastMidPrice: 1.0, blockNumber: 100 },
    { lastMidPrice: 1.001, blockNumber: 101 },
  ];
  const executor = new Executor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: createMockSignalExecutor(null),
    manualSignal: true,
  });
  const result = executor.injectSignal(5);
  assert.strictEqual(result, null);
});

console.log('\n--- injectSignal: signal computation ---');

test('injectSignal computes correct target midPrice (positive BPS)', () => {
  const mu = 1.0;
  const strategy = createMockStrategy();
  const cleanData = [
    { lastMidPrice: 0.999, blockNumber: 100 },
    { lastMidPrice: 1.001, blockNumber: 101 },
  ];
  const thresholdInfo = {
    thresholds: { mu, sigma: 0.001, thresholdHigh: 1.0005, thresholdLow: 0.9995 },
    meanMidPrice: mu,
    currentValue: 1.001,
    computedSignal: 'TOKEN0_BUY',
  };
  const executor = new Executor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: createMockSignalExecutor(thresholdInfo),
    manualSignal: true,
  });

  const result = executor.injectSignal(5);

  assert.ok(result);
  assert.strictEqual(result.bpsDiff, 5);
  // targetMidPrice = 1.0 * (1 + 5/10000) = 1.0005
  assert.ok(Math.abs(result.targetMidPrice - 1.0005) < 1e-10);
  assert.strictEqual(result.meanMidPrice, mu);
  // expectedSignal is computed from target price vs thresholds (not pre-inject state)
  // target = 1.0 * (1 + 5/10000) = 1.0005 >= thresholdHigh (1.0005) → TOKEN1_BUY
  assert.strictEqual(result.expectedSignal, 'TOKEN1_BUY');
});

test('injectSignal computes correct target midPrice (negative BPS)', () => {
  const mu = 1.0;
  const strategy = createMockStrategy();
  const cleanData = [
    { lastMidPrice: 0.999, blockNumber: 100 },
    { lastMidPrice: 1.001, blockNumber: 101 },
  ];
  const thresholdInfo = {
    thresholds: { mu, sigma: 0.001, thresholdHigh: 1.0005, thresholdLow: 0.9995 },
    meanMidPrice: mu,
    currentValue: 1.001,
    computedSignal: 'NO_SIGNAL',
  };
  const executor = new Executor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: createMockSignalExecutor(thresholdInfo),
    manualSignal: true,
  });

  const result = executor.injectSignal(-10);

  assert.ok(result);
  assert.strictEqual(result.bpsDiff, -10);
  // targetMidPrice = 1.0 * (1 - 10/10000) = 0.999
  assert.ok(Math.abs(result.targetMidPrice - 0.999) < 1e-10);
});

test('injectSignal sets injectedSignal state correctly', () => {
  const mu = 1.0;
  const strategy = createMockStrategy();
  const cleanData = [
    { lastMidPrice: 0.999, blockNumber: 100 },
    { lastMidPrice: 1.001, blockNumber: 101 },
  ];
  const thresholdInfo = {
    thresholds: { mu, sigma: 0.001, thresholdHigh: 1.0005, thresholdLow: 0.9995 },
    meanMidPrice: mu,
    currentValue: 1.001,
    computedSignal: 'TOKEN0_BUY',
  };
  const executor = new Executor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: createMockSignalExecutor(thresholdInfo),
    manualSignal: true,
  });

  executor.injectSignal(5);

  assert.ok(executor.injectedSignal);
  assert.strictEqual(executor.injectedSignal.armed, true);
  assert.strictEqual(executor.injectedSignal.bpsDiff, 5);
  assert.strictEqual(typeof executor.injectedSignal.sqrtPriceX96, 'bigint');
  assert.strictEqual(typeof executor.injectedSignal.tick, 'number');
  assert.ok(Math.abs(executor.injectedSignal.targetMidPrice - 1.0005) < 1e-10);
});

test('injectSignal sqrtPriceX96 round-trips to correct midPrice', () => {
  const mu = 1.05; // typical wstETH/WETH ratio
  const strategy = createMockStrategy();
  const cleanData = [
    { lastMidPrice: 1.049, blockNumber: 100 },
    { lastMidPrice: 1.051, blockNumber: 101 },
  ];
  const thresholdInfo = {
    thresholds: { mu, sigma: 0.001, thresholdHigh: 1.0505, thresholdLow: 1.0495 },
    meanMidPrice: mu,
    currentValue: 1.051,
    computedSignal: 'TOKEN0_BUY',
  };
  const executor = new Executor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: createMockSignalExecutor(thresholdInfo),
    manualSignal: true,
  });

  executor.injectSignal(3);

  // Round-trip: convert sqrtPriceX96 back to midPrice (same as DataStore.normalizeSwap)
  const sqrtPrice = Number(executor.injectedSignal.sqrtPriceX96);
  const sqrtRatio = sqrtPrice / Math.pow(2, 96);
  const recoveredMidPrice = Math.pow(sqrtRatio, 2);

  // Target: mu * (1 + 3/10000) = 1.05 * 1.0003 = 1.050315
  const expectedMidPrice = mu * (1 + 3 / 10000);
  // Allow small floating-point error (< 0.001 BPS)
  const errorBps = Math.abs(recoveredMidPrice - expectedMidPrice) / expectedMidPrice * 10000;
  assert.ok(errorBps < 0.001, `Round-trip error too large: ${errorBps.toFixed(6)} BPS`);
});

test('injectSignal with 0 BPS returns target at mean', () => {
  const mu = 1.0;
  const strategy = createMockStrategy();
  const cleanData = [
    { lastMidPrice: 0.999, blockNumber: 100 },
    { lastMidPrice: 1.001, blockNumber: 101 },
  ];
  const thresholdInfo = {
    thresholds: { mu, sigma: 0.001, thresholdHigh: 1.0005, thresholdLow: 0.9995 },
    meanMidPrice: mu,
    currentValue: 1.001,
    computedSignal: 'NO_SIGNAL',
  };
  const executor = new Executor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: createMockSignalExecutor(thresholdInfo),
    manualSignal: true,
  });

  const result = executor.injectSignal(0);

  assert.ok(result);
  assert.ok(Math.abs(result.targetMidPrice - mu) < 1e-10);
});

// ========== Summary ==========
console.log(`\ninjectSignal tests completed: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
