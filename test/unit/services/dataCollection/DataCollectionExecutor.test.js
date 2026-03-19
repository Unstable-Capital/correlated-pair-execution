/**
 * Unit tests for DataCollectionExecutor.
 *
 * Run with: node test/unit/services/dataCollection/DataCollectionExecutor.test.js
 */

import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import EventEmitter from 'events';
import { DataCollectionExecutor } from '../../../../services/dataCollection/DataCollectionExecutor.js';
import { VirtualPositionTracker } from '../../../../services/dataCollection/VirtualPositionTracker.js';
import { NdjsonLogger } from '../../../../services/dataCollection/NdjsonLogger.js';
import { Signal, Position, Action } from '../../../../services/constants.js';

// Test helpers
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

// ========== Mocks ==========

function createMockStrategy() {
  const strategy = new EventEmitter();
  strategy.recommendedDebounceSecs = 0;
  strategy.onSwap = () => {};
  strategy.onNewBlock = () => {};
  return strategy;
}

function createMockDataStore() {
  const swaps = [];
  return {
    getSwaps: () => swaps,
    getLido: () => [],
    appendSwap: async (swap) => {
      swaps.push(swap);
      return swap;
    },
  };
}

function createMockCleanDataManager(strategy, initialCleanData = []) {
  let cleanData = initialCleanData;
  return {
    strategy,
    buildClean: () => {},
    updateClean: () => {},
    getCleanData: () => cleanData,
    _setCleanData: (data) => { cleanData = data; },
  };
}

function createMockSignalExecutor(thresholdResult) {
  return {
    getThresholdInfo: () => thresholdResult,
    getThresholdInfoBatch: (_cleanData, _config, _requireLido, bpsArray) =>
      bpsArray.map(() => thresholdResult),
  };
}

console.log('DataCollectionExecutor Tests\n');

let passed = 0;
let failed = 0;

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-executor-test-'));

// ========== Constructor Validation ==========
console.log('--- Constructor Validation ---');

if (test('throws if dataStore missing', () => {
  assert.throws(() => new DataCollectionExecutor({}), /dataStore/);
})) passed++; else failed++;

if (test('throws if dcBpsValues missing', () => {
  const strategy = createMockStrategy();
  assert.throws(() => new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(path.join(tempDir, 'throw.ndjson')),
    dcBpsValues: [],
    dcWindowBlocks: [300000],
  }), /dcBpsValues/);
})) passed++; else failed++;

// ========== Pipeline Execution ==========
console.log('\n--- Pipeline Execution ---');

if (await testAsync('runDCPipeline logs triggered signals', async () => {
  const outputFile = path.join(tempDir, 'pipeline1.ndjson');
  const strategy = createMockStrategy();

  // Create clean data with enough records
  const cleanData = [];
  for (let i = 0; i < 100; i++) {
    cleanData.push({
      blockNumber: 1000 + i,
      lastMidPrice: 0.0005 + (i * 0.000001),
      lidoPrice: 1.0,
    });
  }

  const thresholdResult = {
    thresholds: {
      mu: 0.0005050,
      sigma: 0.0000029,
      thresholdHigh: 0.0005126,
      thresholdLow: 0.0004974,
      lastMidPrice: 0.0005099,
    },
    currentValue: 0.0004900, // Below thresholdLow → TOKEN0_BUY
    currentValuePercentile: 5,
    computedSignal: Signal.TOKEN0_BUY,
    relativePosition: -165,
  };

  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: createMockSignalExecutor(thresholdResult),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [100, 200],
    dcWindowBlocks: [500],
    dcFetchQuotes: false,
    chain: 'base',
    poolAddress: '0xtest',
    pairConfig: { thresholdMethod: 'bps', signalBps: 100 },
    queueName: 'dc-test-1',
  });

  await executor.runDCPipeline();
  await executor.flush();

  const lines = fs.readFileSync(outputFile, 'utf8').trim().split(os.EOL);
  // legend + 2 signal records + 2 threshold_entry + 1 in_threshold + 1 session_stop
  assert.strictEqual(lines.length, 7);

  const legend = JSON.parse(lines[0]);
  assert.strictEqual(legend.type, 'legend');

  const record1 = JSON.parse(lines[1]);
  assert.strictEqual(record1.type, 'signal');
  assert.strictEqual(record1.chain, 'base');
  assert.strictEqual(record1.pool, '0xtest');
  assert.strictEqual(record1.windowBlocks, 500);
  assert.strictEqual(record1.signalBps, 100);
  assert.strictEqual(record1.signal, Signal.TOKEN0_BUY);
  assert.strictEqual(record1.action, Action.LONG_TOKEN0);
  assert.strictEqual(record1.previousPosition, Position.NEUTRAL);
  assert.strictEqual(record1.newPosition, Position.TOKEN0);
  assert.strictEqual(record1.thresholdMethod, 'bps');
  assert.ok(typeof record1.mu === 'number');
  assert.ok(typeof record1.sigma === 'number');
  assert.ok(typeof record1.bpsFromMean === 'number');

  const record2 = JSON.parse(lines[2]);
  assert.strictEqual(record2.signalBps, 200);

  // Threshold entry records (bps=100 and bps=200 both crossed on first cycle)
  const thresholdEntry1 = JSON.parse(lines[3]);
  assert.strictEqual(thresholdEntry1.type, 'threshold_entry');
  assert.strictEqual(thresholdEntry1.signalBps, 100);
  assert.strictEqual(thresholdEntry1.windowBlocks, 500);
  assert.strictEqual(thresholdEntry1.swapDirection, 'TOKEN1_TO_TOKEN0'); // bpsFromMean < 0
  assert.ok(thresholdEntry1.bpsFromMean < 0, 'bpsFromMean should be negative for TOKEN0_BUY');
  const thresholdEntry2 = JSON.parse(lines[4]);
  assert.strictEqual(thresholdEntry2.type, 'threshold_entry');
  assert.strictEqual(thresholdEntry2.signalBps, 200);

  // In-threshold sample (price is above lowest BPS, first sample fires immediately)
  const sample = JSON.parse(lines[5]);
  assert.strictEqual(sample.type, 'in_threshold');
  assert.strictEqual(sample.windowBlocks, 500);
  assert.strictEqual(sample.swapDirection, 'TOKEN1_TO_TOKEN0');

  executor.stop();
})) passed++; else failed++;

