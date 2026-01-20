/**
 * Unit tests for constants.js enum helpers.
 *
 * Run with: node test/unit/services/constants.test.js
 */

import assert from 'assert';
import {
  Signal,
  Position,
  Action,
  Market,
  SlippageMethod,
  isErrorPosition,
  isFixAction,
  isToken0Signal,
  isToken1Signal,
  isMeanRevertSignal,
} from '../../../services/constants.js';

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

console.log('constants.js Tests\n');

let passed = 0;
let failed = 0;

// ========== Enum Value Tests ==========
console.log('--- Enum Value Tests ---');

if (test('Signal enum has all expected values', () => {
  assert.strictEqual(Signal.TOKEN0_BUY, 'TOKEN0_BUY');
  assert.strictEqual(Signal.TOKEN1_BUY, 'TOKEN1_BUY');
  assert.strictEqual(Signal.TOKEN0_MEAN_REVERT, 'TOKEN0_MEAN_REVERT');
  assert.strictEqual(Signal.TOKEN1_MEAN_REVERT, 'TOKEN1_MEAN_REVERT');
})) passed++; else failed++;

if (test('Position enum has valid positions', () => {
  assert.strictEqual(Position.TOKEN0, 'TOKEN0');
  assert.strictEqual(Position.TOKEN1, 'TOKEN1');
  assert.strictEqual(Position.NEUTRAL, 'NEUTRAL');
  assert.strictEqual(Position.TOKEN0_FULLY_LEVERAGED, 'TOKEN0_FULLY_LEVERAGED');
  assert.strictEqual(Position.TOKEN1_FULLY_LEVERAGED, 'TOKEN1_FULLY_LEVERAGED');
  assert.strictEqual(Position.TOKEN0_SUPPLY, 'TOKEN0_SUPPLY');
  assert.strictEqual(Position.TOKEN1_SUPPLY, 'TOKEN1_SUPPLY');
})) passed++; else failed++;

if (test('Position enum has error positions', () => {
  assert.strictEqual(Position.MULTI_MARKET, 'MULTI_MARKET');
  assert.strictEqual(Position.BOTH_DEBT_BOTH_COLLATERAL, 'BOTH_DEBT_BOTH_COLLATERAL');
  assert.strictEqual(Position.BOTH_COLLATERAL_NO_DEBT, 'BOTH_COLLATERAL_NO_DEBT');
  assert.strictEqual(Position.TOKEN0_COLLATERAL_AND_DEBT, 'TOKEN0_COLLATERAL_AND_DEBT');
  assert.strictEqual(Position.TOKEN1_COLLATERAL_AND_DEBT, 'TOKEN1_COLLATERAL_AND_DEBT');
})) passed++; else failed++;

if (test('Action enum has trading actions', () => {
  assert.strictEqual(Action.LONG_TOKEN0, 'LONG_TOKEN0');
  assert.strictEqual(Action.LONG_TOKEN1, 'LONG_TOKEN1');
  assert.strictEqual(Action.CLOSE_LONG_TOKEN0, 'CLOSE_LONG_TOKEN0');
  assert.strictEqual(Action.CLOSE_LONG_TOKEN1, 'CLOSE_LONG_TOKEN1');
  assert.strictEqual(Action.NO_ACTION, 'NO_ACTION');
})) passed++; else failed++;

if (test('Action enum has FIX actions', () => {
  assert.strictEqual(Action.FIX_TOKEN0_COLLATERAL_AND_DEBT, 'FIX_TOKEN0_COLLATERAL_AND_DEBT');
  assert.strictEqual(Action.FIX_TOKEN1_COLLATERAL_AND_DEBT, 'FIX_TOKEN1_COLLATERAL_AND_DEBT');
  assert.strictEqual(Action.FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN0_SUPPLY, 'FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN0_SUPPLY');
})) passed++; else failed++;

if (test('Market enum has token slots', () => {
  assert.strictEqual(Market.TOKEN0, 'token0');
  assert.strictEqual(Market.TOKEN1, 'token1');
})) passed++; else failed++;

