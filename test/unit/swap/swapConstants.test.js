/**
 * Unit tests for swapConstants.js shared utilities.
 *
 * Run with: node test/unit/swap/swapConstants.test.js
 */

import assert from 'assert';
import {
  TradeDirection,
  SLIPPAGE_BOUNDS,
  actionToSwapDirection,
  isBuyingToken0,
  isBuyingToken1,
  calculateTargetPrice,
  quoteMeetsTarget,
  applySlippageBounds,
  calculateTargetBpsSlippage,
} from '../../../services/swap/swapConstants.js';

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

console.log('swapConstants Unit Tests\n');

let passed = 0;
let failed = 0;

// ========== TradeDirection Tests ==========
console.log('--- TradeDirection Tests ---');

if (test('TradeDirection has TOKEN0_TO_TOKEN1', () => {
  assert.strictEqual(TradeDirection.TOKEN0_TO_TOKEN1, 'TOKEN0_TO_TOKEN1');
})) passed++; else failed++;

if (test('TradeDirection has TOKEN1_TO_TOKEN0', () => {
  assert.strictEqual(TradeDirection.TOKEN1_TO_TOKEN0, 'TOKEN1_TO_TOKEN0');
})) passed++; else failed++;

// ========== SLIPPAGE_BOUNDS Tests ==========
console.log('\n--- SLIPPAGE_BOUNDS Tests ---');

if (test('SLIPPAGE_BOUNDS.minSlippage is 0', () => {
  assert.strictEqual(SLIPPAGE_BOUNDS.minSlippage, 0);
})) passed++; else failed++;

if (test('SLIPPAGE_BOUNDS.maxSlippage is 0.5', () => {
  assert.strictEqual(SLIPPAGE_BOUNDS.maxSlippage, 0.5);
})) passed++; else failed++;

// ========== actionToSwapDirection Tests ==========
console.log('\n--- actionToSwapDirection Tests ---');

if (test('LONG_TOKEN0 maps to TOKEN1_TO_TOKEN0', () => {
  assert.strictEqual(actionToSwapDirection('LONG_TOKEN0'), TradeDirection.TOKEN1_TO_TOKEN0);
})) passed++; else failed++;

if (test('CLOSE_LONG_TOKEN1 maps to TOKEN1_TO_TOKEN0', () => {
  assert.strictEqual(actionToSwapDirection('CLOSE_LONG_TOKEN1'), TradeDirection.TOKEN1_TO_TOKEN0);
})) passed++; else failed++;

if (test('LONG_TOKEN1 maps to TOKEN0_TO_TOKEN1', () => {
  assert.strictEqual(actionToSwapDirection('LONG_TOKEN1'), TradeDirection.TOKEN0_TO_TOKEN1);
})) passed++; else failed++;

if (test('CLOSE_LONG_TOKEN0 maps to TOKEN0_TO_TOKEN1', () => {
  assert.strictEqual(actionToSwapDirection('CLOSE_LONG_TOKEN0'), TradeDirection.TOKEN0_TO_TOKEN1);
})) passed++; else failed++;

if (test('null action returns null', () => {
  assert.strictEqual(actionToSwapDirection(null), null);
})) passed++; else failed++;

if (test('undefined action returns null', () => {
  assert.strictEqual(actionToSwapDirection(undefined), null);
})) passed++; else failed++;

if (test('unknown action returns null', () => {
  assert.strictEqual(actionToSwapDirection('UNKNOWN_ACTION'), null);
})) passed++; else failed++;

if (test('WITHDRAW_AND_LONG_TOKEN0 maps to TOKEN1_TO_TOKEN0', () => {
  assert.strictEqual(actionToSwapDirection('WITHDRAW_AND_LONG_TOKEN0'), TradeDirection.TOKEN1_TO_TOKEN0);
})) passed++; else failed++;