if (await testAsync('runDCPipeline skips when no position change (same signal zone)', async () => {
  const outputFile = path.join(tempDir, 'pipeline2.ndjson');
  const strategy = createMockStrategy();

  const cleanData = [];
  for (let i = 0; i < 100; i++) {
    cleanData.push({ blockNumber: 2000 + i, lastMidPrice: 0.0005 + (i * 0.000001), lidoPrice: 1.0 });
  }

  const thresholdResult = {
    thresholds: {
      mu: 0.0005050, sigma: 0.0000029,
      thresholdHigh: 0.0005126, thresholdLow: 0.0004974,
      lastMidPrice: 0.0005099,
    },
    currentValue: 0.0004900,
    currentValuePercentile: 5,
    computedSignal: Signal.TOKEN0_BUY,
    relativePosition: -165,
  };

  const tracker = new VirtualPositionTracker();

  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: createMockSignalExecutor(thresholdResult),
    virtualPositionTracker: tracker,
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [100],
    dcWindowBlocks: [500],
    dcFetchQuotes: false,
    chain: 'base',
    poolAddress: '0xtest2',
    pairConfig: { thresholdMethod: 'bps', signalBps: 100 },
    queueName: 'dc-test-2',
  });

  // First call: triggers (NEUTRAL → TOKEN0)
  await executor.runDCPipeline();
  await executor.flush();

  // Second call: same signal zone, no position change
  await executor.runDCPipeline();
  await executor.flush();

  const lines = fs.readFileSync(outputFile, 'utf8').trim().split(os.EOL);
  // legend + 1 signal + 1 threshold_entry + 1 in_threshold (first cycle)
  // Second cycle: no position change, no new threshold crossing (already above), no sample (period not elapsed)
  // + 2 session_stop records (one per flush)
  assert.strictEqual(lines.length, 6);

  executor.stop();
})) passed++; else failed++;

if (await testAsync('binary search correctly slices cleanData for different window sizes', async () => {
  const outputFile = path.join(tempDir, 'pipeline3.ndjson');
  const strategy = createMockStrategy();

  // Create 1000 records, blocks 1000-1999
  const cleanData = [];
  for (let i = 0; i < 1000; i++) {
    cleanData.push({ blockNumber: 1000 + i, lastMidPrice: 0.0005, lidoPrice: 1.0 });
  }

  // Signal that triggers on first call
  let callCount = 0;
  const thresholdResult = {
    thresholds: { mu: 0.0005, sigma: 0.000001, thresholdHigh: 0.00051, thresholdLow: 0.00049, lastMidPrice: 0.0005 },
    currentValue: 0.00048,
    currentValuePercentile: 5,
    computedSignal: Signal.TOKEN0_BUY,
    relativePosition: -200,
  };
  const signalExecutor = {
    getThresholdInfo: (data, config) => {
      callCount++;
      // Verify sliced data size is correct for windowBlocks
      if (config.signalBps === 100) {
        // windowBlocks=500: should get records from block 1499+ (blocks 1499-1999 = 501 records)
        assert.ok(data.length <= 501, `Small window: expected <=501, got ${data.length}`);
        assert.ok(data[0].blockNumber >= 1499, `Small window: first block should be >=1499, got ${data[0].blockNumber}`);
      }
      return thresholdResult;
    },
    getThresholdInfoBatch: (data, config, _requireLido, bpsArray) => {
      // Validate sliced data via same assertions
      callCount++;
      assert.ok(data.length <= 501, `Small window: expected <=501, got ${data.length}`);
      assert.ok(data[0].blockNumber >= 1499, `Small window: first block should be >=1499, got ${data[0].blockNumber}`);
      return bpsArray.map(() => thresholdResult);
    },
  };

  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor,
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [100],
    dcWindowBlocks: [500],
    dcFetchQuotes: false,
    chain: 'base',
    poolAddress: '0xtest3',
    pairConfig: { thresholdMethod: 'bps', signalBps: 100 },
    queueName: 'dc-test-3',
  });

  await executor.runDCPipeline();
  assert.ok(callCount > 0, 'getThresholdInfo should have been called');

  executor.stop();
})) passed++; else failed++;

