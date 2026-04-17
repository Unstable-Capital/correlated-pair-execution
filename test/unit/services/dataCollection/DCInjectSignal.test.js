/**
 * Unit tests for DataCollectionExecutor.injectSignal(), _sweepCombos(),
 * cycle timeline profiling, and NDJSON record types (legend, signal, quote).
 *
 * Run with: node test/unit/services/dataCollection/DCInjectSignal.test.js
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
let passed = 0;
let failed = 0;

async function testAsync(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    failed++;
  }
}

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

function createMockDataStore() {
  const swaps = [
    { sender: '0xabc', recipient: '0xdef', liquidity: '1000000' },
  ];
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

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-inject-test-'));

function createExecutor(overrides = {}) {
  const strategy = createMockStrategy();
  const cleanData = [];
  for (let i = 0; i < 100; i++) {
    cleanData.push({
      blockNumber: 1000 + i,
      lastMidPrice: 1.0 + (i * 0.00001),
      lidoPrice: 1.0,
    });
  }

  const mu = 1.00050;
  const thresholdResult = {
    thresholds: {
      mu,
      sigma: 0.0003,
      thresholdHigh: mu * 1.0001,
      thresholdLow: mu * 0.9999,
      lastMidPrice: 1.00099,
    },
    meanMidPrice: mu,
    currentValue: 1.00099,
    currentValuePercentile: 95,
    computedSignal: Signal.TOKEN0_BUY,
    relativePosition: 165,
  };

  const outputFile = path.join(tempDir, `inject-${Date.now()}-${Math.random().toString(36).slice(2)}.ndjson`);

  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: { getThresholdInfo: () => thresholdResult, getThresholdInfoBatch: (_d, _c, bps) => bps.map(() => thresholdResult) },
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: overrides.dcBpsValues ?? [1, 2],
    dcWindowBlocks: overrides.dcWindowBlocks ?? [500],
    dcFetchQuotes: false,
    chain: 'base',
    poolAddress: '0xtest',
    pairConfig: { thresholdMethod: 'bps', signalBps: 1 },
    queueName: `dc-inject-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    ...overrides,
  });

  return { executor, outputFile, thresholdResult };
}

// ========== Tests ==========

console.log('\n--- injectSignal: basic returns ---');

await testAsync('injectSignal returns result with null targetMidPrice when insufficient clean data', async () => {
  const strategy = createMockStrategy();
  const cleanData = [{ blockNumber: 100, lastMidPrice: 1.0 }]; // Only 1 record
  const outputFile = path.join(tempDir, 'insuf.ndjson');

  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: { getThresholdInfo: () => null, getThresholdInfoBatch: (_d, _c, bps) => bps.map(() => null) },
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [1],
    dcWindowBlocks: [500],
    dcFetchQuotes: false,
    chain: 'base',
    poolAddress: '0xtest',
    pairConfig: { thresholdMethod: 'bps', signalBps: 1 },
    queueName: 'dc-inject-insuf',
  });

  const result = await executor.injectSignal(5);
  assert.ok(result, 'should return result object (not null)');
  assert.strictEqual(result.targetMidPrice, null);
  assert.strictEqual(result.triggeredCombos.length, 0);
  assert.ok(result.cycleResult, 'should have cycleResult');
  executor.stop();
});

await testAsync('injectSignal returns result with null targetMidPrice when thresholds unavailable (no meanMidPrice)', async () => {
  const strategy = createMockStrategy();
  const cleanData = [
    { blockNumber: 100, lastMidPrice: 1.0 },
    { blockNumber: 101, lastMidPrice: 1.001 },
  ];
  const outputFile = path.join(tempDir, 'nothresh.ndjson');

  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: { getThresholdInfo: () => ({ thresholds: { mu: 1.0 } }), getThresholdInfoBatch: (_d, _c, bps) => bps.map(() => ({ thresholds: { mu: 1.0 } })) }, // no meanMidPrice
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [1],
    dcWindowBlocks: [500],
    dcFetchQuotes: false,
    chain: 'base',
    poolAddress: '0xtest',
    pairConfig: { thresholdMethod: 'bps', signalBps: 1 },
    queueName: 'dc-inject-nothresh',
  });

  const result = await executor.injectSignal(5);
  assert.ok(result, 'should return result object (not null)');
  assert.strictEqual(result.targetMidPrice, null);
  assert.strictEqual(result.triggeredCombos.length, 0);
  executor.stop();
});

console.log('\n--- injectSignal: structured results ---');

await testAsync('injectSignal returns structured result with bpsDiff, targetMidPrice, meanMidPrice, cycleResult', async () => {
  const { executor, thresholdResult } = createExecutor();

  const result = await executor.injectSignal(5);
  assert.ok(result, 'should return result');
  assert.strictEqual(result.bpsDiff, 5);
  assert.strictEqual(result.meanMidPrice, thresholdResult.meanMidPrice);

  const expectedTarget = thresholdResult.meanMidPrice * (1 + 5 / 10000);
  assert.ok(Math.abs(result.targetMidPrice - expectedTarget) < 1e-10,
    `Expected targetMidPrice ${expectedTarget}, got ${result.targetMidPrice}`);

  assert.ok(typeof result.totalCombos === 'number');
  assert.ok(Array.isArray(result.triggeredCombos));
  assert.ok(Array.isArray(result.quoteGroups));
  assert.ok(typeof result.cycleMs === 'number');
  assert.ok(result.cycleResult, 'should have cycleResult for timeline');
  assert.ok(result.cycleResult.events.length > 0, 'cycleResult should have events');

  executor.stop();
});

await testAsync('injectSignal with negative BPS computes correct target', async () => {
  const { executor, thresholdResult } = createExecutor();

  const result = await executor.injectSignal(-10);
  assert.ok(result);
  assert.strictEqual(result.bpsDiff, -10);

  const expectedTarget = thresholdResult.meanMidPrice * (1 - 10 / 10000);
  assert.ok(Math.abs(result.targetMidPrice - expectedTarget) < 1e-10);

  executor.stop();
});

await testAsync('injectSignal with 0 BPS returns target at mean', async () => {
  const { executor, thresholdResult } = createExecutor();

  const result = await executor.injectSignal(0);
  assert.ok(result);
  assert.ok(Math.abs(result.targetMidPrice - thresholdResult.meanMidPrice) < 1e-10);

  executor.stop();
});

await testAsync('injectSignal returns allCombos for all combos (triggered and untriggered)', async () => {
  const { executor } = createExecutor();

  const result = await executor.injectSignal(5);
  assert.ok(result, 'should return result');

  // allCombos should include ALL combos (both triggered and untriggered)
  assert.ok(Array.isArray(result.allCombos), 'should have allCombos array');
  assert.strictEqual(result.allCombos.length, result.totalCombos,
    'allCombos should include all combos');

  // triggeredCombos should be a subset of allCombos
  assert.ok(result.triggeredCombos.length <= result.allCombos.length);

  // Each combo should have threshold data
  for (const combo of result.allCombos) {
    assert.ok(combo.mu, 'each combo should have mu');
    assert.ok(combo.signal, 'each combo should have signal');
    assert.ok(combo.action, 'each combo should have action');
    assert.ok(combo.newPosition, 'each combo should have newPosition');
  }

  executor.stop();
});

await testAsync('allCombos includes untriggered combos on second inject', async () => {
  const { executor } = createExecutor();

  // First inject triggers all combos
  const result1 = await executor.injectSignal(5);
  assert.strictEqual(result1.triggeredCombos.length, result1.totalCombos,
    'first inject should trigger all');

  // Second inject same direction: none triggered, but allCombos still has all
  const result2 = await executor.injectSignal(5);
  assert.strictEqual(result2.triggeredCombos.length, 0,
    'second inject should not trigger');
  assert.strictEqual(result2.allCombos.length, result2.totalCombos,
    'allCombos should still include all combos even when none triggered');

  executor.stop();
});

console.log('\n--- _sweepCombos: logger=null ---');

await testAsync('_sweepCombos with logger=null does not write NDJSON', async () => {
  const { executor, outputFile } = createExecutor();

  const result = await executor._sweepCombos({ logger: null });
  await executor.flush();

  // File should only contain the session_stop record from flush (no signal/legend records)
  let fileContent = '';
  try { fileContent = fs.readFileSync(outputFile, 'utf8'); } catch { /* file doesn't exist */ }
  const lines = fileContent.trim().split(os.EOL).filter(l => l.trim());
  for (const line of lines) {
    const rec = JSON.parse(line);
    assert.strictEqual(rec.type, 'session_stop', 'Only session_stop should be written when logger=null');
  }

  // But result should still have triggered combos
  assert.ok(result.totalCombos > 0);

  executor.stop();
});

