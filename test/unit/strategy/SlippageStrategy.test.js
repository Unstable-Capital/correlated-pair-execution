/**
 * Unit tests for SlippageStrategy.js
 *
 * Run with: node test/unit/strategy/SlippageStrategy.test.js
 */

import assert from 'assert';
import {
  SlippageStrategy,
  AdaptiveSlippage,
  TargetBpsSlippage,
  createSlippageStrategy,
} from '../../../services/swap/SlippageStrategy.js';
import { SlippageMethod, Signal } from '../../../services/constants.js';

// Test helper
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

console.log('SlippageStrategy.js Tests\n');

let passed = 0;
let failed = 0;

// ========== SlippageStrategy Base Class Tests ==========
console.log('--- SlippageStrategy Base Class Tests ---');

if (test('SlippageStrategy cannot be instantiated directly', () => {
  try {
    new SlippageStrategy();
    assert.fail('Should have thrown an error');
  } catch (err) {
    assert.ok(err.message.includes('abstract'));
  }
})) passed++; else failed++;

// ========== AdaptiveSlippage Tests ==========
console.log('\n--- AdaptiveSlippage Tests ---');

if (test('AdaptiveSlippage can be instantiated', () => {
  const strategy = new AdaptiveSlippage();
  assert.ok(strategy instanceof AdaptiveSlippage);
  assert.ok(strategy instanceof SlippageStrategy);
})) passed++; else failed++;

if (test('AdaptiveSlippage has default slippage values', () => {
  const strategy = new AdaptiveSlippage();
  assert.strictEqual(strategy.defaultSlippage, '0.5');
  assert.strictEqual(strategy.deleverageSlippage, '0.5');
})) passed++; else failed++;

if (test('AdaptiveSlippage accepts custom slippage values', () => {
  const strategy = new AdaptiveSlippage({
    defaultSlippage: '0.3',
    deleverageSlippage: '0.4',
  });
  assert.strictEqual(strategy.defaultSlippage, '0.3');
  assert.strictEqual(strategy.deleverageSlippage, '0.4');
})) passed++; else failed++;

if (test('AdaptiveSlippage.getMethod returns ADAPTIVE', () => {
  const strategy = new AdaptiveSlippage();
  assert.strictEqual(strategy.getMethod(), SlippageMethod.ADAPTIVE);
  assert.strictEqual(strategy.getMethod(), 'adaptive');
})) passed++; else failed++;

if (test('AdaptiveSlippage.calculate returns default slippage for leverage', () => {
  const strategy = new AdaptiveSlippage();
  const result = strategy.calculate({ action: 'LONG_TOKEN0' });

  assert.strictEqual(result.method, 'adaptive');
  assert.strictEqual(result.slippage, '0.5');
  assert.strictEqual(result.targetPrice, null);
  assert.strictEqual(result.toleranceBps, 50);
})) passed++; else failed++;

if (test('AdaptiveSlippage.calculate returns higher slippage for deleverage', () => {
  const strategy = new AdaptiveSlippage();
  const result = strategy.calculate({ action: 'CLOSE_LONG_TOKEN0' });

  assert.strictEqual(result.method, 'adaptive');
  assert.strictEqual(result.slippage, '0.5');
  assert.strictEqual(result.targetPrice, null);
  assert.strictEqual(result.toleranceBps, 50);
})) passed++; else failed++;

if (test('AdaptiveSlippage.calculate detects deleverage in action string', () => {
  const strategy = new AdaptiveSlippage();

  // Should use deleverage slippage
  assert.strictEqual(strategy.calculate({ action: 'CLOSE_LONG_TOKEN0' }).slippage, '0.5');
  assert.strictEqual(strategy.calculate({ action: 'CLOSE_LONG_TOKEN1' }).slippage, '0.5');

  // Should use default slippage
  assert.strictEqual(strategy.calculate({ action: 'LONG_TOKEN0' }).slippage, '0.5');
  assert.strictEqual(strategy.calculate({ action: 'LONG_TOKEN1' }).slippage, '0.5');
})) passed++; else failed++;

if (test('AdaptiveSlippage.calculate handles null action', () => {
  const strategy = new AdaptiveSlippage();
  const result = strategy.calculate({ action: null });
  assert.strictEqual(result.slippage, '0.5');
})) passed++; else failed++;

if (test('AdaptiveSlippage converts slippage to BPS correctly', () => {
  const strategy = new AdaptiveSlippage({ defaultSlippage: '0.75' });
  const result = strategy.calculate({ action: 'LONG_TOKEN0' });
  assert.strictEqual(result.toleranceBps, 75);
})) passed++; else failed++;