if (await testAsync('pause prevents pipeline from running', async () => {
  const strategy = createMockStrategy();
  const cleanData = [
    { blockNumber: 100, lastMidPrice: 0.0005 },
    { blockNumber: 200, lastMidPrice: 0.0005 },
  ];

  let signalCalled = false;
  const signalExecutor = {
    getThresholdInfo: () => { signalCalled = true; return null; },
    getThresholdInfoBatch: (_d, _c, _r, bpsArray) => { signalCalled = true; return bpsArray.map(() => null); },
  };

  const outputFile = path.join(tempDir, 'pipeline4.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor,
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [100],
    dcWindowBlocks: [500],
    dcFetchQuotes: false,
    chain: 'base',
    poolAddress: '0xtest4',
    pairConfig: {},
    queueName: 'dc-test-4',
  });

  executor.pause();
  assert.strictEqual(executor.isPaused(), true);

  // Emit dataReady — should not run since paused
  strategy.emit('dataReady');
  // Wait a tick for any async work
  await new Promise(r => setTimeout(r, 50));

  // signalCalled might be true from runDCPipeline direct call (if debounce passes)
  // but paused flag prevents strategy.on('dataReady') from scheduling
  executor.stop();
  assert.strictEqual(signalCalled, false, 'signalExecutor should not be called while paused');
})) passed++; else failed++;

// ========== Multi-Block Quote Delay ==========
console.log('\n--- Multi-Block Quote Delay ---');

if (test('dcQuoteBlocksMap builds from default', () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'multiblock1.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [1, 2],
    dcWindowBlocks: [30000, 60000],
    dcFetchQuotes: false,
    dcQuoteBlocksDefault: 3,
    chain: 'base',
    poolAddress: '0xtest-mb1',
    pairConfig: {},
    queueName: 'dc-test-mb1',
  });

  // All 4 combos should have default=3
  assert.strictEqual(executor.dcQuoteBlocksMap.get('30000|1'), 3);
  assert.strictEqual(executor.dcQuoteBlocksMap.get('30000|2'), 3);
  assert.strictEqual(executor.dcQuoteBlocksMap.get('60000|1'), 3);
  assert.strictEqual(executor.dcQuoteBlocksMap.get('60000|2'), 3);
  executor.stop();
})) passed++; else failed++;

if (test('dcQuoteBlocksMap overrides specific combos', () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'multiblock2.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [1, 2],
    dcWindowBlocks: [30000, 60000],
    dcFetchQuotes: false,
    dcQuoteBlocksDefault: 2,
    dcQuoteBlocksOverrides: '30000:1=5,60000:2=1',
    chain: 'base',
    poolAddress: '0xtest-mb2',
    pairConfig: {},
    queueName: 'dc-test-mb2',
  });

  assert.strictEqual(executor.dcQuoteBlocksMap.get('30000|1'), 5);  // overridden
  assert.strictEqual(executor.dcQuoteBlocksMap.get('30000|2'), 2);  // default
  assert.strictEqual(executor.dcQuoteBlocksMap.get('60000|1'), 2);  // default
  assert.strictEqual(executor.dcQuoteBlocksMap.get('60000|2'), 1);  // overridden
  executor.stop();
})) passed++; else failed++;

if (await testAsync('_scheduleQuoteEntries creates entries for offsets 0..K-1', async () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'multiblock3.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    quoteCoordinator: { getQuotes: async () => ({ quotes: [] }) },
    dcBpsValues: [1],
    dcWindowBlocks: [30000],
    dcFetchQuotes: true,
    dcQuoteAmountsToken0: ['100'],
    dcQuoteAmountsToken1: ['200'],
    dcQuoteBlocksDefault: 3,
    chain: 'base',
    poolAddress: '0xtest-mb3',
    pairConfig: {},
    queueName: 'dc-test-mb3',
    token0Address: '0xtoken0',
    token1Address: '0xtoken1',
  });

  const triggeredCombos = [
    { windowBlocks: 30000, signalBps: 1, swapDirection: 'TOKEN1_TO_TOKEN0' },
  ];
  const signalBlock = 1000;
  const maxTarget = executor._scheduleQuoteEntries(triggeredCombos, signalBlock, null);

  // K=3, so offsets 0, 1, 2 → targetBlocks 1000, 1001, 1002
  assert.strictEqual(executor._pendingQuoteBlocks.length, 3);
  assert.strictEqual(executor._pendingQuoteBlocks[0].targetBlock, 1000);
  assert.strictEqual(executor._pendingQuoteBlocks[1].targetBlock, 1001);
  assert.strictEqual(executor._pendingQuoteBlocks[2].targetBlock, 1002);
  assert.strictEqual(executor._pendingQuoteBlocks[0].swapDirection, 'TOKEN1_TO_TOKEN0');
  assert.strictEqual(executor._pendingQuoteBlocks[0].amount, '200'); // token1 input
  assert.strictEqual(maxTarget, 1002);
  executor.stop();
})) passed++; else failed++;

if (await testAsync('_scheduleQuoteEntries deduplicates same direction/amount/targetBlock', async () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'multiblock4.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    quoteCoordinator: { getQuotes: async () => ({ quotes: [] }) },
    dcBpsValues: [1, 2],
    dcWindowBlocks: [30000],
    dcFetchQuotes: true,
    dcQuoteAmountsToken0: ['100'],
    dcQuoteAmountsToken1: [],
    dcQuoteBlocksDefault: 2,
    chain: 'base',
    poolAddress: '0xtest-mb4',
    pairConfig: {},
    queueName: 'dc-test-mb4',
    token0Address: '0xtoken0',
    token1Address: '0xtoken1',
  });

  // Two combos with same direction (TOKEN0_TO_TOKEN1) → same targetBlocks
  const triggeredCombos = [
    { windowBlocks: 30000, signalBps: 1, swapDirection: 'TOKEN0_TO_TOKEN1' },
    { windowBlocks: 30000, signalBps: 2, swapDirection: 'TOKEN0_TO_TOKEN1' },
  ];
  executor._scheduleQuoteEntries(triggeredCombos, 5000, null);

  // K=2, offsets 0 and 1 → 2 entries (deduped per block), each with 2 triggeredBy entries
  assert.strictEqual(executor._pendingQuoteBlocks.length, 2);
  assert.strictEqual(executor._pendingQuoteBlocks[0].targetBlock, 5000);
  assert.strictEqual(executor._pendingQuoteBlocks[1].targetBlock, 5001);
  assert.strictEqual(executor._pendingQuoteBlocks[0].triggeredBy.length, 2);
  assert.strictEqual(executor._pendingQuoteBlocks[1].triggeredBy.length, 2);
  executor.stop();
})) passed++; else failed++;