await testAsync('_sweepCombos with logger writes legend + signal NDJSON records', async () => {
  const { executor, outputFile } = createExecutor();

  const result = await executor._sweepCombos({ logger: executor.ndjsonLogger });
  await executor.flush();

  if (result.triggeredCombos.length > 0) {
    const fileContent = fs.readFileSync(outputFile, 'utf8').trim();
    assert.ok(fileContent.length > 0, 'NDJSON file should have records');
    const lines = fileContent.split(os.EOL);
    // First line should be legend, rest are signal records
    const legend = JSON.parse(lines[0]);
    assert.strictEqual(legend.type, 'legend');
    assert.ok(Array.isArray(legend.combos));

    // Middle lines should be signal records (last line is session_stop from flush)
    for (let i = 1; i < lines.length - 1; i++) {
      const record = JSON.parse(lines[i]);
      assert.strictEqual(record.type, 'signal');
      assert.ok(record.windowBlocks);
      assert.ok(record.signalBps);
    }
    const lastRecord = JSON.parse(lines[lines.length - 1]);
    assert.strictEqual(lastRecord.type, 'session_stop');

    // Total lines: 1 legend + triggeredCombos + 1 session_stop
    assert.strictEqual(lines.length, 1 + result.triggeredCombos.length + 1);
  }

  executor.stop();
});