// ========== TargetBpsSlippage Tests ==========
console.log('\n--- TargetBpsSlippage Tests ---');

if (test('TargetBpsSlippage can be instantiated with required config', () => {
  const strategy = new TargetBpsSlippage({
    meanPrice: 1.0,
    executionSignalBpsDiff: -20,
  });
  assert.ok(strategy instanceof TargetBpsSlippage);
  assert.ok(strategy instanceof SlippageStrategy);
})) passed++; else failed++;

if (test('TargetBpsSlippage throws without meanPrice', () => {
  try {
    new TargetBpsSlippage({ executionSignalBpsDiff: -20 });
    assert.fail('Should have thrown an error');
  } catch (err) {
    assert.ok(err.message.includes('meanPrice'));
  }
})) passed++; else failed++;

if (test('TargetBpsSlippage throws with non-finite meanPrice', () => {
  try {
    new TargetBpsSlippage({ meanPrice: NaN, executionSignalBpsDiff: -20 });
    assert.fail('Should have thrown an error');
  } catch (err) {
    assert.ok(err.message.includes('meanPrice'));
  }
})) passed++; else failed++;

if (test('TargetBpsSlippage throws without executionSignalBpsDiff', () => {
  try {
    new TargetBpsSlippage({ meanPrice: 1.0 });
    assert.fail('Should have thrown an error');
  } catch (err) {
    assert.ok(err.message.includes('executionSignalBpsDiff'));
  }
})) passed++; else failed++;

if (test('TargetBpsSlippage throws with non-finite executionSignalBpsDiff', () => {
  try {
    new TargetBpsSlippage({ meanPrice: 1.0, executionSignalBpsDiff: Infinity });
    assert.fail('Should have thrown an error');
  } catch (err) {
    assert.ok(err.message.includes('executionSignalBpsDiff'));
  }
})) passed++; else failed++;

if (test('TargetBpsSlippage stores executionSignalBpsDiff', () => {
  const strategy = new TargetBpsSlippage({
    meanPrice: 1.0,
    executionSignalBpsDiff: -25,
  });
  assert.strictEqual(strategy.executionSignalBpsDiff, -25);
})) passed++; else failed++;

if (test('TargetBpsSlippage.getMethod returns TARGET_BPS', () => {
  const strategy = new TargetBpsSlippage({
    meanPrice: 1.0,
    executionSignalBpsDiff: -20,
  });
  assert.strictEqual(strategy.getMethod(), SlippageMethod.TARGET_BPS);
  assert.strictEqual(strategy.getMethod(), 'targetBps');
})) passed++; else failed++;

if (test('TargetBpsSlippage.calculate returns target price for LONG_TOKEN0 with BPS threshold', () => {
  // signalBps=50, executionSignalBpsDiff=-20 → effectiveBps=30
  const strategy = new TargetBpsSlippage({
    meanPrice: 1.0,
    executionSignalBpsDiff: -20,
    thresholdMethod: 'bps',
    signalBps: 50,
  });

  const result = strategy.calculate({
    signalPrice: 1.01,
    action: 'LONG_TOKEN0',
    signal: 'TOKEN0_BUY',
  });

  assert.strictEqual(result.method, 'targetBps');
  assert.strictEqual(result.meanPrice, 1.0);
  assert.strictEqual(result.executionSignalBpsDiff, -20);
  assert.ok(result.targetPrice !== null);
  // LONG_TOKEN0 buys token0, expects lower price target
  // effectiveBps = 50 + (-20) = 30
  // targetPrice = meanPrice * (1 - 30/10000) = 0.997
  assert.ok(Math.abs(result.targetPrice - 0.997) < 0.0001);
  assert.strictEqual(result.toleranceBps, 30);
})) passed++; else failed++;

if (test('TargetBpsSlippage.calculate returns target price for LONG_TOKEN1 with BPS threshold', () => {
  // signalBps=50, executionSignalBpsDiff=-20 → effectiveBps=30
  const strategy = new TargetBpsSlippage({
    meanPrice: 1.0,
    executionSignalBpsDiff: -20,
    thresholdMethod: 'bps',
    signalBps: 50,
  });

  const result = strategy.calculate({
    signalPrice: 0.99,
    action: 'LONG_TOKEN1',
    signal: 'TOKEN1_BUY',
  });

  // LONG_TOKEN1 buys token1, expects higher price target
  // effectiveBps = 50 + (-20) = 30
  // targetPrice = meanPrice * (1 + 30/10000) = 1.003
  assert.ok(Math.abs(result.targetPrice - 1.003) < 0.0001);
  assert.strictEqual(result.toleranceBps, 30);
})) passed++; else failed++;