if (await testAsync('_scheduleQuoteEntries creates single offset=0 entry when K=1', async () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'multiblock5.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    quoteCoordinator: { getQuotes: async () => ({ quotes: [] }) },
    dcBpsValues: [1],
    dcWindowBlocks: [30000],
    dcFetchQuotes: true,
    dcQuoteAmountsToken0: ['100'],
    dcQuoteAmountsToken1: [],
    dcQuoteBlocksDefault: 1,
    chain: 'base',
    poolAddress: '0xtest-mb5',
    pairConfig: {},
    queueName: 'dc-test-mb5',
    token0Address: '0xtoken0',
    token1Address: '0xtoken1',
  });

  const triggeredCombos = [
    { windowBlocks: 30000, signalBps: 1, swapDirection: 'TOKEN0_TO_TOKEN1' },
  ];
  const maxTarget = executor._scheduleQuoteEntries(triggeredCombos, 1000, null);

  // K=1 → just offset=0 → 1 entry at targetBlock=1000
  assert.strictEqual(executor._pendingQuoteBlocks.length, 1);
  assert.strictEqual(executor._pendingQuoteBlocks[0].targetBlock, 1000);
  assert.strictEqual(maxTarget, 1000);
  executor.stop();
})) passed++; else failed++;

if (await testAsync('_fireReadyQuotes drains ready entries', async () => {
  const strategy = createMockStrategy();
  const cleanData = [
    { blockNumber: 999, lastMidPrice: 0.0005 },
    { blockNumber: 1000, lastMidPrice: 0.0005 },
  ];
  const outputFile = path.join(tempDir, 'multiblock6.ndjson');
  let quoteCallCount = 0;
  const mockQuoteCoordinator = {
    getQuotes: async () => {
      quoteCallCount++;
      return {
        quotes: [{
          protocol: 'TestAdapter',
          amountReturned: 99999n,
          estimatedGas: 100000n,
          fetchDurationMs: 10,
        }],
      };
    },
  };

  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    quoteCoordinator: mockQuoteCoordinator,
    dcBpsValues: [1],
    dcWindowBlocks: [30000],
    dcFetchQuotes: true,
    dcQuoteAmountsToken0: ['100'],
    dcQuoteAmountsToken1: [],
    dcQuoteBlocksDefault: 1,
    chain: 'base',
    poolAddress: '0xtest-mb6',
    pairConfig: {},
    queueName: 'dc-test-mb6',
    token0Address: '0xtoken0',
    token1Address: '0xtoken1',
  });

  // Manually push pending entries
  executor._pendingQuoteBlocks.push({
    swapDirection: 'TOKEN0_TO_TOKEN1',
    amount: '100',
    targetBlock: 1001,
    signalBlock: 1000,
    triggeredBy: [{ windowBlocks: 30000, signalBps: 1 }],
    logger: null,
  });
  executor._pendingQuoteBlocks.push({
    swapDirection: 'TOKEN0_TO_TOKEN1',
    amount: '100',
    targetBlock: 1002,
    signalBlock: 1000,
    triggeredBy: [{ windowBlocks: 30000, signalBps: 1 }],
    logger: null,
  });

  // Fire at block 1001 — should drain only the first entry
  const records1 = await executor._fireReadyQuotes(1001);
  assert.strictEqual(records1.length, 1);
  assert.strictEqual(records1[0].blockOffset, 1);
  assert.strictEqual(records1[0].signalBlock, 1000);
  assert.strictEqual(executor._pendingQuoteBlocks.length, 1); // 1002 still pending

  // Fire at block 1002 — should drain the second
  const records2 = await executor._fireReadyQuotes(1002);
  assert.strictEqual(records2.length, 1);
  assert.strictEqual(records2[0].blockOffset, 2);
  assert.strictEqual(executor._pendingQuoteBlocks.length, 0);

  assert.strictEqual(quoteCallCount, 2);
  executor.stop();
})) passed++; else failed++;

if (await testAsync('stop clears pending quote blocks', async () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'multiblock7.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [1],
    dcWindowBlocks: [30000],
    dcFetchQuotes: false,
    chain: 'base',
    poolAddress: '0xtest-mb7',
    pairConfig: {},
    queueName: 'dc-test-mb7',
  });

  executor._pendingQuoteBlocks.push({ targetBlock: 999 });
  executor.stop();
  assert.strictEqual(executor._pendingQuoteBlocks.length, 0);
})) passed++; else failed++;

// ========== Multi-Amount ==========
console.log('\n--- Multi-Amount ---');

if (test('constructor stores dcQuoteAmountsToken0 and Token1', () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'multiamt1.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [1],
    dcWindowBlocks: [30000],
    dcFetchQuotes: false,
    dcQuoteAmountsToken0: ['100', '200'],
    dcQuoteAmountsToken1: ['300'],
    chain: 'base',
    poolAddress: '0xtest-ma1',
    pairConfig: {},
    queueName: 'dc-test-ma1',
  });

  assert.deepStrictEqual(executor.dcQuoteAmountsToken0, ['100', '200']);
  assert.deepStrictEqual(executor.dcQuoteAmountsToken1, ['300']);
  executor.stop();
})) passed++; else failed++;