await testAsync('totalRecordsLogged not incremented when logger=null', async () => {
  const { executor } = createExecutor();

  assert.strictEqual(executor.totalRecordsLogged, 0);
  await executor._sweepCombos({ logger: null });
  assert.strictEqual(executor.totalRecordsLogged, 0, 'totalRecordsLogged should remain 0');

  executor.stop();
});

console.log('\n--- _sweepCombos: triggered combo structure ---');

await testAsync('triggered combos include swapDirection field (signal records, no quotes)', async () => {
  const { executor } = createExecutor();

  const result = await executor._sweepCombos({ logger: null });

  for (const combo of result.triggeredCombos) {
    assert.ok('swapDirection' in combo, 'combo should have swapDirection field');
    assert.ok(combo.signal, 'combo should have signal');
    assert.ok(combo.action, 'combo should have action');
    assert.ok(combo.previousPosition, 'combo should have previousPosition');
    assert.ok(combo.newPosition, 'combo should have newPosition');
    assert.ok(typeof combo.windowBlocks === 'number');
    assert.ok(typeof combo.signalBps === 'number');
    // Signal records should NOT have quotes field (quotes are separate)
    assert.ok(!('quotes' in combo), 'signal record should not have quotes field');
  }

  executor.stop();
});

await testAsync('triggered combos include correct window/bps combo values', async () => {
  const { executor } = createExecutor({ dcBpsValues: [1, 2, 3], dcWindowBlocks: [500] });

  const result = await executor._sweepCombos({ logger: null });

  // All triggered combos should have windowBlocks=500
  for (const combo of result.triggeredCombos) {
    assert.strictEqual(combo.windowBlocks, 500);
    assert.ok([1, 2, 3].includes(combo.signalBps));
  }

  assert.strictEqual(result.totalCombos, 3);

  executor.stop();
});

console.log('\n--- injectSignal: position tracking ---');

await testAsync('repeated inject with same direction does not re-trigger', async () => {
  const { executor } = createExecutor();

  // First inject: should trigger (NEUTRAL -> TOKEN0 or similar)
  const result1 = await executor.injectSignal(5);
  assert.ok(result1);
  const triggered1 = result1.triggeredCombos.length;

  // Second inject with same direction: should NOT re-trigger (already in that position)
  const result2 = await executor.injectSignal(5);
  assert.ok(result2);
  assert.strictEqual(result2.triggeredCombos.length, 0,
    'second inject with same direction should not trigger (position unchanged)');

  executor.stop();
});

