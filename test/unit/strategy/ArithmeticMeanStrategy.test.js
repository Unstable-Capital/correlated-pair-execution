/**
 * Unit tests for ArithmeticMeanStrategy.
 *
 * Run with: node services/strategies/test/unit/ArithmeticMeanStrategy.test.js
 */

import assert from 'assert';
import { ArithmeticMeanStrategy } from '../../../services/strategies/mean/ArithmeticMeanStrategy.js';
import { cleanDataFixtures } from '../../fixtures/swapFixtures.js';

function test(name, fn) {
  try {
    fn();
    console.log(`✓ ${name}`);
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    process.exitCode = 1;
  }
}

function assertApprox(actual, expected, tolerance = 0.0001, message = '') {
  const diff = Math.abs(actual - expected);
  assert.ok(diff < tolerance, `${message}: Expected ~${expected}, got ${actual} (diff: ${diff})`);
}

console.log('ArithmeticMeanStrategy Tests\n');

// Constructor tests
test('creates strategy with default config', () => {
  const strategy = new ArithmeticMeanStrategy();
  assert.strictEqual(strategy.madScale, 1.4826);
  assert.strictEqual(strategy.initialZ, 3.5);
  assert.strictEqual(strategy.zIncrement, 0.5);
  assert.strictEqual(strategy.maxZ, 10);
  assert.strictEqual(strategy.maxRemovalRatio, 0.01);
});

test('creates strategy with custom config', () => {
  const strategy = new ArithmeticMeanStrategy({
    madScale: 1.5,
    initialZ: 3.0,
    zIncrement: 0.25,
    maxZ: 8,
    maxRemovalRatio: 0.02,
  });
  assert.strictEqual(strategy.madScale, 1.5);
  assert.strictEqual(strategy.initialZ, 3.0);
  assert.strictEqual(strategy.zIncrement, 0.25);
  assert.strictEqual(strategy.maxZ, 8);
  assert.strictEqual(strategy.maxRemovalRatio, 0.02);
});

// extractValues tests
test('extractValues extracts lastMidPrice in non-Lido mode', () => {
  const strategy = new ArithmeticMeanStrategy();
  const cleanData = cleanDataFixtures.stable;

  const values = strategy.extractValues(cleanData, false);

  assert.strictEqual(values.length, 10);
  assert.strictEqual(values[0], 1.0);
  assert.strictEqual(values[1], 1.001);
});

test('extractValues calculates ratio in Lido mode', () => {
  const strategy = new ArithmeticMeanStrategy();
  const cleanData = cleanDataFixtures.withLido;

  const values = strategy.extractValues(cleanData, true);

  assert.strictEqual(values.length, 10);
  // Ratio = lastMidPrice / lidoPrice = 1.100 / 1.1 = 1.0
  assertApprox(values[0], 1.0, 0.001);
});

test('extractValues calculates inverted ratio in Lido mode (wstETH is token0)', () => {
  const strategy = new ArithmeticMeanStrategy();
  // Inverted: midPrice = WETH/wstETH ≈ 0.909, lidoPrice = 1.1
  // Normalized ratio = midPrice * lidoPrice = 0.909 * 1.1 ≈ 1.0
  const cleanData = cleanDataFixtures.withLido.map(r => ({
    ...r,
    lastMidPrice: 1 / r.lastMidPrice, // Invert: wstETH/WETH → WETH/wstETH
  }));

  const values = strategy.extractValues(cleanData, true, true); // lidoInvert=true

  assert.strictEqual(values.length, 10);
  // Inverted ratio: (1/1.100) * 1.1 ≈ 1.0
  assertApprox(values[0], 1.0, 0.001);
});

test('_extractValuesFast matches extractValues in lidoInvert mode', () => {
  const strategy = new ArithmeticMeanStrategy();
  const cleanData = cleanDataFixtures.withLido.map(r => ({
    ...r,
    lastMidPrice: 1 / r.lastMidPrice,
  }));

  const slow = strategy.extractValues(cleanData, true, true);
  const { values: buf, count } = strategy._extractValuesFast(cleanData, true, true);
  const fast = Array.from(buf.subarray(0, count));

  assert.strictEqual(slow.length, fast.length);
  for (let i = 0; i < slow.length; i++) {
    assertApprox(slow[i], fast[i], 1e-10, `value[${i}]`);
  }
});