if (test('WITHDRAW_AND_LONG_TOKEN1 maps to TOKEN0_TO_TOKEN1', () => {
  assert.strictEqual(actionToSwapDirection('WITHDRAW_AND_LONG_TOKEN1'), TradeDirection.TOKEN0_TO_TOKEN1);
})) passed++; else failed++;

if (test('CLOSE_LONG_TOKEN0_AND_SUPPLY maps to TOKEN0_TO_TOKEN1', () => {
  assert.strictEqual(actionToSwapDirection('CLOSE_LONG_TOKEN0_AND_SUPPLY'), TradeDirection.TOKEN0_TO_TOKEN1);
})) passed++; else failed++;

if (test('CLOSE_LONG_TOKEN1_AND_SUPPLY maps to TOKEN1_TO_TOKEN0', () => {
  assert.strictEqual(actionToSwapDirection('CLOSE_LONG_TOKEN1_AND_SUPPLY'), TradeDirection.TOKEN1_TO_TOKEN0);
})) passed++; else failed++;

// ========== isBuyingToken0 Tests ==========
console.log('\n--- isBuyingToken0 Tests ---');

if (test('LONG_TOKEN0 is buying token0', () => {
  assert.strictEqual(isBuyingToken0('LONG_TOKEN0'), true);
})) passed++; else failed++;

if (test('CLOSE_LONG_TOKEN1 is buying token0', () => {
  assert.strictEqual(isBuyingToken0('CLOSE_LONG_TOKEN1'), true);
})) passed++; else failed++;

if (test('LONG_TOKEN1 is NOT buying token0', () => {
  assert.strictEqual(isBuyingToken0('LONG_TOKEN1'), false);
})) passed++; else failed++;

if (test('CLOSE_LONG_TOKEN0 is NOT buying token0', () => {
  assert.strictEqual(isBuyingToken0('CLOSE_LONG_TOKEN0'), false);
})) passed++; else failed++;

if (test('null action returns false', () => {
  assert.strictEqual(isBuyingToken0(null), false);
})) passed++; else failed++;

// ========== isBuyingToken1 Tests ==========
console.log('\n--- isBuyingToken1 Tests ---');

if (test('LONG_TOKEN1 is buying token1', () => {
  assert.strictEqual(isBuyingToken1('LONG_TOKEN1'), true);
})) passed++; else failed++;

if (test('CLOSE_LONG_TOKEN0 is buying token1', () => {
  assert.strictEqual(isBuyingToken1('CLOSE_LONG_TOKEN0'), true);
})) passed++; else failed++;

if (test('LONG_TOKEN0 is NOT buying token1', () => {
  assert.strictEqual(isBuyingToken1('LONG_TOKEN0'), false);
})) passed++; else failed++;

if (test('CLOSE_LONG_TOKEN1 is NOT buying token1', () => {
  assert.strictEqual(isBuyingToken1('CLOSE_LONG_TOKEN1'), false);
})) passed++; else failed++;

// ========== calculateTargetPrice Tests ==========
console.log('\n--- calculateTargetPrice Tests ---');

if (test('returns warning when meanPrice is null', () => {
  const result = calculateTargetPrice({ meanPrice: null, executionSignalBpsDiff: 50, swapDirection: 'TOKEN1_TO_TOKEN0' });
  assert.strictEqual(result.targetPrice, null);
  assert.strictEqual(result.warning, 'meanPrice not set');
  assert.strictEqual(result.error, null);
})) passed++; else failed++;

if (test('returns warning when meanPrice is undefined', () => {
  const result = calculateTargetPrice({ executionSignalBpsDiff: 50, swapDirection: 'TOKEN1_TO_TOKEN0' });
  assert.strictEqual(result.targetPrice, null);
  assert.ok(result.warning);
})) passed++; else failed++;

if (test('returns error when executionBps is missing', () => {
  const result = calculateTargetPrice({ meanPrice: 1.0, swapDirection: 'TOKEN1_TO_TOKEN0' });
  assert.strictEqual(result.targetPrice, null);
  assert.ok(result.error);
})) passed++; else failed++;