await testAsync('inject in opposite direction triggers new position change', async () => {
  // Build a mock where cleanDataManager reflects injected swaps via updateClean
  const strategy = createMockStrategy();
  const cleanData = [];
  for (let i = 0; i < 100; i++) {
    cleanData.push({ blockNumber: 1000 + i, lastMidPrice: 1.0, lidoPrice: 1.0 });
  }

  const mu = 1.0;
  // Track injected swap prices via the dataStore mock
  const injectedPrices = [];
  const dataStore = {
    getSwaps: () => [{ sender: '0xabc', recipient: '0xdef', liquidity: '1000000' }],
    getLido: () => [],
    appendSwap: async (swap) => {
      // Recover midPrice from sqrtPriceX96 and add to cleanData for the mock
      if (swap.sqrtPriceX96) {
        const sqrtPrice = Number(BigInt(swap.sqrtPriceX96));
        const sqrtRatio = sqrtPrice / Math.pow(2, 96);
        const midPrice = Math.pow(sqrtRatio, 2);
        injectedPrices.push(midPrice);
        cleanData.push({ blockNumber: swap.blockNumber, lastMidPrice: midPrice, lidoPrice: 1.0 });
      }
      return swap;
    },
  };

  const makeThresholdResult = (data) => {
    const lastPrice = data[data.length - 1]?.lastMidPrice ?? 1.0;
    const signal = lastPrice > mu ? Signal.TOKEN1_BUY : Signal.TOKEN0_BUY;
    return {
      thresholds: { mu, sigma: 0.001, thresholdHigh: 1.001, thresholdLow: 0.999, lastMidPrice: lastPrice },
      meanMidPrice: mu,
      currentValue: lastPrice,
      currentValuePercentile: lastPrice > mu ? 95 : 5,
      computedSignal: signal,
      relativePosition: lastPrice > mu ? 100 : -100,
    };
  };
  const signalExecutor = {
    getThresholdInfo: (data) => makeThresholdResult(data),
    getThresholdInfoBatch: (data, _config, bpsArray) => bpsArray.map(() => makeThresholdResult(data)),
  };

  const outputFile = path.join(tempDir, 'opposite.ndjson');
  const cleanDataManager = {
    strategy,
    buildClean: () => {},
    updateClean: () => {},
    getCleanData: () => cleanData,
  };

  const executor = new DataCollectionExecutor({
    dataStore,
    cleanDataManager,
    signalExecutor,
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [1],
    dcWindowBlocks: [500],
    dcFetchQuotes: false,
    chain: 'base',
    poolAddress: '0xtest',
    pairConfig: { thresholdMethod: 'bps', signalBps: 1 },
    queueName: `dc-inject-opp-${Date.now()}`,
  });

  // First inject +5: triggers (NEUTRAL -> TOKEN1 since price > mu)
  const result1 = await executor.injectSignal(5);
  assert.ok(result1);
  assert.ok(result1.triggeredCombos.length > 0, 'first inject should trigger');
  const firstCombo = result1.triggeredCombos[0];
  assert.strictEqual(firstCombo.signal, Signal.TOKEN1_BUY);

  // Second inject -5: price < mu -> TOKEN0_BUY, position changes TOKEN1 -> something
  const result2 = await executor.injectSignal(-5);
  assert.ok(result2);
  assert.ok(result2.triggeredCombos.length > 0, 'opposite direction should trigger');

  executor.stop();
});

console.log('\n--- cycle timeline profiling ---');

