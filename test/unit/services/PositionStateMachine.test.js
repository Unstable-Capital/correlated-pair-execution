/**
 * Unit tests for PositionStateMachine.
 *
 * Run with: node test/unit/services/PositionStateMachine.test.js
 */

import assert from 'assert';
import { PositionStateMachine, positionStateMachine } from '../../../services/positionStateMachine.js';
import { Signal, Position, Action } from '../../../services/constants.js';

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

console.log('PositionStateMachine Tests\n');

let passed = 0;
let failed = 0;

// ========== determineSignal Tests ==========
console.log('--- determineSignal Tests ---');

if (test('determineSignal returns TOKEN0_BUY when <= thresholdLow', () => {
  const signal = positionStateMachine.determineSignal(1.05, 0.95, 1.0, 0.94);
  assert.strictEqual(signal, Signal.TOKEN0_BUY);
})) passed++; else failed++;

if (test('determineSignal returns TOKEN0_BUY when exactly at thresholdLow', () => {
  const signal = positionStateMachine.determineSignal(1.05, 0.95, 1.0, 0.95);
  assert.strictEqual(signal, Signal.TOKEN0_BUY);
})) passed++; else failed++;

if (test('determineSignal returns TOKEN1_MEAN_REVERT when between thresholdLow and mu', () => {
  const signal = positionStateMachine.determineSignal(1.05, 0.95, 1.0, 0.97);
  assert.strictEqual(signal, Signal.TOKEN1_MEAN_REVERT);
})) passed++; else failed++;

if (test('determineSignal returns TOKEN0_MEAN_REVERT when between mu and thresholdHigh', () => {
  const signal = positionStateMachine.determineSignal(1.05, 0.95, 1.0, 1.02);
  assert.strictEqual(signal, Signal.TOKEN0_MEAN_REVERT);
})) passed++; else failed++;

if (test('determineSignal returns TOKEN0_MEAN_REVERT when exactly at mu', () => {
  const signal = positionStateMachine.determineSignal(1.05, 0.95, 1.0, 1.0);
  assert.strictEqual(signal, Signal.TOKEN0_MEAN_REVERT);
})) passed++; else failed++;

if (test('determineSignal returns TOKEN1_BUY when >= thresholdHigh', () => {
  const signal = positionStateMachine.determineSignal(1.05, 0.95, 1.0, 1.06);
  assert.strictEqual(signal, Signal.TOKEN1_BUY);
})) passed++; else failed++;

if (test('determineSignal returns TOKEN1_BUY when exactly at thresholdHigh', () => {
  const signal = positionStateMachine.determineSignal(1.05, 0.95, 1.0, 1.05);
  assert.strictEqual(signal, Signal.TOKEN1_BUY);
})) passed++; else failed++;

if (test('determineSignal throws if thresholdHigh <= thresholdLow', () => {
  assert.throws(
    () => positionStateMachine.determineSignal(0.95, 1.05, 1.0, 1.0),
    /thresholdHigh must be greater than thresholdLow/
  );
})) passed++; else failed++;

if (test('determineSignal throws if mu outside thresholds', () => {
  assert.throws(
    () => positionStateMachine.determineSignal(1.05, 0.95, 1.1, 1.0),
    /mu must be between thresholdLow and thresholdHigh/
  );
})) passed++; else failed++;

if (test('determineSignal throws if parameters not numbers', () => {
  assert.throws(
    () => positionStateMachine.determineSignal('1.05', 0.95, 1.0, 1.0),
    /All parameters must be numbers/
  );
})) passed++; else failed++;

// ========== determineAction Tests (Valid Positions) ==========
console.log('\n--- determineAction Tests (Valid Positions) ---');

// TOKEN0_SUPPLY actions - should use WITHDRAW for strong signals
if (test('TOKEN0_SUPPLY + TOKEN0_BUY returns TOKEN0_WITHDRAW', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN0_SUPPLY, Signal.TOKEN0_BUY);
  assert.strictEqual(action, Action.TOKEN0_WITHDRAW);
})) passed++; else failed++;

