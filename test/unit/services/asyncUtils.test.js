import { describe, it, beforeEach, mock } from 'node:test';
import assert from 'node:assert';
import {
  runParallel,
  runParallelWithCritical,
  runParallelWithRetry,
} from '../../../services/asyncUtils.js';

describe('asyncUtils', () => {
  describe('runParallel', () => {
    it('should run all operations and collect results', async () => {
      const operations = [
        { name: 'op1', fn: async () => 'result1' },
        { name: 'op2', fn: async () => 'result2' },
        { name: 'op3', fn: async () => 'result3' },
      ];

      const { values, errors, allSucceeded, allFailed, fulfilled, rejected } =
        await runParallel(operations, { logErrors: false });

      assert.strictEqual(allSucceeded, true);
      assert.strictEqual(allFailed, false);
      assert.strictEqual(fulfilled.length, 3);
      assert.strictEqual(rejected.length, 0);
      assert.deepStrictEqual(values, {
        op1: 'result1',
        op2: 'result2',
        op3: 'result3',
      });
      assert.deepStrictEqual(errors, {});
    });

    it('should handle mixed success and failure', async () => {
      const operations = [
        { name: 'success1', fn: async () => 'value1' },
        { name: 'fail1', fn: async () => { throw new Error('error1'); } },
        { name: 'success2', fn: async () => 'value2' },
        { name: 'fail2', fn: async () => { throw new Error('error2'); } },
      ];

      const { values, errors, allSucceeded, allFailed, fulfilled, rejected } =
        await runParallel(operations, { logErrors: false });

      assert.strictEqual(allSucceeded, false);
      assert.strictEqual(allFailed, false);
      assert.strictEqual(fulfilled.length, 2);
      assert.strictEqual(rejected.length, 2);
      assert.deepStrictEqual(values, {
        success1: 'value1',
        success2: 'value2',
      });
      assert.strictEqual(errors.fail1.message, 'error1');
      assert.strictEqual(errors.fail2.message, 'error2');
    });

    it('should handle all failures', async () => {
      const operations = [
        { name: 'fail1', fn: async () => { throw new Error('e1'); } },
        { name: 'fail2', fn: async () => { throw new Error('e2'); } },
      ];

      const { allSucceeded, allFailed, fulfilled, rejected } =
        await runParallel(operations, { logErrors: false });

      assert.strictEqual(allSucceeded, false);
      assert.strictEqual(allFailed, true);
      assert.strictEqual(fulfilled.length, 0);
      assert.strictEqual(rejected.length, 2);
    });

    it('should handle empty operations', async () => {
      const { values, errors, allSucceeded, allFailed, fulfilled, rejected } =
        await runParallel([], { logErrors: false });

      assert.strictEqual(allSucceeded, true);
      assert.strictEqual(allFailed, true); // No successes when empty
      assert.strictEqual(fulfilled.length, 0);
      assert.strictEqual(rejected.length, 0);
    });

    it('should run operations in parallel', async () => {
      const startTimes = [];
      const endTimes = [];

      const operations = [
        {
          name: 'op1',
          fn: async () => {
            startTimes.push(Date.now());
            await new Promise(r => setTimeout(r, 50));
            endTimes.push(Date.now());
            return 'op1';
          },
        },
        {
          name: 'op2',
          fn: async () => {
            startTimes.push(Date.now());
            await new Promise(r => setTimeout(r, 50));
            endTimes.push(Date.now());
            return 'op2';
          },
        },
      ];

      await runParallel(operations, { logErrors: false });

      // Both should start almost simultaneously (within 10ms)
      const startDiff = Math.abs(startTimes[0] - startTimes[1]);
      assert.ok(startDiff < 20, `Operations should start in parallel, diff was ${startDiff}ms`);
    });
  });

  describe('runParallelWithCritical', () => {
    it('should throw when critical operation fails', async () => {
      const critical = [
        { name: 'critical1', fn: async () => { throw new Error('critical failure'); } },
      ];
      const optional = [
        { name: 'optional1', fn: async () => 'optional result' },
      ];

      await assert.rejects(
        async () => runParallelWithCritical({ critical, optional, context: 'Test' }),
        (err) => {
          assert.ok(err.message.includes('Critical operation(s) failed: critical1'));
          assert.ok(err.message.includes('critical failure'));
          return true;
        }
      );
    });

    it('should succeed when only optional fails', async () => {
      const critical = [
        { name: 'critical1', fn: async () => 'critical result' },
      ];
      const optional = [
        { name: 'optional1', fn: async () => { throw new Error('optional failure'); } },
      ];

      const { values, partialErrors } = await runParallelWithCritical({
        critical,
        optional,
        context: 'Test',
      });

      assert.deepStrictEqual(values, { critical1: 'critical result' });
      assert.strictEqual(partialErrors.optional1.message, 'optional failure');
    });

    it('should return all values when all succeed', async () => {
      const critical = [
        { name: 'c1', fn: async () => 'cv1' },
        { name: 'c2', fn: async () => 'cv2' },
      ];
      const optional = [
        { name: 'o1', fn: async () => 'ov1' },
      ];

      const { values, partialErrors } = await runParallelWithCritical({
        critical,
        optional,
        context: 'Test',
      });

      assert.deepStrictEqual(values, { c1: 'cv1', c2: 'cv2', o1: 'ov1' });
      assert.deepStrictEqual(partialErrors, {});
    });
  });

  describe('runParallelWithRetry', () => {
    it('should retry failed operations', async () => {
      let callCount = 0;

      const operations = [
        {
          name: 'flakyOp',
          fn: async () => {
            callCount++;
            if (callCount < 2) {
              throw new Error('transient error');
            }
            return 'success after retry';
          },
        },
      ];

      const { values, allSucceeded } = await runParallelWithRetry(operations, {
        maxRetries: 2,
        retryDelayMs: 10,
        context: 'Test',
      });

      assert.strictEqual(allSucceeded, true);
      assert.strictEqual(values.flakyOp, 'success after retry');
      assert.strictEqual(callCount, 2);
    });

    it('should stop retrying after maxRetries', async () => {
      let callCount = 0;

      const operations = [
        {
          name: 'alwaysFails',
          fn: async () => {
            callCount++;
            throw new Error('permanent error');
          },
        },
      ];

      const { allSucceeded, errors } = await runParallelWithRetry(operations, {
        maxRetries: 2,
        retryDelayMs: 10,
        context: 'Test',
      });

      assert.strictEqual(allSucceeded, false);
      assert.strictEqual(errors.alwaysFails.message, 'permanent error');
      // Initial + 2 retries = 3 calls
      assert.strictEqual(callCount, 3);
    });

    it('should preserve successful results across retries', async () => {
      let flakyCallCount = 0;

      const operations = [
        { name: 'stable', fn: async () => 'stable result' },
        {
          name: 'flaky',
          fn: async () => {
            flakyCallCount++;
            if (flakyCallCount < 2) {
              throw new Error('transient');
            }
            return 'flaky result';
          },
        },
      ];

      const { values, allSucceeded } = await runParallelWithRetry(operations, {
        maxRetries: 2,
        retryDelayMs: 10,
        context: 'Test',
      });

      assert.strictEqual(allSucceeded, true);
      assert.strictEqual(values.stable, 'stable result');
      assert.strictEqual(values.flaky, 'flaky result');
    });
  });
});