if (test('dcQuoteBlocksMap handles decimal BPS in overrides', () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'multiamt-dec.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [0.5, 1],
    dcWindowBlocks: [30000],
    dcFetchQuotes: false,
    dcQuoteBlocksDefault: 2,
    dcQuoteBlocksOverrides: '30000:0.5=5',
    chain: 'base',
    poolAddress: '0xtest-dec',
    pairConfig: {},
    queueName: 'dc-test-dec',
  });

  assert.strictEqual(executor.dcQuoteBlocksMap.get('30000|0.5'), 5);  // overridden decimal
  assert.strictEqual(executor.dcQuoteBlocksMap.get('30000|1'), 2);    // default
  executor.stop();
})) passed++; else failed++;

if (await testAsync('_scheduleQuoteEntries + _fireReadyQuotes handles multiple amounts', async () => {
  const strategy = createMockStrategy();
  const cleanData = [
    { blockNumber: 999, lastMidPrice: 0.0005 },
    { blockNumber: 1000, lastMidPrice: 0.0005 },
  ];
  const outputFile = path.join(tempDir, 'multiamt-group.ndjson');
  const quoteKeys = [];
  const mockQuoteCoordinator = {
    getQuotes: async ({ amount }) => {
      quoteKeys.push(amount);
      return {
        quotes: [{
          protocol: 'TestAdapter',
          amountReturned: BigInt(amount) * 2n,
          estimatedGas: 100000n,
          fetchDurationMs: 5,
        }],
      };
    },
  };

  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    quoteCoordinator: mockQuoteCoordinator,
    dcBpsValues: [1],
    dcWindowBlocks: [30000],
    dcFetchQuotes: true,
    dcQuoteAmountsToken0: ['100', '500'],
    dcQuoteAmountsToken1: ['200'],
    dcQuoteBlocksDefault: 1,
    chain: 'base',
    poolAddress: '0xtest-grp',
    pairConfig: {},
    queueName: 'dc-test-grp',
    token0Address: '0xtoken0',
    token1Address: '0xtoken1',
  });

  // TOKEN0_TO_TOKEN1 → uses dcQuoteAmountsToken0 (two amounts)
  const triggeredCombos = [
    { windowBlocks: 30000, signalBps: 1, swapDirection: 'TOKEN0_TO_TOKEN1' },
  ];
  executor._scheduleQuoteEntries(triggeredCombos, 1000, null);
  assert.strictEqual(executor._pendingQuoteBlocks.length, 2); // 2 amounts × 1 offset

  const records = await executor._fireReadyQuotes(1000);
  assert.strictEqual(records.length, 2);
  assert.strictEqual(quoteKeys.length, 2);
  assert.ok(quoteKeys.includes('100'));
  assert.ok(quoteKeys.includes('500'));
  assert.strictEqual(executor._pendingQuoteBlocks.length, 0);
  executor.stop();
})) passed++; else failed++;

if (await testAsync('_fireReadyQuotes writes to logger and increments totalRecordsLogged', async () => {
  const strategy = createMockStrategy();
  const cleanData = [
    { blockNumber: 999, lastMidPrice: 0.0005 },
    { blockNumber: 1000, lastMidPrice: 0.0005 },
  ];
  const outputFile = path.join(tempDir, 'multiblock-logger.ndjson');
  const loggerFile = path.join(tempDir, 'multiblock-logger-out.ndjson');
  const mockQuoteCoordinator = {
    getQuotes: async () => ({
      quotes: [{
        protocol: 'TestAdapter',
        amountReturned: 99999n,
        estimatedGas: 100000n,
        fetchDurationMs: 10,
      }],
    }),
  };
  const testLogger = new NdjsonLogger(loggerFile);

  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    quoteCoordinator: mockQuoteCoordinator,
    dcBpsValues: [1],
    dcWindowBlocks: [30000],
    dcFetchQuotes: true,
    dcQuoteAmountsToken0: ['100'],
    dcQuoteAmountsToken1: [],
    dcQuoteBlocksDefault: 1,
    chain: 'base',
    poolAddress: '0xtest-log',
    pairConfig: {},
    queueName: 'dc-test-log',
    token0Address: '0xtoken0',
    token1Address: '0xtoken1',
  });

  const initialRecords = executor.totalRecordsLogged;

  // Push pending entry WITH a logger
  executor._pendingQuoteBlocks.push({
    swapDirection: 'TOKEN0_TO_TOKEN1',
    amount: '100',
    targetBlock: 1001,
    signalBlock: 1000,
    triggeredBy: [{ windowBlocks: 30000, signalBps: 1 }],
    logger: testLogger,
  });

  const records = await executor._fireReadyQuotes(1001);
  await testLogger.flush();

  assert.strictEqual(records.length, 1);
  assert.strictEqual(executor.totalRecordsLogged, initialRecords + 1);

  // Verify logger wrote to file
  const logLines = fs.readFileSync(loggerFile, 'utf8').trim().split(os.EOL);
  assert.strictEqual(logLines.length, 1);
  const parsed = JSON.parse(logLines[0]);
  assert.strictEqual(parsed.type, 'quote');
  assert.strictEqual(parsed.blockOffset, 1);
  assert.strictEqual(parsed.signalBlock, 1000);

  executor.stop();
})) passed++; else failed++;