await testAsync('injectSignal includes cycleResult with timeline milestones', async () => {
  const { executor } = createExecutor();

  const result = await executor.injectSignal(5);
  assert.ok(result.cycleResult, 'should have cycleResult');
  assert.ok(result.cycleResult.events.length > 0, 'should have events');

  const eventNames = result.cycleResult.events.map(e => e.name);
  assert.ok(eventNames.includes('CYCLE_START'), 'should have CYCLE_START');
  assert.ok(eventNames.includes('UPDATE_CLEAN'), 'should have UPDATE_CLEAN');
  assert.ok(eventNames.includes('SWAP_INJECTED'), 'should have SWAP_INJECTED');
  assert.ok(eventNames.includes('SIGNAL_SWEEP_START'), 'should have SIGNAL_SWEEP_START');
  assert.ok(eventNames.includes('CYCLE_END'), 'should have CYCLE_END');

  // Should have TRIGGERED milestones with combo params
  const triggered = result.cycleResult.events.filter(e => e.name?.startsWith('w='));
  assert.ok(triggered.length > 0, 'should have TRIGGERED events with combo params');

  executor.stop();
});

console.log('\n--- NDJSON record types ---');

await testAsync('legend record written once per logger', async () => {
  const { executor, outputFile } = createExecutor({ dcBpsValues: [1, 2], dcWindowBlocks: [500, 1000] });

  await executor._sweepCombos({ logger: executor.ndjsonLogger });
  await executor._sweepCombos({ logger: executor.ndjsonLogger }); // second sweep
  await executor.flush();

  const lines = fs.readFileSync(outputFile, 'utf8').trim().split(os.EOL);
  const legends = lines.filter(l => JSON.parse(l).type === 'legend');
  assert.strictEqual(legends.length, 1, 'legend should be written exactly once');

  const legend = JSON.parse(legends[0]);
  assert.strictEqual(legend.combos.length, 4); // 2 windows × 2 bps
  assert.strictEqual(legend.combos[0].windowBlocks, 500);
  assert.strictEqual(legend.combos[0].signalBps, 1);
  assert.strictEqual(legend.combos[1].windowBlocks, 500);
  assert.strictEqual(legend.combos[1].signalBps, 2);
  assert.strictEqual(legend.combos[2].windowBlocks, 1000);
  assert.strictEqual(legend.combos[2].signalBps, 1);

  executor.stop();
});

await testAsync('signal records have type=signal and no quotes field', async () => {
  const { executor, outputFile } = createExecutor();

  const result = await executor._sweepCombos({ logger: executor.ndjsonLogger });
  await executor.flush();

  if (result.triggeredCombos.length > 0) {
    const lines = fs.readFileSync(outputFile, 'utf8').trim().split(os.EOL);
    const signals = lines.filter(l => JSON.parse(l).type === 'signal');
    assert.strictEqual(signals.length, result.triggeredCombos.length);
    for (const line of signals) {
      const record = JSON.parse(line);
      assert.strictEqual(record.type, 'signal');
      assert.ok(!('quotes' in record), 'signal record should not have quotes');
      assert.ok(record.mu, 'signal record should have mu');
      assert.ok(record.swapDirection !== undefined, 'signal record should have swapDirection');
    }
  }

  executor.stop();
});

console.log('\n--- injectSignal: windowed mean fix ---');