if (test('SlippageMethod enum has methods', () => {
  assert.strictEqual(SlippageMethod.ADAPTIVE, 'adaptive');
  assert.strictEqual(SlippageMethod.TARGET_BPS, 'targetBps');
})) passed++; else failed++;

// ========== isErrorPosition Tests ==========
console.log('\n--- isErrorPosition Tests ---');

if (test('isErrorPosition returns true for MULTI_MARKET', () => {
  assert.strictEqual(isErrorPosition(Position.MULTI_MARKET), true);
})) passed++; else failed++;

if (test('isErrorPosition returns true for BOTH_COLLATERAL_NO_DEBT', () => {
  assert.strictEqual(isErrorPosition(Position.BOTH_COLLATERAL_NO_DEBT), true);
})) passed++; else failed++;

if (test('isErrorPosition returns true for BOTH_DEBT_BOTH_COLLATERAL', () => {
  assert.strictEqual(isErrorPosition(Position.BOTH_DEBT_BOTH_COLLATERAL), true);
})) passed++; else failed++;

if (test('isErrorPosition returns true for TOKEN0_COLLATERAL_AND_DEBT', () => {
  assert.strictEqual(isErrorPosition(Position.TOKEN0_COLLATERAL_AND_DEBT), true);
})) passed++; else failed++;

if (test('isErrorPosition returns true for TOKEN1_COLLATERAL_AND_DEBT', () => {
  assert.strictEqual(isErrorPosition(Position.TOKEN1_COLLATERAL_AND_DEBT), true);
})) passed++; else failed++;

if (test('isErrorPosition returns true for BOTH_DEBT_TOKEN0_COLLATERAL', () => {
  assert.strictEqual(isErrorPosition(Position.BOTH_DEBT_TOKEN0_COLLATERAL), true);
})) passed++; else failed++;

if (test('isErrorPosition returns true for BOTH_COLLATERAL_TOKEN0_DEBT', () => {
  assert.strictEqual(isErrorPosition(Position.BOTH_COLLATERAL_TOKEN0_DEBT), true);
})) passed++; else failed++;

if (test('isErrorPosition returns false for TOKEN0', () => {
  assert.strictEqual(isErrorPosition(Position.TOKEN0), false);
})) passed++; else failed++;

if (test('isErrorPosition returns false for TOKEN1', () => {
  assert.strictEqual(isErrorPosition(Position.TOKEN1), false);
})) passed++; else failed++;

if (test('isErrorPosition returns false for NEUTRAL', () => {
  assert.strictEqual(isErrorPosition(Position.NEUTRAL), false);
})) passed++; else failed++;

if (test('isErrorPosition returns false for TOKEN0_FULLY_LEVERAGED', () => {
  assert.strictEqual(isErrorPosition(Position.TOKEN0_FULLY_LEVERAGED), false);
})) passed++; else failed++;

if (test('isErrorPosition returns false for TOKEN0_SUPPLY', () => {
  assert.strictEqual(isErrorPosition(Position.TOKEN0_SUPPLY), false);
})) passed++; else failed++;

// ========== isFixAction Tests ==========
console.log('\n--- isFixAction Tests ---');

if (test('isFixAction returns true for FIX_TOKEN0_COLLATERAL_AND_DEBT', () => {
  assert.strictEqual(isFixAction(Action.FIX_TOKEN0_COLLATERAL_AND_DEBT), true);
})) passed++; else failed++;

if (test('isFixAction returns true for FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN0_SUPPLY', () => {
  assert.strictEqual(isFixAction(Action.FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN0_SUPPLY), true);
})) passed++; else failed++;

if (test('isFixAction returns true for FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN0_DEBT', () => {
  assert.strictEqual(isFixAction(Action.FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN0_DEBT), true);
})) passed++; else failed++;

if (test('isFixAction returns false for LONG_TOKEN0', () => {
  assert.strictEqual(isFixAction(Action.LONG_TOKEN0), false);
})) passed++; else failed++;