if (await testAsync('_buildQuoteRecord produces uniform schema for both success and error', async () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'schema-test.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [1],
    dcWindowBlocks: [30000],
    dcFetchQuotes: false,
    chain: 'base',
    poolAddress: '0xtest-schema',
    pairConfig: {},
    queueName: 'dc-test-schema',
  });

  const base = {
    blockNumber: 1000,
    signalBlock: 999,
    blockOffset: 1,
    swapDirection: 'TOKEN0_TO_TOKEN1',
    amount: '100',
    triggeredBy: [{ windowBlocks: 30000, signalBps: 1 }],
  };

  // Success record
  const successRecord = executor._buildQuoteRecord(base, {
    quotes: [{ protocol: 'A', amountReturned: 100n, estimatedGas: 50n, fetchDurationMs: 5 }],
  }, 10, 0.0005, null);

  // Error record
  const errorRecord = executor._buildQuoteRecord(base, null, null, null, 'timeout');

  // Both must have the same set of keys
  const successKeys = Object.keys(successRecord).sort();
  const errorKeys = Object.keys(errorRecord).sort();
  assert.deepStrictEqual(successKeys, errorKeys, 'Success and error records must have identical keys');

  // Success-specific checks
  assert.strictEqual(successRecord.quoteError, null);
  assert.strictEqual(successRecord.quoteFetchMs, 10);
  assert.strictEqual(successRecord.currentMidPrice, 0.0005);
  assert.ok(successRecord.quotes.length > 0);

  // Error-specific checks
  assert.strictEqual(errorRecord.quoteError, 'timeout');
  assert.strictEqual(errorRecord.quoteFetchMs, null);
  assert.strictEqual(errorRecord.currentMidPrice, null);
  assert.strictEqual(errorRecord.quotes, null);

  executor.stop();
})) passed++; else failed++;

if (await testAsync('injectSignal schedules and fires quotes (fire-and-forget)', async () => {
  const strategy = createMockStrategy();
  const cleanData = [];
  for (let i = 0; i < 100; i++) {
    cleanData.push({ blockNumber: 1000 + i, lastMidPrice: 0.0005 + (i * 0.000001), lidoPrice: 1.0 });
  }

  const outputFile = path.join(tempDir, 'inject-drain.ndjson');
  let quoteCallCount = 0;
  const mockQuoteCoordinator = {
    getQuotes: async () => {
      quoteCallCount++;
      return {
        quotes: [{
          protocol: 'TestAdapter',
          amountReturned: 99999n,
          estimatedGas: 100000n,
          fetchDurationMs: 5,
        }],
      };
    },
  };

  const thresholdResult = {
    thresholds: {
      mu: 0.0005050, sigma: 0.0000029,
      thresholdHigh: 0.0005126, thresholdLow: 0.0004974,
      lastMidPrice: 0.0005099,
    },
    meanMidPrice: 0.0005050,
    currentValue: 0.0004900,
    currentValuePercentile: 5,
    computedSignal: Signal.TOKEN0_BUY,
    relativePosition: -165,
  };

  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: createMockSignalExecutor(thresholdResult),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    quoteCoordinator: mockQuoteCoordinator,
    dcBpsValues: [1],
    dcWindowBlocks: [500],
    dcFetchQuotes: true,
    dcQuoteAmountsToken1: ['200'],  // TOKEN0_BUY → TOKEN1_TO_TOKEN0 → uses token1 amounts
    dcQuoteAmountsToken0: [],
    dcQuoteBlocksDefault: 3,        // K=3 → offsets 0, 1, 2
    chain: 'base',
    poolAddress: '0xtest-inject-drain',
    pairConfig: { thresholdMethod: 'bps', signalBps: 1 },
    queueName: 'dc-test-inject-drain',
    token0Address: '0xtoken0',
    token1Address: '0xtoken1',
  });

  const result = await executor.injectSignal(5);

  // Fire-and-forget: quoteGroups and delayedRecords are empty arrays (quotes fire in background)
  assert.ok(result != null, 'injectSignal should return a result');
  assert.deepStrictEqual(result.quoteGroups, []);
  assert.deepStrictEqual(result.delayedRecords, []);
  // Signal should have triggered
  assert.ok(result.triggeredCombos.length > 0, 'should have triggered combos');

  // Only offset=0 fires immediately; offsets 1,2 remain pending for newBlock events
  // (matches live mode: _fireReadyQuotes(signalBlock) only drains offset=0)
  assert.strictEqual(executor._pendingQuoteBlocks.length, 2, 'offsets 1,2 should remain pending');

  // Wait for offset=0 fire-and-forget to complete
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(quoteCallCount, 1, 'only offset=0 quote should have fired');

  // Simulate newBlock events to drain remaining offsets (production path)
  // signalBlock = latestCleanBlock + 1 = 1099 + 1 = 1100; offsets target 1100, 1101, 1102
  const signalBlock = cleanData[cleanData.length - 1].blockNumber + 1;
  executor.emit('newBlock', signalBlock + 1);
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(quoteCallCount, 2, 'offset=1 should drain on newBlock');
  assert.strictEqual(executor._pendingQuoteBlocks.length, 1, 'offset=2 still pending');

  executor.emit('newBlock', signalBlock + 2);
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(quoteCallCount, 3, 'offset=2 should drain on next newBlock');
  assert.strictEqual(executor._pendingQuoteBlocks.length, 0, 'all entries drained');

  executor.stop();
})) passed++; else failed++;

// ========== Display Amounts & Quote Labels ==========
console.log('\n--- Display Amounts & Quote Labels ---');

