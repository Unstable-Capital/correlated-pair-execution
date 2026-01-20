/**
 * Unit tests for SupplyWithdrawHandler.
 *
 * Run with: node test/unit/actions/SupplyWithdrawHandler.test.js
 */

import assert from 'assert';
import { SupplyWithdrawHandler } from '../../../services/actions/SupplyWithdrawHandler.js';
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

console.log('SupplyWithdrawHandler Unit Tests\n');

let passed = 0;
let failed = 0;

// ========== Constructor Tests ==========
console.log('--- Constructor Tests ---');

if (test('creates instance', () => {
  const handler = new SupplyWithdrawHandler();
  assert.ok(handler);
})) passed++; else failed++;

if (test('extends ActionHandler', () => {
  const handler = new SupplyWithdrawHandler();
  assert.ok(handler instanceof ActionHandler);
})) passed++; else failed++;

if (test('has name SupplyWithdrawHandler', () => {
  const handler = new SupplyWithdrawHandler();
  assert.strictEqual(handler.name, 'SupplyWithdrawHandler');
})) passed++; else failed++;

// ========== canHandle Tests ==========
console.log('\n--- canHandle Tests ---');

if (test('canHandle TOKEN0_SUPPLY', () => {
  const handler = new SupplyWithdrawHandler();
  assert.strictEqual(handler.canHandle(Action.TOKEN0_SUPPLY), true);
})) passed++; else failed++;

if (test('canHandle TOKEN1_SUPPLY', () => {
  const handler = new SupplyWithdrawHandler();
  assert.strictEqual(handler.canHandle(Action.TOKEN1_SUPPLY), true);
})) passed++; else failed++;

if (test('canHandle TOKEN0_WITHDRAW', () => {
  const handler = new SupplyWithdrawHandler();
  assert.strictEqual(handler.canHandle(Action.TOKEN0_WITHDRAW), true);
})) passed++; else failed++;

if (test('canHandle TOKEN1_WITHDRAW', () => {
  const handler = new SupplyWithdrawHandler();
  assert.strictEqual(handler.canHandle(Action.TOKEN1_WITHDRAW), true);
})) passed++; else failed++;

if (test('cannot handle LONG_TOKEN0', () => {
  const handler = new SupplyWithdrawHandler();
  assert.strictEqual(handler.canHandle(Action.LONG_TOKEN0), false);
})) passed++; else failed++;

if (test('cannot handle CLOSE_LONG_TOKEN0', () => {
  const handler = new SupplyWithdrawHandler();
  assert.strictEqual(handler.canHandle(Action.CLOSE_LONG_TOKEN0), false);
})) passed++; else failed++;

if (test('cannot handle NO_ACTION', () => {
  const handler = new SupplyWithdrawHandler();
  assert.strictEqual(handler.canHandle(Action.NO_ACTION), false);
})) passed++; else failed++;

if (test('cannot handle null', () => {
  const handler = new SupplyWithdrawHandler();
  assert.strictEqual(handler.canHandle(null), false);
})) passed++; else failed++;

// Cleanup
console.log();
console.log(`SupplyWithdrawHandler tests completed: ${passed} passed, ${failed} failed`);

if (failed > 0) process.exit(1);
