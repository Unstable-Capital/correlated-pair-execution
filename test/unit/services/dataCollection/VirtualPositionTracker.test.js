/**
 * Unit tests for VirtualPositionTracker (flash loan mode).
 *
 * Run with: node test/unit/services/dataCollection/VirtualPositionTracker.test.js
 */

import assert from 'assert';
import { VirtualPositionTracker } from '../../../../services/dataCollection/VirtualPositionTracker.js';
import { Signal, Position, Action } from '../../../../services/constants.js';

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

console.log('VirtualPositionTracker Tests\n');

let passed = 0;
let failed = 0;

// ========== Initial State ==========
console.log('--- Initial State ---');

if (test('starts in NEUTRAL position for unknown key', () => {
  const tracker = new VirtualPositionTracker();
  const pos = tracker.getPosition(300000, 100);
  assert.strictEqual(pos.position, Position.NEUTRAL);
  assert.strictEqual(pos.lastSignal, null);
  assert.strictEqual(pos.lastSignalBlock, null);
})) passed++; else failed++;

// ========== Signal Processing ==========
console.log('\n--- Signal Processing ---');

if (test('TOKEN0_BUY from NEUTRAL triggers LONG_TOKEN0', () => {
  const tracker = new VirtualPositionTracker();
  const result = tracker.processSignal(300000, 100, Signal.TOKEN0_BUY, 1000);
  assert.strictEqual(result.triggered, true);
  assert.strictEqual(result.action, Action.LONG_TOKEN0);
  assert.strictEqual(result.previousPosition, Position.NEUTRAL);
  assert.strictEqual(result.newPosition, Position.TOKEN0);
})) passed++; else failed++;

if (test('TOKEN1_BUY from NEUTRAL triggers LONG_TOKEN1', () => {
  const tracker = new VirtualPositionTracker();
  const result = tracker.processSignal(300000, 100, Signal.TOKEN1_BUY, 1000);
  assert.strictEqual(result.triggered, true);
  assert.strictEqual(result.action, Action.LONG_TOKEN1);
  assert.strictEqual(result.previousPosition, Position.NEUTRAL);
  assert.strictEqual(result.newPosition, Position.TOKEN1);
})) passed++; else failed++;

if (test('TOKEN0_MEAN_REVERT from TOKEN0 triggers CLOSE_LONG_TOKEN0_AND_SUPPLY', () => {
  const tracker = new VirtualPositionTracker();
  tracker.processSignal(300000, 100, Signal.TOKEN0_BUY, 1000);
  const result = tracker.processSignal(300000, 100, Signal.TOKEN0_MEAN_REVERT, 1001);
  assert.strictEqual(result.triggered, true);
  assert.strictEqual(result.action, Action.CLOSE_LONG_TOKEN0_AND_SUPPLY);
  assert.strictEqual(result.previousPosition, Position.TOKEN0);
  assert.strictEqual(result.newPosition, Position.TOKEN0_SUPPLY);
})) passed++; else failed++;

if (test('TOKEN1_MEAN_REVERT from TOKEN1 triggers CLOSE_LONG_TOKEN1_AND_SUPPLY', () => {
  const tracker = new VirtualPositionTracker();
  tracker.processSignal(300000, 100, Signal.TOKEN1_BUY, 1000);
  const result = tracker.processSignal(300000, 100, Signal.TOKEN1_MEAN_REVERT, 1001);
  assert.strictEqual(result.triggered, true);
  assert.strictEqual(result.action, Action.CLOSE_LONG_TOKEN1_AND_SUPPLY);
  assert.strictEqual(result.previousPosition, Position.TOKEN1);
  assert.strictEqual(result.newPosition, Position.TOKEN1_SUPPLY);
})) passed++; else failed++;

// ========== No-action (duplicate signal in same zone) ==========
console.log('\n--- No-Action (Duplicate Signal) ---');

if (test('TOKEN0_BUY from TOKEN0 (already long) is not triggered (same virtual position)', () => {
  const tracker = new VirtualPositionTracker();
  tracker.processSignal(300000, 100, Signal.TOKEN0_BUY, 1000);
  const result = tracker.processSignal(300000, 100, Signal.TOKEN0_BUY, 1001);
  assert.strictEqual(result.triggered, false);
  assert.strictEqual(result.action, Action.LONG_TOKEN0);
  assert.strictEqual(result.previousPosition, Position.TOKEN0);
  assert.strictEqual(result.newPosition, Position.TOKEN0);
})) passed++; else failed++;