if (test('display amounts default to wei amounts when not provided', () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'display1.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [1],
    dcWindowBlocks: [30000],
    dcFetchQuotes: false,
    dcQuoteAmountsToken0: ['100000000000000', '500000000000000'],
    dcQuoteAmountsToken1: ['100000000000000000'],
    // no dcDisplayAmountsToken0/Token1
    chain: 'base',
    poolAddress: '0xtest-disp1',
    pairConfig: {},
    queueName: 'dc-test-disp1',
  });

  // Falls back to wei amounts
  assert.deepStrictEqual(executor.dcDisplayAmountsToken0, ['100000000000000', '500000000000000']);
  assert.deepStrictEqual(executor.dcDisplayAmountsToken1, ['100000000000000000']);
  executor.stop();
})) passed++; else failed++;

if (test('display amounts stored when provided', () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'display2.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [1],
    dcWindowBlocks: [30000],
    dcFetchQuotes: false,
    dcQuoteAmountsToken0: ['100000000000000', '500000000000000'],
    dcQuoteAmountsToken1: ['100000000000000000'],
    dcDisplayAmountsToken0: ['0.0001', '0.0005'],
    dcDisplayAmountsToken1: ['0.1'],
    chain: 'base',
    poolAddress: '0xtest-disp2',
    pairConfig: {},
    queueName: 'dc-test-disp2',
  });

  assert.deepStrictEqual(executor.dcDisplayAmountsToken0, ['0.0001', '0.0005']);
  assert.deepStrictEqual(executor.dcDisplayAmountsToken1, ['0.1']);
  executor.stop();
})) passed++; else failed++;

if (test('_getDisplayAmount returns human-readable for known amounts', () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'display3.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [1],
    dcWindowBlocks: [30000],
    dcFetchQuotes: false,
    dcQuoteAmountsToken0: ['100', '500'],
    dcQuoteAmountsToken1: ['200'],
    dcDisplayAmountsToken0: ['0.0001', '0.0005'],
    dcDisplayAmountsToken1: ['0.1'],
    chain: 'base',
    poolAddress: '0xtest-disp3',
    pairConfig: {},
    queueName: 'dc-test-disp3',
    token0Address: '0xtoken0',
    token1Address: '0xtoken1',
  });

  // TOKEN0_TO_TOKEN1 uses token0 amounts
  assert.strictEqual(executor._getDisplayAmount('TOKEN0_TO_TOKEN1', '100'), '0.0001');
  assert.strictEqual(executor._getDisplayAmount('TOKEN0_TO_TOKEN1', '500'), '0.0005');
  // TOKEN1_TO_TOKEN0 uses token1 amounts
  assert.strictEqual(executor._getDisplayAmount('TOKEN1_TO_TOKEN0', '200'), '0.1');
  // Unknown amount falls back to wei
  assert.strictEqual(executor._getDisplayAmount('TOKEN0_TO_TOKEN1', '999'), '999');
  executor.stop();
})) passed++; else failed++;

if (test('_buildQuoteLabel formats correctly', () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'display4.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [1],
    dcWindowBlocks: [30000],
    dcFetchQuotes: false,
    dcQuoteAmountsToken0: ['100'],
    dcQuoteAmountsToken1: ['200'],
    dcDisplayAmountsToken0: ['0.0001'],
    dcDisplayAmountsToken1: ['0.1'],
    chain: 'base',
    poolAddress: '0xtest-disp4',
    pairConfig: {},
    queueName: 'dc-test-disp4',
    token0Address: '0xtoken0',
    token1Address: '0xtoken1',
  });

  // Immediate quote (no offset)
  assert.strictEqual(
    executor._buildQuoteLabel(1000, 'TOKEN0_TO_TOKEN1', '100'),
    'blk=1000 T0\u2192T1 0.0001'
  );
  // Delayed quote with offset
  assert.strictEqual(
    executor._buildQuoteLabel(1003, 'TOKEN1_TO_TOKEN0', '200', 3),
    'blk=1003+3 T1\u2192T0 0.1'
  );
  // Zero offset (immediate) — no +0 suffix
  assert.strictEqual(
    executor._buildQuoteLabel(1000, 'TOKEN0_TO_TOKEN1', '100', 0),
    'blk=1000 T0\u2192T1 0.0001'
  );
  executor.stop();
})) passed++; else failed++;

// ========== Threshold Entry & In-Threshold Sampling ==========
console.log('\n--- Threshold Entry & In-Threshold Sampling ---');

if (test('_detectThresholdEntries fires on crossing, not every cycle above', () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'thresh1.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [5],
    dcWindowBlocks: [1000],
    dcFetchQuotes: false,
    chain: 'base',
    poolAddress: '0xtest-thresh1',
    pairConfig: {},
    queueName: 'dc-test-thresh1',
  });

  const makeCombo = (bpsFromMean) => ({
    windowBlocks: 1000, signalBps: 5, bpsFromMean, swapDirection: null,
  });

  // Cycle 1: |bps|=3 < 5 → no crossing
  const r1 = executor._detectThresholdEntries([makeCombo(3)]);
  assert.strictEqual(r1.length, 0);

  // Cycle 2: |bps|=6 >= 5, prev was 3 < 5 → crossing!
  const r2 = executor._detectThresholdEntries([makeCombo(6)]);
  assert.strictEqual(r2.length, 1);
  assert.strictEqual(r2[0].swapDirection, 'TOKEN0_TO_TOKEN1'); // positive bps

  // Cycle 3: |bps|=7 >= 5, prev was 6 >= 5 → no crossing
  const r3 = executor._detectThresholdEntries([makeCombo(7)]);
  assert.strictEqual(r3.length, 0);

  executor.stop();
})) passed++; else failed++;