await testAsync('injectSignal uses reference window mean, not full unwindowed mean', async () => {
  // Create clean data spanning 1000 blocks (blocks 0-999).
  // The first 500 blocks have lower prices, the last 500 have higher prices.
  // This means:
  //   full (1000-block) mean ≈ 1.00250
  //   windowed (500-block) mean ≈ 1.00375 (higher, only recent data)
  const strategy = createMockStrategy();
  const cleanData = [];
  for (let i = 0; i < 1000; i++) {
    // Linear ramp: block 0 → 1.0, block 999 → 1.005
    cleanData.push({
      blockNumber: i,
      lastMidPrice: 1.0 + (i * 0.000005),
      lidoPrice: 1.0,
    });
  }

  // The signalExecutor should compute mean from the data it receives.
  // We need to track what data slice it gets for the reference mean computation.
  let refCallDataLength = null;
  let refCallMu = null;
  const makeResult = (data, bps) => {
    const sum = data.reduce((s, d) => s + d.lastMidPrice, 0);
    const mu = sum / data.length;

    if (refCallDataLength === null) {
      refCallDataLength = data.length;
      refCallMu = mu;
    }

    const sigma = 0.001;
    const thresholdHigh = mu * (1 + bps / 10000);
    const thresholdLow = mu * (1 - bps / 10000);
    const lastPrice = data[data.length - 1].lastMidPrice;
    const signal = lastPrice > thresholdHigh ? Signal.TOKEN1_BUY
      : lastPrice < thresholdLow ? Signal.TOKEN0_BUY
      : Signal.NO_ACTION;

    return {
      thresholds: { mu, sigma, thresholdHigh, thresholdLow, lastMidPrice: lastPrice },
      meanMidPrice: mu,
      currentValue: lastPrice,
      currentValuePercentile: 50,
      computedSignal: signal,
      relativePosition: 0,
    };
  };
  const signalExecutor = {
    getThresholdInfo: (data, config) => makeResult(data, config.signalBps),
    getThresholdInfoBatch: (data, _config, bpsArray) =>
      bpsArray.map(bps => makeResult(data, bps)),
  };

  const outputFile = path.join(tempDir, 'windowed-mean.ndjson');
  const cleanDataManager = {
    strategy,
    buildClean: () => {},
    updateClean: () => {},
    getCleanData: () => cleanData,
  };

  const executor = new DataCollectionExecutor({
    dataStore: {
      getSwaps: () => [{ sender: '0xabc', recipient: '0xdef', liquidity: '1000000' }],
      getLido: () => [],
      appendSwap: async (swap) => {
        cleanData.push({ blockNumber: swap.blockNumber, lastMidPrice: 0, lidoPrice: 1.0 });
        return swap;
      },
    },
    cleanDataManager,
    signalExecutor,
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [1],
    dcWindowBlocks: [500, 1000], // Two windows — 500 is the reference
    dcFetchQuotes: false,
    chain: 'base',
    poolAddress: '0xtest',
    pairConfig: { thresholdMethod: 'bps', signalBps: 1 },
    queueName: `dc-inject-windowed-${Date.now()}`,
  });

  // The full data has 1000 records (blocks 0-999), mean ≈ 1.002495
  // The 500-window slice (blocks 500-999) has mean ≈ 1.003745
  // After the fix, the reference mean call should receive ~500 records, not ~1000

  const result = await executor.injectSignal(5);
  assert.ok(result);

  // The reference call should have received ~500 records (the first window),
  // not the full 1000
  assert.ok(refCallDataLength !== null, 'signalExecutor should have been called');
  assert.ok(refCallDataLength <= 501,
    `Reference mean should use windowed data (~500 records), got ${refCallDataLength}`);
  assert.ok(refCallDataLength >= 499,
    `Reference mean should use windowed data (~500 records), got ${refCallDataLength}`);

  // The meanMidPrice should be from the 500-window (higher), not the full data (lower)
  const fullMean = cleanData.reduce((s, d) => s + d.lastMidPrice, 0) / cleanData.length;
  assert.ok(result.meanMidPrice > fullMean,
    `meanMidPrice (${result.meanMidPrice}) should be > full mean (${fullMean})`);

  executor.stop();
});

console.log('\n--- _sweepCombos: multi-window wrapping ---');