if (test('TOKEN0_SUPPLY + TOKEN1_BUY returns TOKEN0_WITHDRAW', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN0_SUPPLY, Signal.TOKEN1_BUY);
  assert.strictEqual(action, Action.TOKEN0_WITHDRAW);
})) passed++; else failed++;

if (test('TOKEN0_SUPPLY + TOKEN0_MEAN_REVERT returns NO_ACTION', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN0_SUPPLY, Signal.TOKEN0_MEAN_REVERT);
  assert.strictEqual(action, Action.NO_ACTION);
})) passed++; else failed++;

if (test('TOKEN0_SUPPLY + TOKEN1_MEAN_REVERT returns NO_ACTION', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN0_SUPPLY, Signal.TOKEN1_MEAN_REVERT);
  assert.strictEqual(action, Action.NO_ACTION);
})) passed++; else failed++;

// TOKEN1_SUPPLY actions - should use WITHDRAW for strong signals
if (test('TOKEN1_SUPPLY + TOKEN0_BUY returns TOKEN1_WITHDRAW', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN1_SUPPLY, Signal.TOKEN0_BUY);
  assert.strictEqual(action, Action.TOKEN1_WITHDRAW);
})) passed++; else failed++;

if (test('TOKEN1_SUPPLY + TOKEN1_BUY returns TOKEN1_WITHDRAW', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN1_SUPPLY, Signal.TOKEN1_BUY);
  assert.strictEqual(action, Action.TOKEN1_WITHDRAW);
})) passed++; else failed++;

if (test('TOKEN1_SUPPLY + TOKEN0_MEAN_REVERT returns NO_ACTION', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN1_SUPPLY, Signal.TOKEN0_MEAN_REVERT);
  assert.strictEqual(action, Action.NO_ACTION);
})) passed++; else failed++;

if (test('TOKEN1_SUPPLY + TOKEN1_MEAN_REVERT returns NO_ACTION', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN1_SUPPLY, Signal.TOKEN1_MEAN_REVERT);
  assert.strictEqual(action, Action.NO_ACTION);
})) passed++; else failed++;

// NEUTRAL actions
if (test('NEUTRAL + TOKEN0_BUY returns LONG_TOKEN0', () => {
  const action = positionStateMachine.determineAction(Position.NEUTRAL, Signal.TOKEN0_BUY);
  assert.strictEqual(action, Action.LONG_TOKEN0);
})) passed++; else failed++;

if (test('NEUTRAL + TOKEN1_BUY returns LONG_TOKEN1', () => {
  const action = positionStateMachine.determineAction(Position.NEUTRAL, Signal.TOKEN1_BUY);
  assert.strictEqual(action, Action.LONG_TOKEN1);
})) passed++; else failed++;

if (test('NEUTRAL + TOKEN0_MEAN_REVERT returns TOKEN0_SUPPLY', () => {
  const action = positionStateMachine.determineAction(Position.NEUTRAL, Signal.TOKEN0_MEAN_REVERT);
  assert.strictEqual(action, Action.TOKEN0_SUPPLY);
})) passed++; else failed++;

if (test('NEUTRAL + TOKEN1_MEAN_REVERT returns TOKEN1_SUPPLY', () => {
  const action = positionStateMachine.determineAction(Position.NEUTRAL, Signal.TOKEN1_MEAN_REVERT);
  assert.strictEqual(action, Action.TOKEN1_SUPPLY);
})) passed++; else failed++;

// TOKEN0 (leveraged) actions
if (test('TOKEN0 + TOKEN0_BUY returns LONG_TOKEN0', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN0, Signal.TOKEN0_BUY);
  assert.strictEqual(action, Action.LONG_TOKEN0);
})) passed++; else failed++;

if (test('TOKEN0 + TOKEN1_BUY returns CLOSE_LONG_TOKEN0', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN0, Signal.TOKEN1_BUY);
  assert.strictEqual(action, Action.CLOSE_LONG_TOKEN0);
})) passed++; else failed++;

if (test('TOKEN0 + TOKEN0_MEAN_REVERT returns CLOSE_LONG_TOKEN0', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN0, Signal.TOKEN0_MEAN_REVERT);
  assert.strictEqual(action, Action.CLOSE_LONG_TOKEN0);
})) passed++; else failed++;