if (test('executionBps of zero returns mean as target (for mean revert signals)', () => {
  // executionBps = 0 is valid for mean revert signals, target = mean
  const result = calculateTargetPrice({ meanPrice: 1.0, executionSignalBpsDiff: 0, swapDirection: 'TOKEN1_TO_TOKEN0' });
  assert.strictEqual(result.targetPrice, 1.0); // mean with no offset
  assert.strictEqual(result.error, null);
})) passed++; else failed++;

if (test('negative executionSignalBpsDiff is valid (looser tolerance)', () => {
  // Negative executionSignalBpsDiff means looser tolerance - accept worse price than signal
  const result = calculateTargetPrice({ meanPrice: 1.0, executionSignalBpsDiff: -50, swapDirection: 'TOKEN1_TO_TOKEN0' });
  // For TOKEN1_TO_TOKEN0: targetPrice = mean * (1 - effectiveBps/10000)
  // With signalBps=0 (default), effectiveBps = 0 + (-50) = -50
  // targetPrice = 1.0 * (1 - (-50)/10000) = 1.0 * 1.005 = 1.005
  assert.strictEqual(result.targetPrice, 1.005);
  assert.strictEqual(result.error, null);
})) passed++; else failed++;

if (test('executionBps of zero for TOKEN0_TO_TOKEN1 returns mean as target', () => {
  const result = calculateTargetPrice({ meanPrice: 1.0, executionSignalBpsDiff: 0, swapDirection: 'TOKEN0_TO_TOKEN1' });
  assert.strictEqual(result.targetPrice, 1.0); // mean with no offset
  assert.strictEqual(result.error, null);
})) passed++; else failed++;

if (test('TOKEN1_TO_TOKEN0 calculates lower target price', () => {
  const result = calculateTargetPrice({
    meanPrice: 1.0,
    executionSignalBpsDiff: 50, // 0.5%
    swapDirection: TradeDirection.TOKEN1_TO_TOKEN0,
  });
  assert.strictEqual(result.targetPrice, 0.995); // 1 * (1 - 0.005)
  assert.strictEqual(result.warning, null);
  assert.strictEqual(result.error, null);
})) passed++; else failed++;

if (test('TOKEN0_TO_TOKEN1 calculates higher target price', () => {
  const result = calculateTargetPrice({
    meanPrice: 1.0,
    executionSignalBpsDiff: 50, // 0.5%
    swapDirection: TradeDirection.TOKEN0_TO_TOKEN1,
  });
  assert.strictEqual(result.targetPrice, 1.005); // 1 * (1 + 0.005)
})) passed++; else failed++;

if (test('unknown direction uses mean as target', () => {
  const result = calculateTargetPrice({
    meanPrice: 1.0,
    executionSignalBpsDiff: 50,
    swapDirection: null,
  });
  assert.strictEqual(result.targetPrice, 1.0);
})) passed++; else failed++;

if (test('100 bps calculates 1% offset', () => {
  const result = calculateTargetPrice({
    meanPrice: 100,
    executionSignalBpsDiff: 100, // 1%
    swapDirection: TradeDirection.TOKEN1_TO_TOKEN0,
  });
  assert.strictEqual(result.targetPrice, 99); // 100 * (1 - 0.01)
})) passed++; else failed++;

// ========== quoteMeetsTarget Tests ==========
console.log('\n--- quoteMeetsTarget Tests ---');

if (test('TOKEN1_TO_TOKEN0: quote <= target meets target', () => {
  assert.strictEqual(quoteMeetsTarget(0.99, 0.995, TradeDirection.TOKEN1_TO_TOKEN0), true);
})) passed++; else failed++;

if (test('TOKEN1_TO_TOKEN0: quote == target meets target', () => {
  assert.strictEqual(quoteMeetsTarget(0.995, 0.995, TradeDirection.TOKEN1_TO_TOKEN0), true);
})) passed++; else failed++;