if (test('TOKEN1_BUY from TOKEN1 (already long) is not triggered (same virtual position)', () => {
  const tracker = new VirtualPositionTracker();
  tracker.processSignal(300000, 100, Signal.TOKEN1_BUY, 1000);
  const result = tracker.processSignal(300000, 100, Signal.TOKEN1_BUY, 1001);
  assert.strictEqual(result.triggered, false);
  assert.strictEqual(result.action, Action.LONG_TOKEN1);
})) passed++; else failed++;

if (test('TOKEN0_MEAN_REVERT from NEUTRAL triggers transition to TOKEN1_SUPPLY (flash loan)', () => {
  const tracker = new VirtualPositionTracker();
  const result = tracker.processSignal(300000, 100, Signal.TOKEN0_MEAN_REVERT, 1000);
  assert.strictEqual(result.triggered, true);
  assert.strictEqual(result.action, Action.TOKEN1_SUPPLY);
  assert.strictEqual(result.previousPosition, Position.NEUTRAL);
  assert.strictEqual(result.newPosition, Position.TOKEN1_SUPPLY);
})) passed++; else failed++;

if (test('repeated mean revert from TOKEN1_SUPPLY is not triggered (NO_ACTION)', () => {
  const tracker = new VirtualPositionTracker();
  // First: enter mean-revert zone (flash loan: NEUTRAL → TOKEN1_SUPPLY)
  tracker.processSignal(300000, 100, Signal.TOKEN0_MEAN_REVERT, 1000);
  // Second: same signal while in TOKEN1_SUPPLY → NO_ACTION
  const result = tracker.processSignal(300000, 100, Signal.TOKEN0_MEAN_REVERT, 1001);
  assert.strictEqual(result.triggered, false);
  assert.strictEqual(result.action, Action.NO_ACTION);
  assert.strictEqual(result.newPosition, Position.TOKEN1_SUPPLY);
})) passed++; else failed++;

if (test('TOKEN1_MEAN_REVERT from NEUTRAL triggers transition to TOKEN0_SUPPLY (flash loan)', () => {
  const tracker = new VirtualPositionTracker();
  const result = tracker.processSignal(300000, 100, Signal.TOKEN1_MEAN_REVERT, 1000);
  assert.strictEqual(result.triggered, true);
  assert.strictEqual(result.action, Action.TOKEN0_SUPPLY);
  assert.strictEqual(result.previousPosition, Position.NEUTRAL);
  assert.strictEqual(result.newPosition, Position.TOKEN0_SUPPLY);
})) passed++; else failed++;

// ========== Combined Actions (flash loan) ==========
console.log('\n--- Combined Actions (Flash Loan) ---');

if (test('TOKEN0_BUY from TOKEN0_SUPPLY triggers WITHDRAW_AND_LONG_TOKEN0', () => {
  const tracker = new VirtualPositionTracker();
  // Enter TOKEN0_SUPPLY via TOKEN1_MEAN_REVERT from NEUTRAL
  tracker.processSignal(300000, 100, Signal.TOKEN1_MEAN_REVERT, 1000);
  assert.strictEqual(tracker.getPosition(300000, 100).position, Position.TOKEN0_SUPPLY);
  // TOKEN0_BUY skips NEUTRAL and goes directly to TOKEN0
  const result = tracker.processSignal(300000, 100, Signal.TOKEN0_BUY, 1001);
  assert.strictEqual(result.triggered, true);
  assert.strictEqual(result.action, Action.WITHDRAW_AND_LONG_TOKEN0);
  assert.strictEqual(result.newPosition, Position.TOKEN0);
})) passed++; else failed++;

if (test('TOKEN1_BUY from TOKEN0_SUPPLY triggers WITHDRAW_AND_LONG_TOKEN1', () => {
  const tracker = new VirtualPositionTracker();
  // Enter TOKEN0_SUPPLY via TOKEN1_MEAN_REVERT from NEUTRAL
  tracker.processSignal(300000, 100, Signal.TOKEN1_MEAN_REVERT, 1000);
  // TOKEN1_BUY skips NEUTRAL and goes directly to TOKEN1
  const result = tracker.processSignal(300000, 100, Signal.TOKEN1_BUY, 1001);
  assert.strictEqual(result.triggered, true);
  assert.strictEqual(result.action, Action.WITHDRAW_AND_LONG_TOKEN1);
  assert.strictEqual(result.newPosition, Position.TOKEN1);
})) passed++; else failed++;