if (test('TOKEN0 + TOKEN1_MEAN_REVERT returns NO_ACTION', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN0, Signal.TOKEN1_MEAN_REVERT);
  assert.strictEqual(action, Action.NO_ACTION);
})) passed++; else failed++;

// TOKEN0_FULLY_LEVERAGED actions
if (test('TOKEN0_FULLY_LEVERAGED + TOKEN0_BUY returns NO_ACTION (at max)', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN0_FULLY_LEVERAGED, Signal.TOKEN0_BUY);
  assert.strictEqual(action, Action.NO_ACTION);
})) passed++; else failed++;

if (test('TOKEN0_FULLY_LEVERAGED + TOKEN1_BUY returns CLOSE_LONG_TOKEN0', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN0_FULLY_LEVERAGED, Signal.TOKEN1_BUY);
  assert.strictEqual(action, Action.CLOSE_LONG_TOKEN0);
})) passed++; else failed++;

if (test('TOKEN0_FULLY_LEVERAGED + TOKEN0_MEAN_REVERT returns CLOSE_LONG_TOKEN0', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN0_FULLY_LEVERAGED, Signal.TOKEN0_MEAN_REVERT);
  assert.strictEqual(action, Action.CLOSE_LONG_TOKEN0);
})) passed++; else failed++;

// TOKEN1 (leveraged) actions
if (test('TOKEN1 + TOKEN0_BUY returns CLOSE_LONG_TOKEN1', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN1, Signal.TOKEN0_BUY);
  assert.strictEqual(action, Action.CLOSE_LONG_TOKEN1);
})) passed++; else failed++;

if (test('TOKEN1 + TOKEN1_BUY returns LONG_TOKEN1', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN1, Signal.TOKEN1_BUY);
  assert.strictEqual(action, Action.LONG_TOKEN1);
})) passed++; else failed++;

if (test('TOKEN1 + TOKEN1_MEAN_REVERT returns CLOSE_LONG_TOKEN1', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN1, Signal.TOKEN1_MEAN_REVERT);
  assert.strictEqual(action, Action.CLOSE_LONG_TOKEN1);
})) passed++; else failed++;

if (test('TOKEN1 + TOKEN0_MEAN_REVERT returns NO_ACTION', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN1, Signal.TOKEN0_MEAN_REVERT);
  assert.strictEqual(action, Action.NO_ACTION);
})) passed++; else failed++;

// TOKEN1_FULLY_LEVERAGED actions
if (test('TOKEN1_FULLY_LEVERAGED + TOKEN1_BUY returns NO_ACTION (at max)', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN1_FULLY_LEVERAGED, Signal.TOKEN1_BUY);
  assert.strictEqual(action, Action.NO_ACTION);
})) passed++; else failed++;

if (test('TOKEN1_FULLY_LEVERAGED + TOKEN0_BUY returns CLOSE_LONG_TOKEN1', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN1_FULLY_LEVERAGED, Signal.TOKEN0_BUY);
  assert.strictEqual(action, Action.CLOSE_LONG_TOKEN1);
})) passed++; else failed++;

if (test('TOKEN1_FULLY_LEVERAGED + TOKEN1_MEAN_REVERT returns CLOSE_LONG_TOKEN1', () => {
  const action = positionStateMachine.determineAction(Position.TOKEN1_FULLY_LEVERAGED, Signal.TOKEN1_MEAN_REVERT);
  assert.strictEqual(action, Action.CLOSE_LONG_TOKEN1);
})) passed++; else failed++;

// ========== Singleton Export Tests ==========
console.log('\n--- Singleton Export Tests ---');

if (test('positionStateMachine is a singleton instance', () => {
  assert.ok(positionStateMachine instanceof PositionStateMachine);
})) passed++; else failed++;

if (test('PositionStateMachine class can be instantiated', () => {
  const instance = new PositionStateMachine();
  assert.ok(instance instanceof PositionStateMachine);
})) passed++; else failed++;

// ========== Summary ==========
console.log();
console.log(`All tests completed: ${passed} passed, ${failed} failed`);

if (failed > 0) process.exit(1);
