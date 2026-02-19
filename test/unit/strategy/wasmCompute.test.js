/**
 * Tests for WASM compute module — correctness and benchmarks.
 *
 * Verifies that the WASM path through computeThresholds() produces
 * identical results to the JS path, then benchmarks both.
 *
 * Run with: node --test test/unit/strategy/wasmCompute.test.js
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ArithmeticMeanStrategy } from '../../../services/strategies/mean/ArithmeticMeanStrategy.js';
import { initWasm } from '../../../services/strategies/mean/wasmCompute.js';
import { cleanDataFixtures } from '../../fixtures/swapFixtures.js';

/**
 * Create a pair of strategies: one JS-only, one with WASM attached.
 */
function createPair(config = {}) {
  const js = new ArithmeticMeanStrategy(config);
  const wasm = new ArithmeticMeanStrategy(config);
  return { js, wasm };
}

function assertApprox(actual, expected, tolerance, label) {
  const diff = Math.abs(actual - expected);
  assert.ok(diff < tolerance, `${label}: expected ~${expected}, got ${actual} (diff ${diff}, tol ${tolerance})`);
}

/** Generate deterministic clean data of arbitrary size. */
function generateCleanData(n, { basePrice = 1.0005, variation = 0.0001, withLido = false } = {}) {
  const data = [];
  for (let i = 0; i < n; i++) {
    const price = basePrice + Math.sin(i * 0.01) * variation;
    const record = { timestamp: 1700000000 + i * 2, lastMidPrice: price };
    if (withLido) record.lidoPrice = 1.0;
    data.push(record);
  }
  return data;
}

describe('WASM compute — correctness', async () => {
  let wasmModule;

  // Load WASM once for all tests
  try {
    wasmModule = await initWasm();
  } catch (err) {
    console.error('WASM module not built — run `npm run build:wasm` first. Skipping WASM tests.');
    return;
  }

  it('compute_stats_fast matches JS for stable data (BPS mode, skipOutlierRemoval)', () => {
    const { js, wasm } = createPair({ skipOutlierRemoval: true });
    wasm._wasm = wasmModule;

    const params = { highPct: 95, lowPct: 5, thresholdMethod: 'bps', signalBps: 50, requireLido: false };
    const jsResult = js.computeThresholds(cleanDataFixtures.stable, params);
    const wasmResult = wasm.computeThresholds(cleanDataFixtures.stable, params);

    assertApprox(wasmResult.mu, jsResult.mu, 1e-12, 'mu');
    assertApprox(wasmResult.thresholdHigh, jsResult.thresholdHigh, 1e-12, 'thresholdHigh');
    assertApprox(wasmResult.thresholdLow, jsResult.thresholdLow, 1e-12, 'thresholdLow');
    assertApprox(wasmResult.currentValue, jsResult.currentValue, 1e-12, 'currentValue');
    assertApprox(wasmResult.currentValuePercentile, jsResult.currentValuePercentile, 1e-6, 'percentile');
  });

  it('compute_stats_fast matches JS for large dataset (600 records)', () => {
    const { js, wasm } = createPair({ skipOutlierRemoval: true });
    wasm._wasm = wasmModule;
    const cleanData = generateCleanData(600);

    const params = { highPct: 95, lowPct: 5, thresholdMethod: 'bps', signalBps: 30, requireLido: false };
    const jsResult = js.computeThresholds(cleanData, params);
    const wasmResult = wasm.computeThresholds(cleanData, params);

    assertApprox(wasmResult.mu, jsResult.mu, 1e-10, 'mu');
    assertApprox(wasmResult.thresholdHigh, jsResult.thresholdHigh, 1e-10, 'thresholdHigh');
    assertApprox(wasmResult.thresholdLow, jsResult.thresholdLow, 1e-10, 'thresholdLow');
  });

  it('compute_stats_fast matches JS in Lido mode', () => {
    const { js, wasm } = createPair({ skipOutlierRemoval: true });
    wasm._wasm = wasmModule;

    const params = { highPct: 95, lowPct: 5, thresholdMethod: 'bps', signalBps: 50, requireLido: true };
    const jsResult = js.computeThresholds(cleanDataFixtures.withLido, params);
    const wasmResult = wasm.computeThresholds(cleanDataFixtures.withLido, params);

    assertApprox(wasmResult.mu, jsResult.mu, 1e-12, 'mu');
    assertApprox(wasmResult.thresholdHigh, jsResult.thresholdHigh, 1e-12, 'thresholdHigh');
    assertApprox(wasmResult.thresholdLow, jsResult.thresholdLow, 1e-12, 'thresholdLow');
  });

  it('compute_stats_mad matches JS for data with outliers (BPS mode, MAD removal)', () => {
    const { js, wasm } = createPair({ skipOutlierRemoval: false });
    wasm._wasm = wasmModule;

    const params = { highPct: 95, lowPct: 5, thresholdMethod: 'bps', signalBps: 50, requireLido: false };
    const jsResult = js.computeThresholds(cleanDataFixtures.withOutlier, params);
    const wasmResult = wasm.computeThresholds(cleanDataFixtures.withOutlier, params);

    assertApprox(wasmResult.mu, jsResult.mu, 1e-8, 'mu');
    assertApprox(wasmResult.thresholdHigh, jsResult.thresholdHigh, 1e-8, 'thresholdHigh');
    assertApprox(wasmResult.thresholdLow, jsResult.thresholdLow, 1e-8, 'thresholdLow');
  });

  it('handles insufficient data (< 2 records)', () => {
    const { wasm } = createPair({ skipOutlierRemoval: true });
    wasm._wasm = wasmModule;

    const params = { highPct: 95, lowPct: 5, thresholdMethod: 'bps', signalBps: 50, requireLido: false };
    const result = wasm.computeThresholds([{ lastMidPrice: 1.0 }], params);

    assert.strictEqual(result.mu, null);
    assert.strictEqual(result.thresholdHigh, null);
  });

  it('falls back to JS for percentile mode even when WASM available', () => {
    const { js, wasm } = createPair({ skipOutlierRemoval: true });
    wasm._wasm = wasmModule;

    const params = { highPct: 95, lowPct: 5, thresholdMethod: 'percentile', requireLido: false };
    const jsResult = js.computeThresholds(cleanDataFixtures.stable, params);
    const wasmResult = wasm.computeThresholds(cleanDataFixtures.stable, params);

    // percentile mode uses jStat — both paths should go through JS compute()
    assertApprox(wasmResult.mu, jsResult.mu, 1e-10, 'mu');
    assertApprox(wasmResult.thresholdHigh, jsResult.thresholdHigh, 1e-10, 'thresholdHigh');
    assertApprox(wasmResult.thresholdLow, jsResult.thresholdLow, 1e-10, 'thresholdLow');
  });

  it('_extractValuesFast reuses buffer across calls', () => {
    const strategy = new ArithmeticMeanStrategy({ skipOutlierRemoval: true });
    strategy._wasm = wasmModule;
    const cleanData = generateCleanData(100);

    const r1 = strategy._extractValuesFast(cleanData, false);
    const buf1 = strategy._valuesBuffer;
    const r2 = strategy._extractValuesFast(cleanData, false);
    const buf2 = strategy._valuesBuffer;

    assert.strictEqual(buf1, buf2, 'should reuse same buffer');
    assert.strictEqual(r1.count, 100);
    assert.strictEqual(r2.count, 100);
  });
});