if (test('_detectThresholdEntries fires again on re-entry after exiting', () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'thresh-reentry.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [5],
    dcWindowBlocks: [1000],
    dcFetchQuotes: false,
    chain: 'base',
    poolAddress: '0xtest-thresh-re',
    pairConfig: {},
    queueName: 'dc-test-thresh-re',
  });

  const makeCombo = (bpsFromMean) => ({
    windowBlocks: 1000, signalBps: 5, bpsFromMean, swapDirection: null,
  });

  // Cross up
  executor._detectThresholdEntries([makeCombo(3)]);
  const r1 = executor._detectThresholdEntries([makeCombo(6)]);
  assert.strictEqual(r1.length, 1);

  // Drop back below
  executor._detectThresholdEntries([makeCombo(2)]);

  // Cross up again — should fire
  const r2 = executor._detectThresholdEntries([makeCombo(7)]);
  assert.strictEqual(r2.length, 1);
  assert.strictEqual(r2[0].swapDirection, 'TOKEN0_TO_TOKEN1');

  executor.stop();
})) passed++; else failed++;

if (test('_detectInThresholdSamples respects period and resets on zone exit', () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'sample-period.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [5],
    dcWindowBlocks: [1000],
    dcFetchQuotes: false,
    dcSamplePeriodBlocks: 10,
    chain: 'base',
    poolAddress: '0xtest-sample-p',
    pairConfig: {},
    queueName: 'dc-test-sample-p',
  });

  const makeCombo = (bpsFromMean) => ({
    windowBlocks: 1000, signalBps: 5, bpsFromMean, swapDirection: null,
  });

  // Block 100: first sample fires (lastSampleBlock is null)
  const r1 = executor._detectInThresholdSamples([makeCombo(6)], 100);
  assert.strictEqual(r1.length, 1);

  // Block 105: only 5 blocks later, period=10 → no sample
  const r2 = executor._detectInThresholdSamples([makeCombo(6)], 105);
  assert.strictEqual(r2.length, 0);

  // Block 110: 10 blocks later → sample fires
  const r3 = executor._detectInThresholdSamples([makeCombo(6)], 110);
  assert.strictEqual(r3.length, 1);

  // Block 115: exit zone (below threshold)
  const r4 = executor._detectInThresholdSamples([makeCombo(2)], 115);
  assert.strictEqual(r4.length, 0);

  // Block 116: re-enter zone → timer reset, fires immediately
  const r5 = executor._detectInThresholdSamples([makeCombo(7)], 116);
  assert.strictEqual(r5.length, 1);

  executor.stop();
})) passed++; else failed++;

if (test('_scheduleQuoteEntries stores quoteType in triggeredBy', () => {
  const strategy = createMockStrategy();
  const outputFile = path.join(tempDir, 'qt-type.ndjson');
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy),
    signalExecutor: createMockSignalExecutor(null),
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    quoteCoordinator: { getQuotes: async () => ({ quotes: [] }) },
    dcBpsValues: [1, 2],
    dcWindowBlocks: [30000],
    dcFetchQuotes: true,
    dcQuoteAmountsToken0: ['100'],
    dcQuoteAmountsToken1: [],
    dcQuoteBlocksDefault: 1,
    chain: 'base',
    poolAddress: '0xtest-qt-type',
    pairConfig: {},
    queueName: 'dc-test-qt-type',
    token0Address: '0xtoken0',
    token1Address: '0xtoken1',
  });

  // Default quoteType is 'trade'
  executor._scheduleQuoteEntries(
    [{ windowBlocks: 30000, signalBps: 1, swapDirection: 'TOKEN0_TO_TOKEN1' }],
    1000, null
  );
  assert.strictEqual(executor._pendingQuoteBlocks[0].triggeredBy[0].quoteType, 'trade');
  assert.strictEqual(executor._pendingQuoteBlocks[0].triggeredBy[0].windowBlocks, 30000);
  assert.strictEqual(executor._pendingQuoteBlocks[0].triggeredBy[0].signalBps, 1);

  // Explicit quoteType='threshold_entry' on a different block (no dedup collision)
  executor._scheduleQuoteEntries(
    [{ windowBlocks: 30000, signalBps: 1, swapDirection: 'TOKEN0_TO_TOKEN1' }],
    2000, null, { quoteType: 'threshold_entry' }
  );
  assert.strictEqual(executor._pendingQuoteBlocks.length, 2);
  assert.strictEqual(executor._pendingQuoteBlocks[1].triggeredBy[0].quoteType, 'threshold_entry');

  // Within-call merge: two combos with same direction+amount+block, different signalBps
  executor._pendingQuoteBlocks = [];
  executor._scheduleQuoteEntries(
    [
      { windowBlocks: 30000, signalBps: 1, swapDirection: 'TOKEN0_TO_TOKEN1' },
      { windowBlocks: 30000, signalBps: 2, swapDirection: 'TOKEN0_TO_TOKEN1' },
    ],
    3000, null, { quoteType: 'threshold_entry' }
  );
  assert.strictEqual(executor._pendingQuoteBlocks.length, 1); // deduped
  assert.strictEqual(executor._pendingQuoteBlocks[0].triggeredBy.length, 2);
  assert.strictEqual(executor._pendingQuoteBlocks[0].triggeredBy[0].quoteType, 'threshold_entry');
  assert.strictEqual(executor._pendingQuoteBlocks[0].triggeredBy[1].quoteType, 'threshold_entry');

  executor.stop();
})) passed++; else failed++;

// ========== Cleanup ==========
fs.rmSync(tempDir, { recursive: true, force: true });

// ========== Summary ==========
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