test('extractValues filters out zero and negative values', () => {
  const strategy = new ArithmeticMeanStrategy();
  const cleanData = [
    { lastMidPrice: 1.0 },
    { lastMidPrice: 0 },
    { lastMidPrice: -1.0 },
    { lastMidPrice: 1.5 },
  ];

  const values = strategy.extractValues(cleanData, false);

  assert.strictEqual(values.length, 2);
  assert.strictEqual(values[0], 1.0);
  assert.strictEqual(values[1], 1.5);
});

// compute tests
test('compute calculates mean and thresholds for stable data', () => {
  const strategy = new ArithmeticMeanStrategy();
  const values = cleanDataFixtures.stable.map(r => r.lastMidPrice);

  const result = strategy.compute(values, { highPct: 95, lowPct: 5 });

  // Mean should be close to 1.0
  assertApprox(result.mu, 1.0, 0.01, 'mu');
  assert.ok(result.sigma > 0, 'sigma should be positive');
  assert.ok(result.thresholdHigh > result.mu, 'thresholdHigh should be above mu');
  assert.ok(result.thresholdLow < result.mu, 'thresholdLow should be below mu');
  assert.strictEqual(result.outlierCount, 0, 'No outliers expected');
});

test('compute removes outliers', () => {
  const strategy = new ArithmeticMeanStrategy();
  const values = cleanDataFixtures.withOutlier.map(r => r.lastMidPrice);

  const result = strategy.compute(values, { highPct: 95, lowPct: 5 });

  // The 2.0 value should be detected as outlier
  assert.ok(result.outlierCount >= 1, 'Should remove at least one outlier');
  // Mean should still be close to 1.0 (not skewed by outlier)
  assertApprox(result.mu, 1.0, 0.01, 'mu after outlier removal');
});

test('compute uses BPS thresholds when thresholdMethod is bps', () => {
  const strategy = new ArithmeticMeanStrategy();
  const values = cleanDataFixtures.stable.map(r => r.lastMidPrice);

  const result = strategy.compute(values, {
    highPct: 95,
    lowPct: 5,
    thresholdMethod: 'bps',
    signalBps: 50, // 0.5%
  });

  // With BPS = 50 (0.5%), thresholds should be mu ± 0.5%
  const expectedHigh = result.mu * 1.005;
  const expectedLow = result.mu * 0.995;
  assertApprox(result.thresholdHigh, expectedHigh, 0.0001, 'thresholdHigh with BPS');
  assertApprox(result.thresholdLow, expectedLow, 0.0001, 'thresholdLow with BPS');
});

test('compute throws when thresholdMethod=bps missing signalBps', () => {
  const strategy = new ArithmeticMeanStrategy();
  const values = cleanDataFixtures.stable.map(r => r.lastMidPrice);

  assert.throws(
    () => strategy.compute(values, { highPct: 95, lowPct: 5, thresholdMethod: 'bps' }),
    /signalBps/
  );
});

test('compute handles perfectly stable data (MAD=0)', () => {
  const strategy = new ArithmeticMeanStrategy();
  const values = [1.0, 1.0, 1.0, 1.0, 1.0];

  const result = strategy.compute(values, { highPct: 95, lowPct: 5 });

  assert.strictEqual(result.mu, 1.0);
  assert.strictEqual(result.sigma, 0);
  assert.strictEqual(result.outlierCount, 0);
});

// getFilteredValues tests
test('getFilteredValues returns filtered and outliers', () => {
  const strategy = new ArithmeticMeanStrategy();
  const values = cleanDataFixtures.withOutlier.map(r => r.lastMidPrice);

  const { filtered, outliers } = strategy.getFilteredValues(values);

  assert.ok(filtered.length > 0, 'Should have filtered values');
  assert.ok(outliers.length >= 1, 'Should detect outliers');
  assert.ok(!filtered.includes(2.0), 'Filtered should not include outlier');
});