if (test('TargetBpsSlippage.calculate computes toleranceBps from signalBps + executionSignalBpsDiff', () => {
  // signalBps=100, executionSignalBpsDiff=-40 → effectiveBps=60
  const strategy = new TargetBpsSlippage({
    meanPrice: 1.0,
    executionSignalBpsDiff: -40,
    thresholdMethod: 'bps',
    signalBps: 100,
  });

  const result = strategy.calculate({
    signalPrice: 1.01,
    action: 'LONG_TOKEN0',
    signal: 'TOKEN0_BUY',
  });

  assert.strictEqual(result.toleranceBps, 60);
})) passed++; else failed++;

if (test('TargetBpsSlippage.calculate bounds slippage to max', () => {
  const strategy = new TargetBpsSlippage({
    meanPrice: 1.0,
    executionSignalBpsDiff: -20,
    thresholdMethod: 'bps',
    signalBps: 50,
  });

  // Large price difference would result in > 2% slippage
  const result = strategy.calculate({
    signalPrice: 1.10, // 10% above mean
    action: 'LONG_TOKEN0',
    signal: 'TOKEN0_BUY',
  });

  // Slippage should be bounded to max 0.5%
  assert.ok(parseFloat(result.slippage) <= 0.5);
})) passed++; else failed++;

if (test('TargetBpsSlippage.calculate allows zero slippage (no minimum)', () => {
  const strategy = new TargetBpsSlippage({
    meanPrice: 1.0,
    executionSignalBpsDiff: -20,
    thresholdMethod: 'bps',
    signalBps: 50,
  });

  // Very close price would result in very small slippage
  const result = strategy.calculate({
    signalPrice: 0.9971, // Very close to target of 0.997
    action: 'LONG_TOKEN0',
    signal: 'TOKEN0_BUY',
  });

  // Slippage should be allowed to be very small (no minimum bound)
  assert.ok(parseFloat(result.slippage) >= 0);
  assert.ok(parseFloat(result.slippage) < 0.05); // Smaller than old minimum
})) passed++; else failed++;

if (test('TargetBpsSlippage.calculate returns slippage as string with 2 decimals', () => {
  const strategy = new TargetBpsSlippage({
    meanPrice: 1.0,
    executionSignalBpsDiff: -20,
    thresholdMethod: 'bps',
    signalBps: 50,
  });

  const result = strategy.calculate({
    signalPrice: 1.01,
    action: 'LONG_TOKEN0',
    signal: 'TOKEN0_BUY',
  });

  assert.strictEqual(typeof result.slippage, 'string');
  assert.ok(/^\d+\.\d{2}$/.test(result.slippage), `Slippage ${result.slippage} should have 2 decimal places`);
})) passed++; else failed++;

// ========== TargetBpsSlippage Signal-Based Tests ==========
console.log('\n--- TargetBpsSlippage Signal-Based Tests ---');

if (test('TargetBpsSlippage uses executionSignalBpsDiff relative to mean for TOKEN0_MEAN_REVERT signal', () => {
  // For mean revert: effectiveBps = executionSignalBpsDiff (not signalBps + diff)
  const strategy = new TargetBpsSlippage({
    meanPrice: 1.0,
    executionSignalBpsDiff: 10, // 10 bps beyond mean (stricter)
    thresholdMethod: 'bps',
    signalBps: 50,
  });

  const result = strategy.calculate({
    signalPrice: 1.01,
    action: 'LONG_TOKEN1', // TOKEN0_MEAN_REVERT → deleverage token0 → LONG_TOKEN1
    signal: Signal.TOKEN0_MEAN_REVERT,
  });

  // Mean revert: target = mean * (1 + 10/10000) = 1.001 (higher price for TOKEN0_TO_TOKEN1)
  assert.ok(Math.abs(result.targetPrice - 1.001) < 0.0001);
  assert.strictEqual(result.toleranceBps, 10);
  assert.strictEqual(result.isMeanRevert, true);
})) passed++; else failed++;

if (test('TargetBpsSlippage uses executionSignalBpsDiff relative to mean for TOKEN1_MEAN_REVERT signal', () => {
  // For mean revert: effectiveBps = executionSignalBpsDiff (not signalBps + diff)
  const strategy = new TargetBpsSlippage({
    meanPrice: 1.0,
    executionSignalBpsDiff: 10, // 10 bps beyond mean (stricter)
    thresholdMethod: 'bps',
    signalBps: 50,
  });

  const result = strategy.calculate({
    signalPrice: 0.99,
    action: 'LONG_TOKEN0', // TOKEN1_MEAN_REVERT → deleverage token1 → LONG_TOKEN0
    signal: Signal.TOKEN1_MEAN_REVERT,
  });

  // Mean revert: target = mean * (1 - 10/10000) = 0.999 (lower price for TOKEN1_TO_TOKEN0)
  assert.ok(Math.abs(result.targetPrice - 0.999) < 0.0001);
  assert.strictEqual(result.toleranceBps, 10);
  assert.strictEqual(result.isMeanRevert, true);
})) passed++; else failed++;

