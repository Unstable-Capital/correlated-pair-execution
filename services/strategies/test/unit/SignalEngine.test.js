/**
 * Unit tests for SignalEngine.
 *
 * Run with: node services/strategies/test/unit/SignalEngine.test.js
 */

import assert from 'assert';
import { SignalEngine, Signal } from '../../../signalEngine.js';
import { ArithmeticMeanStrategy } from '../../mean/ArithmeticMeanStrategy.js';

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

// Mock mean strategy for testing
class MockMeanStrategy {
  constructor(mockResult = {}) {
    this.mockResult = mockResult;
    this.computeThresholdsCalled = false;
    this.lastParams = null;
  }

  computeThresholds(cleanData, params) {
    this.computeThresholdsCalled = true;
    this.lastParams = params;
    // Use 'in' to check if key exists (allows explicit null values)
    return {
      mu: 'mu' in this.mockResult ? this.mockResult.mu : 1.0,
      thresholdHigh: 'thresholdHigh' in this.mockResult ? this.mockResult.thresholdHigh : 1.05,
      thresholdLow: 'thresholdLow' in this.mockResult ? this.mockResult.thresholdLow : 0.95,
      currentValue: 'currentValue' in this.mockResult ? this.mockResult.currentValue : 1.0,
      currentValuePercentile: 'currentValuePercentile' in this.mockResult ? this.mockResult.currentValuePercentile : 50,
      lastMidPrice: 'lastMidPrice' in this.mockResult ? this.mockResult.lastMidPrice : 1.0,
      sigma: 'sigma' in this.mockResult ? this.mockResult.sigma : 0.01,
    };
  }

  extractValues(cleanData, requireLido) {
    return cleanData.map(r => r.lastMidPrice);
  }

  getFilteredValues(values) {
    return { filtered: values, outliers: [] };
  }
}

console.log('SignalEngine Tests\n');

let passed = 0;
let failed = 0;

// ========== Constructor Tests ==========
console.log('--- Constructor Tests ---');

if (test('throws if meanStrategy missing', () => {
  assert.throws(
    () => new SignalEngine({ highPct: 95, lowPct: 5 }),
    /meanStrategy is required/
  );
})) passed++; else failed++;

if (test('throws if highPct missing', () => {
  try {
    new SignalEngine({ meanStrategy: new MockMeanStrategy(), lowPct: 5 });
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('highPct'), `Expected error about highPct, got: ${err.message}`);
  }
})) passed++; else failed++;

if (test('throws if lowPct missing', () => {
  try {
    new SignalEngine({ meanStrategy: new MockMeanStrategy(), highPct: 95 });
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('lowPct'), `Expected error about lowPct, got: ${err.message}`);
  }
})) passed++; else failed++;

if (test('creates with valid config', () => {
  const engine = new SignalEngine({
    meanStrategy: new MockMeanStrategy(),
    highPct: 95,
    lowPct: 5,
  });
  assert.ok(engine);
  assert.strictEqual(engine.highPct, 95);
  assert.strictEqual(engine.lowPct, 5);
  assert.strictEqual(engine.requireLido, false);
})) passed++; else failed++;

if (test('creates with all optional config', () => {
  const engine = new SignalEngine({
    meanStrategy: new MockMeanStrategy(),
    highPct: 95,
    lowPct: 5,
    requireLido: true,
    slippageMethod: 'targetBps',
    signalBps: 50,
    ratioFilePath: '/tmp/ratios.txt',
  });
  assert.strictEqual(engine.requireLido, true);
  assert.strictEqual(engine.slippageMethod, 'targetBps');
  assert.strictEqual(engine.signalBps, 50);
  assert.strictEqual(engine.ratioFilePath, '/tmp/ratios.txt');
})) passed++; else failed++;

// ========== computeThresholds Tests ==========
console.log('\n--- computeThresholds Tests ---');

if (test('computeThresholds delegates to meanStrategy', () => {
  const mockStrategy = new MockMeanStrategy({ mu: 1.5 });
  const engine = new SignalEngine({
    meanStrategy: mockStrategy,
    highPct: 95,
    lowPct: 5,
  });

  const cleanData = [{ lastMidPrice: 1.0 }];
  const result = engine.computeThresholds(cleanData);

  assert.ok(mockStrategy.computeThresholdsCalled, 'Should have called computeThresholds');
  assert.strictEqual(mockStrategy.lastParams.highPct, 95);
  assert.strictEqual(mockStrategy.lastParams.lowPct, 5);
  assert.strictEqual(result.mu, 1.5);
})) passed++; else failed++;

if (test('computeThresholds passes slippageMethod and signalBps', () => {
  const mockStrategy = new MockMeanStrategy();
  const engine = new SignalEngine({
    meanStrategy: mockStrategy,
    highPct: 95,
    lowPct: 5,
    slippageMethod: 'targetBps',
    signalBps: 50,
  });

  engine.computeThresholds([{ lastMidPrice: 1.0 }]);

  assert.strictEqual(mockStrategy.lastParams.slippageMethod, 'targetBps');
  assert.strictEqual(mockStrategy.lastParams.signalBps, 50);
})) passed++; else failed++;

