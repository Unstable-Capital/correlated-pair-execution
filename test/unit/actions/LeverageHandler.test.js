/**
 * Unit tests for LeverageHandler.
 *
 * Run with: node test/unit/actions/LeverageHandler.test.js
 */

import assert from 'assert';
import { LeverageHandler } from '../../../services/actions/LeverageHandler.js';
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

console.log('LeverageHandler Unit Tests\n');

let passed = 0;
let failed = 0;

// ========== Constructor Tests ==========
console.log('--- Constructor Tests ---');

if (test('creates instance', () => {
  const handler = new LeverageHandler();
  assert.ok(handler);
})) passed++; else failed++;

if (test('extends ActionHandler', () => {
  const handler = new LeverageHandler();
  assert.ok(handler instanceof ActionHandler);
})) passed++; else failed++;

if (test('has name LeverageHandler', () => {
  const handler = new LeverageHandler();
  assert.strictEqual(handler.name, 'LeverageHandler');
})) passed++; else failed++;

if (test('accepts custom config', () => {
  const handler = new LeverageHandler({ customOption: true });
  assert.ok(handler);
})) passed++; else failed++;

// ========== canHandle Tests ==========
console.log('\n--- canHandle Tests ---');

if (test('canHandle LONG_TOKEN0', () => {
  const handler = new LeverageHandler();
  assert.strictEqual(handler.canHandle(Action.LONG_TOKEN0), true);
})) passed++; else failed++;

if (test('canHandle LONG_TOKEN1', () => {
  const handler = new LeverageHandler();
  assert.strictEqual(handler.canHandle(Action.LONG_TOKEN1), true);
})) passed++; else failed++;

if (test('canHandle CLOSE_LONG_TOKEN0', () => {
  const handler = new LeverageHandler();
  assert.strictEqual(handler.canHandle(Action.CLOSE_LONG_TOKEN0), true);
})) passed++; else failed++;

if (test('canHandle CLOSE_LONG_TOKEN1', () => {
  const handler = new LeverageHandler();
  assert.strictEqual(handler.canHandle(Action.CLOSE_LONG_TOKEN1), true);
})) passed++; else failed++;

if (test('cannot handle TOKEN0_SUPPLY', () => {
  const handler = new LeverageHandler();
  assert.strictEqual(handler.canHandle(Action.TOKEN0_SUPPLY), false);
})) passed++; else failed++;

if (test('cannot handle TOKEN0_WITHDRAW', () => {
  const handler = new LeverageHandler();
  assert.strictEqual(handler.canHandle(Action.TOKEN0_WITHDRAW), false);
})) passed++; else failed++;

if (test('cannot handle NO_ACTION', () => {
  const handler = new LeverageHandler();
  assert.strictEqual(handler.canHandle(Action.NO_ACTION), false);
})) passed++; else failed++;

if (test('cannot handle null', () => {
  const handler = new LeverageHandler();
  assert.strictEqual(handler.canHandle(null), false);
})) passed++; else failed++;

if (test('cannot handle undefined', () => {
  const handler = new LeverageHandler();
  assert.strictEqual(handler.canHandle(undefined), false);
})) passed++; else failed++;

if (test('cannot handle unknown string', () => {
  const handler = new LeverageHandler();
  assert.strictEqual(handler.canHandle('UNKNOWN_ACTION'), false);
})) passed++; else failed++;

// Cleanup
console.log();
console.log(`LeverageHandler tests completed: ${passed} passed, ${failed} failed`);

if (failed > 0) process.exit(1);