test('getFilteredValues includes z-scores for outliers', () => {
  const strategy = new ArithmeticMeanStrategy();
  const values = cleanDataFixtures.withOutlier.map(r => r.lastMidPrice);

  const { outliers } = strategy.getFilteredValues(values);

  if (outliers.length > 0) {
    assert.ok('z' in outliers[0], 'Outlier should have z-score');
    assert.ok('value' in outliers[0], 'Outlier should have value');
    assert.ok(Math.abs(outliers[0].z) > 3.5, 'Outlier z-score should be high');
  }
});

// computeThresholds integration tests
test('computeThresholds returns null for insufficient data', () => {
  const strategy = new ArithmeticMeanStrategy();
  const cleanData = [{ lastMidPrice: 1.0 }]; // Only 1 record

  const result = strategy.computeThresholds(cleanData, { highPct: 95, lowPct: 5, requireLido: false });

  assert.strictEqual(result.mu, null);
  assert.strictEqual(result.thresholdHigh, null);
  assert.strictEqual(result.thresholdLow, null);
});

test('computeThresholds returns complete result for valid data', () => {
  const strategy = new ArithmeticMeanStrategy();
  const cleanData = cleanDataFixtures.stable;

  const result = strategy.computeThresholds(cleanData, { highPct: 95, lowPct: 5, requireLido: false });

  assert.ok(result.mu !== null, 'mu should not be null');
  assert.ok(result.thresholdHigh !== null, 'thresholdHigh should not be null');
  assert.ok(result.thresholdLow !== null, 'thresholdLow should not be null');
  assert.ok(typeof result.currentValue === 'number', 'currentValue should be number');
  assert.ok(typeof result.currentValuePercentile === 'number', 'currentValuePercentile should be number');
  assert.ok(result.currentValuePercentile >= 0 && result.currentValuePercentile <= 100, 'percentile in valid range');
});

test('computeThresholds works with Lido mode', () => {
  const strategy = new ArithmeticMeanStrategy();
  const cleanData = cleanDataFixtures.withLido;

  const result = strategy.computeThresholds(cleanData, { highPct: 95, lowPct: 5, requireLido: true });

  assert.ok(result.mu !== null);
  // In Lido mode, values should be ratios close to 1.0
  assertApprox(result.mu, 1.0, 0.01, 'mu in Lido mode');
});

test('computeThresholds handles large dataset', () => {
  const strategy = new ArithmeticMeanStrategy();
  const cleanData = cleanDataFixtures.large;

  const result = strategy.computeThresholds(cleanData, { highPct: 95, lowPct: 5, requireLido: false });

  assert.ok(result.mu !== null);
  assert.ok(result.thresholdHigh > result.thresholdLow);
  console.log(`  Large dataset: n=${cleanData.length}, mu=${result.mu.toFixed(6)}, sigma inferred from thresholds`);
});

test('computeThresholds works with Lido inverted mode (lidoInvert=true)', () => {
  const strategy = new ArithmeticMeanStrategy();
  // Invert midPrice (as if wstETH is token0 → WETH/wstETH)
  const cleanData = cleanDataFixtures.withLido.map(r => ({
    ...r,
    lastMidPrice: 1 / r.lastMidPrice,
  }));

  const result = strategy.computeThresholds(cleanData, {
    highPct: 95,
    lowPct: 5,
    requireLido: true,
    lidoInvert: true,
  });

  assert.ok(result.mu !== null, 'mu should not be null');
  // Inverted ratio = midPrice * lidoPrice ≈ (1/1.1) * 1.1 ≈ 1.0
  assertApprox(result.mu, 1.0, 0.01, 'mu in Lido inverted mode');
  assert.ok(result.thresholdHigh > result.thresholdLow, 'thresholds should be ordered');
  assert.ok(typeof result.currentValue === 'number', 'currentValue should be a number');
});

console.log('\nAll tests completed');