// ========== determineSignal Tests ==========
console.log('\n--- determineSignal Tests ---');

if (test('determineSignal returns TOKEN0_BUY when <= thresholdLow', () => {
  const engine = new SignalEngine({
    meanStrategy: new MockMeanStrategy(),
    highPct: 95,
    lowPct: 5,
  });

  const signal = engine.determineSignal(1.05, 0.95, 1.0, 0.94);
  assert.strictEqual(signal, Signal.TOKEN0_BUY);
})) passed++; else failed++;

if (test('determineSignal returns TOKEN0_BUY when exactly at thresholdLow', () => {
  const engine = new SignalEngine({
    meanStrategy: new MockMeanStrategy(),
    highPct: 95,
    lowPct: 5,
  });

  const signal = engine.determineSignal(1.05, 0.95, 1.0, 0.95);
  assert.strictEqual(signal, Signal.TOKEN0_BUY);
})) passed++; else failed++;

if (test('determineSignal returns TOKEN1_MEAN_REVERT when between thresholdLow and mu', () => {
  const engine = new SignalEngine({
    meanStrategy: new MockMeanStrategy(),
    highPct: 95,
    lowPct: 5,
  });

  const signal = engine.determineSignal(1.05, 0.95, 1.0, 0.97);
  assert.strictEqual(signal, Signal.TOKEN1_MEAN_REVERT);
})) passed++; else failed++;

if (test('determineSignal returns TOKEN0_MEAN_REVERT when between mu and thresholdHigh', () => {
  const engine = new SignalEngine({
    meanStrategy: new MockMeanStrategy(),
    highPct: 95,
    lowPct: 5,
  });

  const signal = engine.determineSignal(1.05, 0.95, 1.0, 1.02);
  assert.strictEqual(signal, Signal.TOKEN0_MEAN_REVERT);
})) passed++; else failed++;

if (test('determineSignal returns TOKEN0_MEAN_REVERT when exactly at mu', () => {
  const engine = new SignalEngine({
    meanStrategy: new MockMeanStrategy(),
    highPct: 95,
    lowPct: 5,
  });

  const signal = engine.determineSignal(1.05, 0.95, 1.0, 1.0);
  assert.strictEqual(signal, Signal.TOKEN0_MEAN_REVERT);
})) passed++; else failed++;

if (test('determineSignal returns TOKEN1_BUY when >= thresholdHigh', () => {
  const engine = new SignalEngine({
    meanStrategy: new MockMeanStrategy(),
    highPct: 95,
    lowPct: 5,
  });

  const signal = engine.determineSignal(1.05, 0.95, 1.0, 1.06);
  assert.strictEqual(signal, Signal.TOKEN1_BUY);
})) passed++; else failed++;

if (test('determineSignal returns TOKEN1_BUY when exactly at thresholdHigh', () => {
  const engine = new SignalEngine({
    meanStrategy: new MockMeanStrategy(),
    highPct: 95,
    lowPct: 5,
  });

  const signal = engine.determineSignal(1.05, 0.95, 1.0, 1.05);
  assert.strictEqual(signal, Signal.TOKEN1_BUY);
})) passed++; else failed++;

if (test('determineSignal throws if thresholdHigh <= thresholdLow', () => {
  const engine = new SignalEngine({
    meanStrategy: new MockMeanStrategy(),
    highPct: 95,
    lowPct: 5,
  });

  assert.throws(
    () => engine.determineSignal(0.95, 1.05, 1.0, 1.0),
    /thresholdHigh must be greater than thresholdLow/
  );
})) passed++; else failed++;

if (test('determineSignal throws if mu outside thresholds', () => {
  const engine = new SignalEngine({
    meanStrategy: new MockMeanStrategy(),
    highPct: 95,
    lowPct: 5,
  });

  assert.throws(
    () => engine.determineSignal(1.05, 0.95, 1.1, 1.0),
    /mu must be between thresholdLow and thresholdHigh/
  );
})) passed++; else failed++;

if (test('determineSignal throws if parameters not numbers', () => {
  const engine = new SignalEngine({
    meanStrategy: new MockMeanStrategy(),
    highPct: 95,
    lowPct: 5,
  });

  assert.throws(
    () => engine.determineSignal('1.05', 0.95, 1.0, 1.0),
    /All parameters must be numbers/
  );
})) passed++; else failed++;

// ========== computeSignal Tests ==========
console.log('\n--- computeSignal Tests ---');