describe('WASM compute — benchmarks', async () => {
  let wasmModule;

  try {
    wasmModule = await initWasm();
  } catch {
    console.log('WASM not available, skipping benchmarks');
    return;
  }

  const sizes = [1000, 10000, 100000, 600000];

  for (const n of sizes) {
    it(`BPS fast path — ${n.toLocaleString()} records`, () => {
      const cleanData = generateCleanData(n);
      const params = { highPct: 95, lowPct: 5, thresholdMethod: 'bps', signalBps: 50, requireLido: false };
      const warmupRuns = 3;
      const benchRuns = 10;

      // --- JS path ---
      const jsStrategy = new ArithmeticMeanStrategy({ skipOutlierRemoval: true });
      for (let i = 0; i < warmupRuns; i++) jsStrategy.computeThresholds(cleanData, params);
      const jsStart = performance.now();
      let jsResult;
      for (let i = 0; i < benchRuns; i++) jsResult = jsStrategy.computeThresholds(cleanData, params);
      const jsMs = (performance.now() - jsStart) / benchRuns;

      // --- WASM path ---
      const wasmStrategy = new ArithmeticMeanStrategy({ skipOutlierRemoval: true });
      wasmStrategy._wasm = wasmModule;
      for (let i = 0; i < warmupRuns; i++) wasmStrategy.computeThresholds(cleanData, params);
      const wasmStart = performance.now();
      let wasmResult;
      for (let i = 0; i < benchRuns; i++) wasmResult = wasmStrategy.computeThresholds(cleanData, params);
      const wasmMs = (performance.now() - wasmStart) / benchRuns;

      const speedup = jsMs / wasmMs;
      console.log(
        `  [${n.toLocaleString()} records] JS: ${jsMs.toFixed(2)}ms | WASM: ${wasmMs.toFixed(2)}ms | speedup: ${speedup.toFixed(1)}x`
      );

      // Verify results still match
      assertApprox(wasmResult.mu, jsResult.mu, 1e-10, 'mu');
    });
  }

  it('MAD outlier removal — 10,000 records', () => {
    const cleanData = generateCleanData(10000);
    const params = { highPct: 95, lowPct: 5, thresholdMethod: 'bps', signalBps: 50, requireLido: false };
    const warmupRuns = 3;
    const benchRuns = 10;

    const jsStrategy = new ArithmeticMeanStrategy({ skipOutlierRemoval: false });
    for (let i = 0; i < warmupRuns; i++) jsStrategy.computeThresholds(cleanData, params);
    const jsStart = performance.now();
    let jsResult;
    for (let i = 0; i < benchRuns; i++) jsResult = jsStrategy.computeThresholds(cleanData, params);
    const jsMs = (performance.now() - jsStart) / benchRuns;

    const wasmStrategy = new ArithmeticMeanStrategy({ skipOutlierRemoval: false });
    wasmStrategy._wasm = wasmModule;
    for (let i = 0; i < warmupRuns; i++) wasmStrategy.computeThresholds(cleanData, params);
    const wasmStart = performance.now();
    let wasmResult;
    for (let i = 0; i < benchRuns; i++) wasmResult = wasmStrategy.computeThresholds(cleanData, params);
    const wasmMs = (performance.now() - wasmStart) / benchRuns;

    const speedup = jsMs / wasmMs;
    console.log(
      `  [10,000 MAD] JS: ${jsMs.toFixed(2)}ms | WASM: ${wasmMs.toFixed(2)}ms | speedup: ${speedup.toFixed(1)}x`
    );

    assertApprox(wasmResult.mu, jsResult.mu, 1e-8, 'mu');
  });
});