if (test('TOKEN1_TO_TOKEN0: quote > target does NOT meet target', () => {
  assert.strictEqual(quoteMeetsTarget(1.0, 0.995, TradeDirection.TOKEN1_TO_TOKEN0), false);
})) passed++; else failed++;

if (test('TOKEN0_TO_TOKEN1: quote >= target meets target', () => {
  assert.strictEqual(quoteMeetsTarget(1.01, 1.005, TradeDirection.TOKEN0_TO_TOKEN1), true);
})) passed++; else failed++;

if (test('TOKEN0_TO_TOKEN1: quote == target meets target', () => {
  assert.strictEqual(quoteMeetsTarget(1.005, 1.005, TradeDirection.TOKEN0_TO_TOKEN1), true);
})) passed++; else failed++;

if (test('TOKEN0_TO_TOKEN1: quote < target does NOT meet target', () => {
  assert.strictEqual(quoteMeetsTarget(1.0, 1.005, TradeDirection.TOKEN0_TO_TOKEN1), false);
})) passed++; else failed++;

// ========== applySlippageBounds Tests ==========
console.log('\n--- applySlippageBounds Tests ---');

if (test('slippage within bounds is unchanged', () => {
  assert.strictEqual(applySlippageBounds(0.3), 0.3);
  assert.strictEqual(applySlippageBounds(0), 0);
})) passed++; else failed++;

if (test('zero slippage is allowed (no minimum)', () => {
  assert.strictEqual(applySlippageBounds(0), 0);
  assert.strictEqual(applySlippageBounds(0.001), 0.001);
})) passed++; else failed++;

if (test('slippage exactly at max is unchanged', () => {
  assert.strictEqual(applySlippageBounds(0.5), 0.5);
})) passed++; else failed++;

if (test('slippage above max is clamped to max', () => {
  assert.strictEqual(applySlippageBounds(1.0), SLIPPAGE_BOUNDS.maxSlippage);
  assert.strictEqual(applySlippageBounds(10.0), SLIPPAGE_BOUNDS.maxSlippage);
})) passed++; else failed++;

if (test('negative slippage is clamped to min', () => {
  assert.strictEqual(applySlippageBounds(-1.0), SLIPPAGE_BOUNDS.minSlippage);
})) passed++; else failed++;

// ========== calculateTargetBpsSlippage Tests ==========
console.log('\n--- calculateTargetBpsSlippage Tests ---');

if (test('calculates slippage from quote and target', () => {
  // quote is 1.0, target is 0.998, diff is 0.2%
  const slippage = calculateTargetBpsSlippage(1.0, 0.998);
  assert.ok(Math.abs(slippage - 0.2) < 0.01, `Expected ~0.2, got ${slippage}`);
})) passed++; else failed++;

if (test('applies bounds to calculated slippage', () => {
  // quote is 1.0, target is 0.5, diff is 50% - should be clamped
  const slippage = calculateTargetBpsSlippage(1.0, 0.5);
  assert.strictEqual(slippage, SLIPPAGE_BOUNDS.maxSlippage);
})) passed++; else failed++;

if (test('very small diff passes through (no minimum)', () => {
  // quote is 1.0, target is 0.9999, diff is 0.01%
  const slippage = calculateTargetBpsSlippage(1.0, 0.9999);
  assert.ok(Math.abs(slippage - 0.01) < 0.001, `Expected ~0.01, got ${slippage}`);
})) passed++; else failed++;

if (test('handles identical quote and target', () => {
  const slippage = calculateTargetBpsSlippage(1.0, 1.0);
  assert.strictEqual(slippage, 0);
})) passed++; else failed++;

// Cleanup
console.log();
console.log(`swapConstants tests completed: ${passed} passed, ${failed} failed`);

if (failed > 0) process.exit(1);
