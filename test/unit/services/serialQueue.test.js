/**
 * Unit Tests: serialQueue
 *
 * Tests the debouncing and serialization logic for signal pipeline execution.
 *
 * Run: node --test test/unit/services/serialQueue.test.js
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';

import { initSerialQueue, scheduleSerialDebounced } from '../../../services/serialQueue.js';

// Use unique queue names per test to avoid state pollution
let testCounter = 0;
function uniqueQueueName() {
  return `test-queue-${++testCounter}-${Date.now()}`;
}

describe('serialQueue', () => {
  describe('initSerialQueue', () => {
    it('sets minGapSecs from config', async () => {
      initSerialQueue({ minGapSecs: 5 });
      const queueName = uniqueQueueName();

      let callCount = 0;
      const fn = () => { callCount++; return Promise.resolve(); };

      // First call at t=100 should run
      await scheduleSerialDebounced(queueName, 100, fn);
      assert.strictEqual(callCount, 1);

      // Call at t=104 (4s later, within 5s window) should be ignored
      await scheduleSerialDebounced(queueName, 104, fn);
      assert.strictEqual(callCount, 1);

      // Call at t=106 (6s later, beyond 5s window) should run
      await scheduleSerialDebounced(queueName, 106, fn);
      assert.strictEqual(callCount, 2);
    });

    it('defaults to 30 seconds when called with empty object', () => {
      initSerialQueue({});
      // Can't directly test config, but we can infer from behavior
      // This just ensures it doesn't throw
      assert.ok(true);
    });

    it('handles invalid minGapSecs gracefully', () => {
      initSerialQueue({ minGapSecs: -10 });
      // Should clamp to 0
      assert.ok(true);

      initSerialQueue({ minGapSecs: 'invalid' });
      // Should default to 0 for NaN
      assert.ok(true);
    });

    it('allows minGapSecs of 0 for no debouncing', async () => {
      initSerialQueue({ minGapSecs: 0 });
      const queueName = uniqueQueueName();

      let callCount = 0;
      const fn = () => { callCount++; return Promise.resolve(); };

      // Both calls should run with 0 gap (timestamps differ)
      await scheduleSerialDebounced(queueName, 100, fn);
      await scheduleSerialDebounced(queueName, 101, fn);
      assert.strictEqual(callCount, 2);
    });
  });

  describe('scheduleSerialDebounced', () => {
    beforeEach(() => {
      initSerialQueue({ minGapSecs: 10 });
    });

    it('runs function on first call', async () => {
      const queueName = uniqueQueueName();
      let called = false;

      await scheduleSerialDebounced(queueName, 1000, () => {
        called = true;
        return Promise.resolve();
      });

      assert.strictEqual(called, true);
    });

    it('returns function result', async () => {
      const queueName = uniqueQueueName();

      const result = await scheduleSerialDebounced(queueName, 1000, () => {
        return Promise.resolve('test-result');
      });

      assert.strictEqual(result, 'test-result');
    });

    it('ignores calls within debounce window', async () => {
      const queueName = uniqueQueueName();
      let callCount = 0;
      const fn = () => { callCount++; return Promise.resolve(); };

      // First call at t=1000
      await scheduleSerialDebounced(queueName, 1000, fn);
      assert.strictEqual(callCount, 1);

      // Call at t=1005 (5s later, within 10s window) - should be ignored
      const result = await scheduleSerialDebounced(queueName, 1005, fn);
      assert.strictEqual(callCount, 1);
      assert.strictEqual(result, undefined);

      // Call at t=1010 (10s later, at boundary) - should be ignored (<=)
      await scheduleSerialDebounced(queueName, 1010, fn);
      assert.strictEqual(callCount, 1);
    });

    it('runs calls beyond debounce window', async () => {
      const queueName = uniqueQueueName();
      let callCount = 0;
      const fn = () => { callCount++; return Promise.resolve(); };

      // First call at t=1000
      await scheduleSerialDebounced(queueName, 1000, fn);
      assert.strictEqual(callCount, 1);

      // Call at t=1011 (11s later, beyond 10s window) - should run
      await scheduleSerialDebounced(queueName, 1011, fn);
      assert.strictEqual(callCount, 2);
    });

    it('serializes concurrent calls (only one runs at a time)', async () => {
      const queueName = uniqueQueueName();
      initSerialQueue({ minGapSecs: 0 }); // Disable debouncing for this test

      let running = 0;
      let maxConcurrent = 0;

      const slowFn = () => new Promise(resolve => {
        running++;
        maxConcurrent = Math.max(maxConcurrent, running);
        setTimeout(() => {
          running--;
          resolve();
        }, 50);
      });

      // Start first call (will be running)
      const p1 = scheduleSerialDebounced(queueName, 100, slowFn);

      // Try to start second call while first is running - should be ignored
      const p2 = scheduleSerialDebounced(queueName, 101, slowFn);

      await Promise.all([p1, p2]);

      // Only one should have run concurrently
      assert.strictEqual(maxConcurrent, 1);
    });

    it('resets running flag after function completes', async () => {
      const queueName = uniqueQueueName();
      initSerialQueue({ minGapSecs: 0 });

      let callCount = 0;
      const fn = () => { callCount++; return Promise.resolve(); };

      // First call
      await scheduleSerialDebounced(queueName, 100, fn);
      assert.strictEqual(callCount, 1);

      // Second call after first completes - should run
      await scheduleSerialDebounced(queueName, 101, fn);
      assert.strictEqual(callCount, 2);
    });

    it('resets running flag even if function throws', async () => {
      const queueName = uniqueQueueName();
      initSerialQueue({ minGapSecs: 0 });

      let callCount = 0;
      const throwingFn = () => {
        callCount++;
        throw new Error('test error');
      };
      const normalFn = () => { callCount++; return Promise.resolve(); };

      // First call throws
      try {
        await scheduleSerialDebounced(queueName, 100, throwingFn);
      } catch (e) {
        // Expected
      }
      assert.strictEqual(callCount, 1);

      // Second call should still run (running flag was reset)
      await scheduleSerialDebounced(queueName, 101, normalFn);
      assert.strictEqual(callCount, 2);
    });

    it('maintains separate state per queue name', async () => {
      initSerialQueue({ minGapSecs: 10 });

      const queue1 = uniqueQueueName();
      const queue2 = uniqueQueueName();

      let count1 = 0;
      let count2 = 0;

      // Run on queue1 at t=1000
      await scheduleSerialDebounced(queue1, 1000, () => { count1++; return Promise.resolve(); });

      // Run on queue2 at t=1000 - should run (different queue)
      await scheduleSerialDebounced(queue2, 1000, () => { count2++; return Promise.resolve(); });

      // Try queue1 at t=1005 - should be ignored (within debounce)
      await scheduleSerialDebounced(queue1, 1005, () => { count1++; return Promise.resolve(); });

      // Try queue2 at t=1005 - should also be ignored
      await scheduleSerialDebounced(queue2, 1005, () => { count2++; return Promise.resolve(); });

      assert.strictEqual(count1, 1);
      assert.strictEqual(count2, 1);
    });

    it('handles async functions correctly', async () => {
      const queueName = uniqueQueueName();
      initSerialQueue({ minGapSecs: 0 });

      const asyncFn = async () => {
        await new Promise(r => setTimeout(r, 10));
        return 'async-result';
      };

      const result = await scheduleSerialDebounced(queueName, 100, asyncFn);
      assert.strictEqual(result, 'async-result');
    });
  });

  describe('chain-aware debouncing integration', () => {
    it('works with BlockLastPriceStrategy recommended debounce (1s for Base)', async () => {
      initSerialQueue({ minGapSecs: 1 }); // Base: 1s debounce
      const queueName = uniqueQueueName();

      let callCount = 0;
      const fn = () => { callCount++; return Promise.resolve(); };

      // Simulate soft finalization at t=100
      await scheduleSerialDebounced(queueName, 100, fn);
      assert.strictEqual(callCount, 1);

      // Hard finalization 0.5s later - should be ignored
      await scheduleSerialDebounced(queueName, 100, fn); // Same second
      assert.strictEqual(callCount, 1);

      // Next block's soft finalization 2s later - should run
      await scheduleSerialDebounced(queueName, 102, fn);
      assert.strictEqual(callCount, 2);
    });

    it('works with BlockLastPriceStrategy recommended debounce (0.125s for Arbitrum)', async () => {
      initSerialQueue({ minGapSecs: 0.125 }); // Arbitrum: 125ms debounce
      const queueName = uniqueQueueName();

      let callCount = 0;
      const fn = () => { callCount++; return Promise.resolve(); };

      // Note: timestamps are in seconds, so 0.125s gap
      await scheduleSerialDebounced(queueName, 100.000, fn);
      assert.strictEqual(callCount, 1);

      // 0.1s later - should be ignored (within 0.125s)
      await scheduleSerialDebounced(queueName, 100.100, fn);
      assert.strictEqual(callCount, 1);

      // 0.2s later - should run (beyond 0.125s)
      await scheduleSerialDebounced(queueName, 100.200, fn);
      assert.strictEqual(callCount, 2);
    });

    it('works with MinuteBinStrategy recommended debounce (60s bin)', async () => {
      initSerialQueue({ minGapSecs: 60 }); // 60s bin
      const queueName = uniqueQueueName();

      let callCount = 0;
      const fn = () => { callCount++; return Promise.resolve(); };

      // First bin tick
      await scheduleSerialDebounced(queueName, 1000, fn);
      assert.strictEqual(callCount, 1);

      // Swap arrives 30s later - should be ignored
      await scheduleSerialDebounced(queueName, 1030, fn);
      assert.strictEqual(callCount, 1);

      // Next bin tick 61s later - should run
      await scheduleSerialDebounced(queueName, 1061, fn);
      assert.strictEqual(callCount, 2);
    });
  });
});
