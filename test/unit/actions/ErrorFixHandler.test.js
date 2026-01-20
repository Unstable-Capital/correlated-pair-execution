/**
 * Unit tests for ErrorFixHandler.
 *
 * Run with: node test/unit/actions/ErrorFixHandler.test.js
 */

import assert from 'assert';
import { ErrorFixHandler } from '../../../services/actions/ErrorFixHandler.js';
import { ActionHandler } from '../../../services/actions/ActionHandler.js';
import { Action } from '../../../services/constants.js';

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

console.log('ErrorFixHandler Unit Tests\n');

let passed = 0;
let failed = 0;

// ========== Constructor Tests ==========
console.log('--- Constructor Tests ---');

if (test('creates instance', () => {
  const handler = new ErrorFixHandler();
  assert.ok(handler);
})) passed++; else failed++;

if (test('extends ActionHandler', () => {
  const handler = new ErrorFixHandler();
  assert.ok(handler instanceof ActionHandler);
})) passed++; else failed++;

if (test('has name ErrorFixHandler', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.name, 'ErrorFixHandler');
})) passed++; else failed++;

// ========== canHandle - Signal-Independent Fixes ==========
console.log('\n--- canHandle Signal-Independent Fixes ---');

if (test('canHandle FIX_TOKEN0_COLLATERAL_AND_DEBT', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(Action.FIX_TOKEN0_COLLATERAL_AND_DEBT), true);
})) passed++; else failed++;

if (test('canHandle FIX_TOKEN1_COLLATERAL_AND_DEBT', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(Action.FIX_TOKEN1_COLLATERAL_AND_DEBT), true);
})) passed++; else failed++;

if (test('canHandle FIX_BOTH_DEBT_TOKEN0_COLLATERAL', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(Action.FIX_BOTH_DEBT_TOKEN0_COLLATERAL), true);
})) passed++; else failed++;

if (test('canHandle FIX_BOTH_DEBT_TOKEN1_COLLATERAL', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(Action.FIX_BOTH_DEBT_TOKEN1_COLLATERAL), true);
})) passed++; else failed++;

// ========== canHandle - Signal-Dependent Fixes ==========
console.log('\n--- canHandle Signal-Dependent Fixes ---');

if (test('canHandle FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN0_SUPPLY', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(Action.FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN0_SUPPLY), true);
})) passed++; else failed++;

if (test('canHandle FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN1_SUPPLY', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(Action.FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN1_SUPPLY), true);
})) passed++; else failed++;

if (test('canHandle FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN1', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(Action.FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN1), true);
})) passed++; else failed++;

if (test('canHandle FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN0_SUPPLY', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(Action.FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN0_SUPPLY), true);
})) passed++; else failed++;

if (test('canHandle FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN0', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(Action.FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN0), true);
})) passed++; else failed++;

if (test('canHandle FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN1_SUPPLY', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(Action.FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN1_SUPPLY), true);
})) passed++; else failed++;

if (test('canHandle FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN0_DEBT', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(Action.FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN0_DEBT), true);
})) passed++; else failed++;

if (test('canHandle FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN1_DEBT', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(Action.FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN1_DEBT), true);
})) passed++; else failed++;

// ========== canHandle - Non-Fix Actions ==========
console.log('\n--- canHandle Non-Fix Actions ---');

if (test('cannot handle LONG_TOKEN0', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(Action.LONG_TOKEN0), false);
})) passed++; else failed++;

if (test('cannot handle TOKEN0_SUPPLY', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(Action.TOKEN0_SUPPLY), false);
})) passed++; else failed++;

if (test('cannot handle NO_ACTION', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(Action.NO_ACTION), false);
})) passed++; else failed++;

if (test('cannot handle null', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(null), false);
})) passed++; else failed++;

if (test('cannot handle undefined', () => {
  const handler = new ErrorFixHandler();
  assert.strictEqual(handler.canHandle(undefined), false);
})) passed++; else failed++;

// Cleanup
console.log();
console.log(`ErrorFixHandler tests completed: ${passed} passed, ${failed} failed`);

if (failed > 0) process.exit(1);