if (test('computeSignal returns thresholds and signal', () => {
  const mockStrategy = new MockMeanStrategy({
    mu: 1.0,
    thresholdHigh: 1.05,
    thresholdLow: 0.95,
    currentValue: 1.02,
    currentValuePercentile: 60,
    sigma: 0.01,
  });
  const engine = new SignalEngine({
    meanStrategy: mockStrategy,
    highPct: 95,
    lowPct: 5,
  });

  const result = engine.computeSignal([{ lastMidPrice: 1.0 }]);

  assert.ok(result.thresholds);
  assert.strictEqual(result.thresholds.mu, 1.0);
  assert.strictEqual(result.signal, Signal.TOKEN0_MEAN_REVERT);
})) passed++; else failed++;

if (test('computeSignal returns null signal for insufficient data', () => {
  const mockStrategy = new MockMeanStrategy({
    mu: null,
    thresholdHigh: null,
    thresholdLow: null,
    currentValue: null,
  });
  const engine = new SignalEngine({
    meanStrategy: mockStrategy,
    highPct: 95,
    lowPct: 5,
  });

  const result = engine.computeSignal([]);

  assert.strictEqual(result.signal, null);
  assert.strictEqual(result.thresholds.mu, null);
})) passed++; else failed++;

// ========== getMeanPriceForExecution Tests ==========
console.log('\n--- getMeanPriceForExecution Tests ---');

if (test('getMeanPriceForExecution returns mu when not targetBps', () => {
  const engine = new SignalEngine({
    meanStrategy: new MockMeanStrategy(),
    highPct: 95,
    lowPct: 5,
  });

  const thresholds = { mu: 1.5 };
  const cleanData = [{ lastMidPrice: 1.0, lidoPrice: 0.9 }];

  const meanPrice = engine.getMeanPriceForExecution(thresholds, cleanData);
  assert.strictEqual(meanPrice, 1.5);
})) passed++; else failed++;

if (test('getMeanPriceForExecution returns mu for targetBps non-Lido mode', () => {
  const engine = new SignalEngine({
    meanStrategy: new MockMeanStrategy(),
    highPct: 95,
    lowPct: 5,
    slippageMethod: 'targetBps',
    signalBps: 50,
    requireLido: false,
  });

  const thresholds = { mu: 1.5 };
  const cleanData = [{ lastMidPrice: 1.0 }];

  const meanPrice = engine.getMeanPriceForExecution(thresholds, cleanData);
  assert.strictEqual(meanPrice, 1.5);
})) passed++; else failed++;

if (test('getMeanPriceForExecution converts ratio to price for targetBps Lido mode', () => {
  const engine = new SignalEngine({
    meanStrategy: new MockMeanStrategy(),
    highPct: 95,
    lowPct: 5,
    slippageMethod: 'targetBps',
    signalBps: 50,
    requireLido: true,
  });

  // mu is mean ratio (lastMidPrice / lidoPrice)
  const thresholds = { mu: 1.1 }; // mean ratio
  const cleanData = [{ lastMidPrice: 0.99, lidoPrice: 0.9 }]; // current lido price is 0.9

  const meanPrice = engine.getMeanPriceForExecution(thresholds, cleanData);
  // Expected: mu * currentLidoPrice = 1.1 * 0.9 = 0.99
  assert.ok(Math.abs(meanPrice - 0.99) < 0.001, `Expected ~0.99, got ${meanPrice}`);
})) passed++; else failed++;

if (test('getMeanPriceForExecution throws if Lido price missing in Lido mode', () => {
  const engine = new SignalEngine({
    meanStrategy: new MockMeanStrategy(),
    highPct: 95,
    lowPct: 5,
    slippageMethod: 'targetBps',
    signalBps: 50,
    requireLido: true,
  });

  const thresholds = { mu: 1.1 };
  const cleanData = [{ lastMidPrice: 0.99, lidoPrice: 0 }]; // lidoPrice is 0

  assert.throws(
    () => engine.getMeanPriceForExecution(thresholds, cleanData),
    /Lido price not available/
  );
})) passed++; else failed++;

// ========== Integration with Real ArithmeticMeanStrategy ==========
console.log('\n--- Integration with ArithmeticMeanStrategy ---');

if (test('works with real ArithmeticMeanStrategy', () => {
  const engine = new SignalEngine({
    meanStrategy: new ArithmeticMeanStrategy(),
    highPct: 95,
    lowPct: 5,
  });

  // Create clean data with stable prices
  const cleanData = [];
  for (let i = 0; i < 20; i++) {
    cleanData.push({ lastMidPrice: 1.0 + (Math.random() - 0.5) * 0.01 });
  }

  const result = engine.computeSignal(cleanData);

  assert.ok(result.thresholds.mu !== null, 'Should have mu');
  assert.ok(result.signal !== null, 'Should have signal');
  assert.ok(Object.values(Signal).includes(result.signal), 'Signal should be valid enum');
})) passed++; else failed++;

// ========== Summary ==========
console.log();
console.log(`All tests completed: ${passed} passed, ${failed} failed`);

if (failed > 0) process.exit(1);