// ========== Independent Keys ==========
console.log('\n--- Independent Keys ---');

if (test('different BPS values track independent positions', () => {
  const tracker = new VirtualPositionTracker();
  tracker.processSignal(300000, 100, Signal.TOKEN0_BUY, 1000);
  const pos100 = tracker.getPosition(300000, 100);
  const pos200 = tracker.getPosition(300000, 200);
  assert.strictEqual(pos100.position, Position.TOKEN0);
  assert.strictEqual(pos200.position, Position.NEUTRAL);
})) passed++; else failed++;

if (test('different windowBlocks values track independent positions', () => {
  const tracker = new VirtualPositionTracker();
  tracker.processSignal(300000, 100, Signal.TOKEN0_BUY, 1000);
  const pos300k = tracker.getPosition(300000, 100);
  const pos600k = tracker.getPosition(600000, 100);
  assert.strictEqual(pos300k.position, Position.TOKEN0);
  assert.strictEqual(pos600k.position, Position.NEUTRAL);
})) passed++; else failed++;

// ========== State Tracking ==========
console.log('\n--- State Tracking ---');

if (test('tracks lastSignal and lastSignalBlock after trigger', () => {
  const tracker = new VirtualPositionTracker();
  tracker.processSignal(300000, 100, Signal.TOKEN0_BUY, 12345);
  const pos = tracker.getPosition(300000, 100);
  assert.strictEqual(pos.lastSignal, Signal.TOKEN0_BUY);
  assert.strictEqual(pos.lastSignalBlock, 12345);
})) passed++; else failed++;

if (test('does not update lastSignal when virtual position unchanged', () => {
  const tracker = new VirtualPositionTracker();
  tracker.processSignal(300000, 100, Signal.TOKEN0_BUY, 1000);
  tracker.processSignal(300000, 100, Signal.TOKEN0_BUY, 2000);
  const pos = tracker.getPosition(300000, 100);
  assert.strictEqual(pos.lastSignalBlock, 1000);
})) passed++; else failed++;

// ========== Reset ==========
console.log('\n--- Reset ---');

if (test('reset clears all positions', () => {
  const tracker = new VirtualPositionTracker();
  tracker.processSignal(300000, 100, Signal.TOKEN0_BUY, 1000);
  tracker.processSignal(600000, 200, Signal.TOKEN1_BUY, 1000);
  tracker.reset();
  assert.strictEqual(tracker.getPosition(300000, 100).position, Position.NEUTRAL);
  assert.strictEqual(tracker.getPosition(600000, 200).position, Position.NEUTRAL);
})) passed++; else failed++;

// ========== Full Cycle (flash loan) ==========
console.log('\n--- Full Cycle ---');

if (test('full round trip: NEUTRAL → TOKEN0 → TOKEN0_SUPPLY → TOKEN1 → TOKEN1_SUPPLY', () => {
  const tracker = new VirtualPositionTracker();

  const r1 = tracker.processSignal(300000, 100, Signal.TOKEN0_BUY, 1000);
  assert.strictEqual(r1.triggered, true);
  assert.strictEqual(r1.newPosition, Position.TOKEN0);

  // Mean revert goes to SUPPLY (not NEUTRAL) in flash loan mode
  const r2 = tracker.processSignal(300000, 100, Signal.TOKEN0_MEAN_REVERT, 1001);
  assert.strictEqual(r2.triggered, true);
  assert.strictEqual(r2.newPosition, Position.TOKEN0_SUPPLY);

  // TOKEN1_BUY from SUPPLY skips NEUTRAL via WITHDRAW_AND_LONG
  const r3 = tracker.processSignal(300000, 100, Signal.TOKEN1_BUY, 1002);
  assert.strictEqual(r3.triggered, true);
  assert.strictEqual(r3.action, Action.WITHDRAW_AND_LONG_TOKEN1);
  assert.strictEqual(r3.newPosition, Position.TOKEN1);

  const r4 = tracker.processSignal(300000, 100, Signal.TOKEN1_MEAN_REVERT, 1003);
  assert.strictEqual(r4.triggered, true);
  assert.strictEqual(r4.action, Action.CLOSE_LONG_TOKEN1_AND_SUPPLY);
  assert.strictEqual(r4.newPosition, Position.TOKEN1_SUPPLY);
})) passed++; else failed++;

// ========== Summary ==========
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