if (test('TargetBpsSlippage uses signalBps + executionSignalBpsDiff for TOKEN0_BUY signal', () => {
  // signalBps=50, executionSignalBpsDiff=-20 → effectiveBps=30
  const strategy = new TargetBpsSlippage({
    meanPrice: 1.0,
    executionSignalBpsDiff: -20, // 20 bps looser than signal
    thresholdMethod: 'bps',
    signalBps: 50,
  });

  const result = strategy.calculate({
    signalPrice: 0.99,
    action: 'LONG_TOKEN0',
    signal: Signal.TOKEN0_BUY,
  });

  // Buy signal: effectiveBps = 50 + (-20) = 30
  // LONG_TOKEN0 -> TOKEN1_TO_TOKEN0 -> lower target
  // targetPrice = mean * (1 - 30/10000) = 0.997
  assert.ok(Math.abs(result.targetPrice - 0.997) < 0.0001);
  assert.strictEqual(result.toleranceBps, 30);
  assert.strictEqual(result.isMeanRevert, false);
})) passed++; else failed++;

if (test('TargetBpsSlippage uses signalBps + executionSignalBpsDiff for TOKEN1_BUY signal', () => {
  // signalBps=50, executionSignalBpsDiff=-20 → effectiveBps=30
  const strategy = new TargetBpsSlippage({
    meanPrice: 1.0,
    executionSignalBpsDiff: -20, // 20 bps looser than signal
    thresholdMethod: 'bps',
    signalBps: 50,
  });

  const result = strategy.calculate({
    signalPrice: 1.01,
    action: 'LONG_TOKEN1',
    signal: Signal.TOKEN1_BUY,
  });

  // Buy signal: effectiveBps = 50 + (-20) = 30
  // LONG_TOKEN1 -> TOKEN0_TO_TOKEN1 -> higher target
  // targetPrice = mean * (1 + 30/10000) = 1.003
  assert.ok(Math.abs(result.targetPrice - 1.003) < 0.0001);
  assert.strictEqual(result.toleranceBps, 30);
  assert.strictEqual(result.isMeanRevert, false);
})) passed++; else failed++;

if (test('TargetBpsSlippage uses executionSignalBpsDiff when signal is null', () => {
  // No signal defaults to using signalBps (like a BUY signal)
  const strategy = new TargetBpsSlippage({
    meanPrice: 1.0,
    executionSignalBpsDiff: -20,
    thresholdMethod: 'bps',
    signalBps: 50,
  });

  const result = strategy.calculate({
    signalPrice: 1.01,
    action: 'LONG_TOKEN0',
    signal: null,
  });

  // No signal → not mean revert → effectiveBps = 50 + (-20) = 30
  assert.ok(Math.abs(result.targetPrice - 0.997) < 0.0001);
  assert.strictEqual(result.toleranceBps, 30);
  assert.strictEqual(result.isMeanRevert, false);
})) passed++; else failed++;

if (test('TargetBpsSlippage uses executionSignalBpsDiff when signal is undefined', () => {
  const strategy = new TargetBpsSlippage({
    meanPrice: 1.0,
    executionSignalBpsDiff: -20,
    thresholdMethod: 'bps',
    signalBps: 50,
  });

  const result = strategy.calculate({
    signalPrice: 1.01,
    action: 'LONG_TOKEN0',
  });

  // No signal → not mean revert → effectiveBps = 50 + (-20) = 30
  assert.ok(Math.abs(result.targetPrice - 0.997) < 0.0001);
  assert.strictEqual(result.toleranceBps, 30);
  assert.strictEqual(result.isMeanRevert, false);
})) passed++; else failed++;

// ========== createSlippageStrategy Factory Tests ==========
console.log('\n--- createSlippageStrategy Factory Tests ---');

if (test('createSlippageStrategy defaults to AdaptiveSlippage', () => {
  const strategy = createSlippageStrategy();
  assert.ok(strategy instanceof AdaptiveSlippage);
})) passed++; else failed++;