await testAsync('multi-window flat results are wrapped correctly for _processComboResult', async () => {
  const mu = 1.00050;
  const sigma = 0.0003;
  const thresholdHigh = mu * 1.0001;
  const thresholdLow = mu * 0.9999;
  const currentValue = 1.00099;

  const flatResult = {
    mu, sigma, thresholdHigh, thresholdLow,
    currentValue, currentValuePercentile: 95,
    lastMidPrice: 1.00099,
  };

  const strategy = createMockStrategy();
  const cleanData = [];
  for (let i = 0; i < 100; i++) {
    cleanData.push({ blockNumber: 1000 + i, lastMidPrice: 1.0 + (i * 0.00001), lidoPrice: 1.0 });
  }

  const outputFile = path.join(tempDir, `multiwin-wrap-${Date.now()}.ndjson`);
  const executor = new DataCollectionExecutor({
    dataStore: createMockDataStore(),
    cleanDataManager: createMockCleanDataManager(strategy, cleanData),
    signalExecutor: {
      meanStrategy: {
        computeThresholdsBatchMultiWindow: (_data, _config, windowBlocks, bpsValues) =>
          windowBlocks.map(() => bpsValues.map(() => ({ ...flatResult }))),
      },
      stateMachine: {
        determineSignal: (high, low, mean, cv) =>
          cv >= high ? Signal.TOKEN1_BUY : cv <= low ? Signal.TOKEN0_BUY : 'NO_ACTION',
      },
      getThresholdInfo: () => null,
      getThresholdInfoBatch: () => null,
    },
    virtualPositionTracker: new VirtualPositionTracker(),
    ndjsonLogger: new NdjsonLogger(outputFile),
    dcBpsValues: [1, 2],
    dcWindowBlocks: [500],
    dcFetchQuotes: false,
    chain: 'base',
    poolAddress: '0xtest',
    pairConfig: { thresholdMethod: 'bps', signalBps: 1 },
    queueName: `dc-multiwin-wrap-${Date.now()}`,
  });

  const result = await executor._sweepCombos({ logger: null });
  assert.strictEqual(result.totalCombos, 2, 'should have 2 combos (1 window × 2 bps)');
  assert.ok(result.allCombos.length > 0, 'should produce combo records');

  for (const combo of result.allCombos) {
    assert.ok(combo.mu, 'combo should have mu from wrapped thresholds');
    assert.ok(combo.sigma, 'combo should have sigma');
    assert.ok(combo.thresholdHigh, 'combo should have thresholdHigh');
    assert.ok(combo.thresholdLow, 'combo should have thresholdLow');
    assert.ok(combo.signal, 'combo should have signal from determineSignal');
    assert.ok(typeof combo.relativePosition === 'number', 'combo should have relativePosition');
    assert.ok(typeof combo.bpsFromMean === 'number', 'combo should have bpsFromMean');
  }

  executor.stop();
});

await testAsync('multi-window null-mu entries are skipped without errors', async () => {
  const strategy = createMockStrategy();
  const cleanData = [];
  for (let i = 0; i < 100; i++) {
    cleanData.push({ blockNumber: 1000 + i, lastMidPrice: 1.0, lidoPrice: 1.0 });
  }

  const outputFile = path.join(tempDir, `multiwin-null-${Date.now()}.ndjson`);
  const errors = [];
  const origError = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };

  try {
    const executor = new DataCollectionExecutor({
      dataStore: createMockDataStore(),
      cleanDataManager: createMockCleanDataManager(strategy, cleanData),
      signalExecutor: {
        meanStrategy: {
          computeThresholdsBatchMultiWindow: (_data, _config, windowBlocks, bpsValues) =>
            windowBlocks.map(() => bpsValues.map(() => ({
              mu: null, sigma: null,
              thresholdHigh: null, thresholdLow: null,
              currentValue: null, currentValuePercentile: null,
              lastMidPrice: null,
            }))),
        },
        stateMachine: { determineSignal: () => 'NO_ACTION' },
        getThresholdInfo: () => null,
        getThresholdInfoBatch: () => null,
      },
      virtualPositionTracker: new VirtualPositionTracker(),
      ndjsonLogger: new NdjsonLogger(outputFile),
      dcBpsValues: [1, 2],
      dcWindowBlocks: [500],
      dcFetchQuotes: false,
      chain: 'base',
      poolAddress: '0xtest',
      pairConfig: { thresholdMethod: 'bps', signalBps: 1 },
      queueName: `dc-multiwin-null-${Date.now()}`,
    });

    const result = await executor._sweepCombos({ logger: null });

    assert.strictEqual(result.allCombos.length, 0, 'null-mu combos should be skipped');
    assert.strictEqual(result.triggeredCombos.length, 0, 'no triggered combos for null-mu');
    const dcErrors = errors.filter(e => e.includes('[DCExecutor]') && e.includes('failed:'));
    assert.strictEqual(dcErrors.length, 0, 'should not produce error messages for null-mu skips');

    executor.stop();
  } finally {
    console.error = origError;
  }
});

// ========== Summary ==========
console.log(`\nDCInjectSignal tests completed: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