if (test('isFixAction returns false for CLOSE_LONG_TOKEN1', () => {
  assert.strictEqual(isFixAction(Action.CLOSE_LONG_TOKEN1), false);
})) passed++; else failed++;

if (test('isFixAction returns false for NO_ACTION', () => {
  assert.strictEqual(isFixAction(Action.NO_ACTION), false);
})) passed++; else failed++;

if (test('isFixAction returns false for TOKEN0_SUPPLY', () => {
  assert.strictEqual(isFixAction(Action.TOKEN0_SUPPLY), false);
})) passed++; else failed++;

// ========== isToken0Signal Tests ==========
console.log('\n--- isToken0Signal Tests ---');

if (test('isToken0Signal returns true for TOKEN0_BUY', () => {
  assert.strictEqual(isToken0Signal(Signal.TOKEN0_BUY), true);
})) passed++; else failed++;

if (test('isToken0Signal returns true for TOKEN1_MEAN_REVERT', () => {
  assert.strictEqual(isToken0Signal(Signal.TOKEN1_MEAN_REVERT), true);
})) passed++; else failed++;

if (test('isToken0Signal returns false for TOKEN1_BUY', () => {
  assert.strictEqual(isToken0Signal(Signal.TOKEN1_BUY), false);
})) passed++; else failed++;

if (test('isToken0Signal returns false for TOKEN0_MEAN_REVERT', () => {
  assert.strictEqual(isToken0Signal(Signal.TOKEN0_MEAN_REVERT), false);
})) passed++; else failed++;

// ========== isToken1Signal Tests ==========
console.log('\n--- isToken1Signal Tests ---');

if (test('isToken1Signal returns true for TOKEN1_BUY', () => {
  assert.strictEqual(isToken1Signal(Signal.TOKEN1_BUY), true);
})) passed++; else failed++;

if (test('isToken1Signal returns true for TOKEN0_MEAN_REVERT', () => {
  assert.strictEqual(isToken1Signal(Signal.TOKEN0_MEAN_REVERT), true);
})) passed++; else failed++;

if (test('isToken1Signal returns false for TOKEN0_BUY', () => {
  assert.strictEqual(isToken1Signal(Signal.TOKEN0_BUY), false);
})) passed++; else failed++;

if (test('isToken1Signal returns false for TOKEN1_MEAN_REVERT', () => {
  assert.strictEqual(isToken1Signal(Signal.TOKEN1_MEAN_REVERT), false);
})) passed++; else failed++;

// ========== isMeanRevertSignal Tests ==========
console.log('\n--- isMeanRevertSignal Tests ---');

if (test('isMeanRevertSignal returns true for TOKEN0_MEAN_REVERT', () => {
  assert.strictEqual(isMeanRevertSignal(Signal.TOKEN0_MEAN_REVERT), true);
})) passed++; else failed++;

if (test('isMeanRevertSignal returns true for TOKEN1_MEAN_REVERT', () => {
  assert.strictEqual(isMeanRevertSignal(Signal.TOKEN1_MEAN_REVERT), true);
})) passed++; else failed++;

if (test('isMeanRevertSignal returns false for TOKEN0_BUY', () => {
  assert.strictEqual(isMeanRevertSignal(Signal.TOKEN0_BUY), false);
})) passed++; else failed++;

if (test('isMeanRevertSignal returns false for TOKEN1_BUY', () => {
  assert.strictEqual(isMeanRevertSignal(Signal.TOKEN1_BUY), false);
})) passed++; else failed++;

if (test('isMeanRevertSignal returns false for null', () => {
  assert.strictEqual(isMeanRevertSignal(null), false);
})) passed++; else failed++;

if (test('isMeanRevertSignal returns false for undefined', () => {
  assert.strictEqual(isMeanRevertSignal(undefined), false);
})) passed++; else failed++;

// ========== Summary ==========
console.log('\n--- Summary ---');
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);

if (failed > 0) {
  process.exitCode = 1;
}