if (test('createSlippageStrategy creates AdaptiveSlippage for adaptive method', () => {
  const strategy = createSlippageStrategy({ slippageMethod: 'adaptive' });
  assert.ok(strategy instanceof AdaptiveSlippage);
})) passed++; else failed++;

if (test('createSlippageStrategy passes config to AdaptiveSlippage', () => {
  const strategy = createSlippageStrategy({
    slippageMethod: 'adaptive',
    defaultSlippage: '0.25',
    deleverageSlippage: '0.75',
  });
  assert.strictEqual(strategy.defaultSlippage, '0.25');
  assert.strictEqual(strategy.deleverageSlippage, '0.75');
})) passed++; else failed++;

if (test('createSlippageStrategy creates TargetBpsSlippage for targetBps method', () => {
  const strategy = createSlippageStrategy({
    slippageMethod: 'targetBps',
    meanPrice: 1.0,
    executionSignalBpsDiff: -20,
  });
  assert.ok(strategy instanceof TargetBpsSlippage);
})) passed++; else failed++;

if (test('createSlippageStrategy passes config to TargetBpsSlippage', () => {
  const strategy = createSlippageStrategy({
    slippageMethod: 'targetBps',
    meanPrice: 1.5,
    executionSignalBpsDiff: -30,
    thresholdMethod: 'bps',
    signalBps: 50,
  });
  assert.strictEqual(strategy.meanPrice, 1.5);
  assert.strictEqual(strategy.executionSignalBpsDiff, -30);
  assert.strictEqual(strategy.thresholdMethod, 'bps');
  assert.strictEqual(strategy.signalBps, 50);
})) passed++; else failed++;

if (test('createSlippageStrategy throws for targetBps without meanPrice', () => {
  try {
    createSlippageStrategy({
      slippageMethod: 'targetBps',
      executionSignalBpsDiff: -20,
    });
    assert.fail('Should have thrown an error');
  } catch (err) {
    assert.ok(err.message.includes('meanPrice'));
  }
})) passed++; else failed++;

if (test('createSlippageStrategy throws for targetBps without executionSignalBpsDiff', () => {
  try {
    createSlippageStrategy({
      slippageMethod: 'targetBps',
      meanPrice: 1.0,
    });
    assert.fail('Should have thrown an error');
  } catch (err) {
    assert.ok(err.message.includes('executionSignalBpsDiff'));
  }
})) passed++; else failed++;

// ========== Integration-like Tests ==========
console.log('\n--- Integration Tests ---');

if (test('AdaptiveSlippage calculate result structure is correct', () => {
  const strategy = createSlippageStrategy({ slippageMethod: 'adaptive' });
  const result = strategy.calculate({ action: 'LONG_TOKEN0' });

  assert.ok('method' in result);
  assert.ok('slippage' in result);
  assert.ok('targetPrice' in result);
  assert.ok('toleranceBps' in result);
})) passed++; else failed++;

if (test('TargetBpsSlippage calculate result structure is correct', () => {
  const strategy = createSlippageStrategy({
    slippageMethod: 'targetBps',
    meanPrice: 1.0,
    executionSignalBpsDiff: -20,
    thresholdMethod: 'bps',
    signalBps: 50,
  });
  const result = strategy.calculate({
    signalPrice: 1.01,
    action: 'LONG_TOKEN0',
    signal: 'TOKEN0_BUY',
  });

  assert.ok('method' in result);
  assert.ok('slippage' in result);
  assert.ok('targetPrice' in result);
  assert.ok('toleranceBps' in result);
  assert.ok('meanPrice' in result);
  assert.ok('executionSignalBpsDiff' in result);
  assert.ok('isMeanRevert' in result);
  assert.ok('thresholdMethod' in result);
  assert.ok('signalBps' in result);
})) passed++; else failed++;

if (test('Strategies are interchangeable via factory', () => {
  const adaptiveConfig = { slippageMethod: 'adaptive' };
  const targetConfig = {
    slippageMethod: 'targetBps',
    meanPrice: 1.0,
    executionSignalBpsDiff: -20,
    thresholdMethod: 'bps',
    signalBps: 50,
  };

  const adaptive = createSlippageStrategy(adaptiveConfig);
  const target = createSlippageStrategy(targetConfig);

  // Both should have the same interface
  assert.strictEqual(typeof adaptive.calculate, 'function');
  assert.strictEqual(typeof adaptive.getMethod, 'function');
  assert.strictEqual(typeof target.calculate, 'function');
  assert.strictEqual(typeof target.getMethod, 'function');
})) passed++; else failed++;

// ========== Summary ==========
console.log('\n--- Summary ---');
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);

if (failed > 0) {
  process.exitCode = 1;
}
