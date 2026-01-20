/**
 * Unit Tests: retry.js
 *
 * Tests the retry utility with exponential backoff.
 *
 * Run: node --test test/unit/services/retry.test.js
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';

import { sleep, retry } from '../../../services/retry.js';

describe('sleep', () => {
  it('resolves after specified delay', async () => {
    const start = Date.now();
    await sleep(50);
    const elapsed = Date.now() - start;
    // Allow some tolerance for timing
    assert.ok(elapsed >= 45, `Expected >= 45ms, got ${elapsed}ms`);
    assert.ok(elapsed < 100, `Expected < 100ms, got ${elapsed}ms`);
  });

  it('resolves immediately for 0ms', async () => {
    const start = Date.now();
    await sleep(0);
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 20, `Expected < 20ms, got ${elapsed}ms`);
  });

  it('resolves immediately for negative values', async () => {
    const start = Date.now();
    await sleep(-100);
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 20, `Expected < 20ms, got ${elapsed}ms`);
  });

  it('resolves immediately for undefined', async () => {
    const start = Date.now();
    await sleep(undefined);
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 20, `Expected < 20ms, got ${elapsed}ms`);
  });
});

describe('retry', () => {
  describe('parameter validation', () => {
    it('throws TypeError if fn is not a function', async () => {
      await assert.rejects(
        () => retry('not a function'),
        { name: 'TypeError', message: /fn must be a function/ }
      );
    });

    it('throws TypeError if retries is not an integer', async () => {
      await assert.rejects(
        () => retry(() => {}, { retries: 1.5 }),
        { name: 'TypeError', message: /retries must be an integer/ }
      );
    });

    it('throws TypeError if retries is less than 1', async () => {
      await assert.rejects(
        () => retry(() => {}, { retries: 0 }),
        { name: 'TypeError', message: /retries must be an integer >= 1/ }
      );
    });

    it('throws TypeError for negative retries', async () => {
      await assert.rejects(
        () => retry(() => {}, { retries: -1 }),
        { name: 'TypeError', message: /retries must be an integer >= 1/ }
      );
    });
  });

  describe('successful execution', () => {
    it('returns result on first successful call', async () => {
      const result = await retry(() => Promise.resolve('success'));
      assert.strictEqual(result, 'success');
    });

    it('returns result from sync function', async () => {
      const result = await retry(() => 'sync result');
      assert.strictEqual(result, 'sync result');
    });

    it('calls function only once if successful', async () => {
      let callCount = 0;
      await retry(() => {
        callCount++;
        return Promise.resolve('done');
      });
      assert.strictEqual(callCount, 1);
    });
  });

  describe('retry behavior', () => {
    it('retries specified number of times before failing', async () => {
      let callCount = 0;
      await assert.rejects(
        () => retry(() => {
          callCount++;
          throw new Error('always fails');
        }, { retries: 3, delayMs: 0 }),
        { message: 'always fails' }
      );
      assert.strictEqual(callCount, 3);
    });

    it('succeeds on second attempt', async () => {
      let callCount = 0;
      const result = await retry(() => {
        callCount++;
        if (callCount === 1) throw new Error('first fails');
        return 'success on second';
      }, { retries: 3, delayMs: 0 });

      assert.strictEqual(result, 'success on second');
      assert.strictEqual(callCount, 2);
    });

    it('succeeds on last attempt', async () => {
      let callCount = 0;
      const result = await retry(() => {
        callCount++;
        if (callCount < 3) throw new Error('failing');
        return 'finally works';
      }, { retries: 3, delayMs: 0 });

      assert.strictEqual(result, 'finally works');
      assert.strictEqual(callCount, 3);
    });

    it('throws error from last failed attempt', async () => {
      let callCount = 0;
      await assert.rejects(
        () => retry(() => {
          callCount++;
          throw new Error(`attempt ${callCount}`);
        }, { retries: 3, delayMs: 0 }),
        { message: 'attempt 3' }
      );
    });
  });

  describe('delay and backoff', () => {
    it('applies delay between retries', async () => {
      let callCount = 0;
      const start = Date.now();

      await assert.rejects(
        () => retry(() => {
          callCount++;
          throw new Error('fail');
        }, { retries: 3, delayMs: 50, factor: 1 })
      );

      const elapsed = Date.now() - start;
      // 2 delays of 50ms each (between 3 attempts)
      assert.ok(elapsed >= 90, `Expected >= 90ms, got ${elapsed}ms`);
    });

    it('applies exponential backoff with factor', async () => {
      let callCount = 0;
      const start = Date.now();

      await assert.rejects(
        () => retry(() => {
          callCount++;
          throw new Error('fail');
        }, { retries: 4, delayMs: 20, factor: 2 })
      );

      const elapsed = Date.now() - start;
      // Delays: 20ms, 40ms, 80ms = 140ms total
      assert.ok(elapsed >= 130, `Expected >= 130ms, got ${elapsed}ms`);
      assert.ok(elapsed < 250, `Expected < 250ms, got ${elapsed}ms`);
    });

    it('handles factor of 1 (no backoff)', async () => {
      let callCount = 0;
      const start = Date.now();

      await assert.rejects(
        () => retry(() => {
          callCount++;
          throw new Error('fail');
        }, { retries: 3, delayMs: 30, factor: 1 })
      );

      const elapsed = Date.now() - start;
      // 2 delays of 30ms each
      assert.ok(elapsed >= 55, `Expected >= 55ms, got ${elapsed}ms`);
      assert.ok(elapsed < 120, `Expected < 120ms, got ${elapsed}ms`);
    });

    it('handles zero delay', async () => {
      let callCount = 0;
      const start = Date.now();

      await assert.rejects(
        () => retry(() => {
          callCount++;
          throw new Error('fail');
        }, { retries: 5, delayMs: 0 })
      );

      const elapsed = Date.now() - start;
      assert.ok(elapsed < 50, `Expected < 50ms, got ${elapsed}ms`);
      assert.strictEqual(callCount, 5);
    });
  });

  describe('onRetry callback', () => {
    it('calls onRetry after each failed attempt', async () => {
      const retryAttempts = [];

      await assert.rejects(
        () => retry(() => {
          throw new Error('fail');
        }, {
          retries: 3,
          delayMs: 0,
          onRetry: (err, attempt) => {
            retryAttempts.push({ error: err.message, attempt });
          }
        })
      );

      // onRetry is called after attempt 1 and 2 (not after final attempt 3)
      assert.strictEqual(retryAttempts.length, 2);
      assert.deepStrictEqual(retryAttempts, [
        { error: 'fail', attempt: 1 },
        { error: 'fail', attempt: 2 },
      ]);
    });

    it('supports async onRetry callback', async () => {
      const retryAttempts = [];

      await assert.rejects(
        () => retry(() => {
          throw new Error('fail');
        }, {
          retries: 2,
          delayMs: 0,
          onRetry: async (err, attempt) => {
            await sleep(10);
            retryAttempts.push(attempt);
          }
        })
      );

      assert.deepStrictEqual(retryAttempts, [1]);
    });

    it('ignores errors in onRetry callback', async () => {
      let callCount = 0;

      await assert.rejects(
        () => retry(() => {
          callCount++;
          throw new Error('main error');
        }, {
          retries: 3,
          delayMs: 0,
          onRetry: () => {
            throw new Error('onRetry error');
          }
        })
      );

      // Should still retry despite onRetry throwing
      assert.strictEqual(callCount, 3);
    });

    it('does not call onRetry on success', async () => {
      let onRetryCalled = false;

      await retry(() => Promise.resolve('success'), {
        retries: 3,
        delayMs: 0,
        onRetry: () => { onRetryCalled = true; }
      });

      assert.strictEqual(onRetryCalled, false);
    });
  });

  describe('label option', () => {
    it('generates default onRetry logging when label is provided', async () => {
      const logs = [];
      const originalError = console.error;
      console.error = (...args) => logs.push(args);

      try {
        await assert.rejects(
          () => retry(() => {
            throw new Error('test error');
          }, {
            retries: 3,
            delayMs: 0,
            label: '[TestModule] someCall'
          })
        );

        // Should have 2 log entries (after attempt 1 and 2)
        assert.strictEqual(logs.length, 2);
        assert.ok(logs[0][0].includes('[TestModule] someCall retry 1:'));
        assert.ok(logs[1][0].includes('[TestModule] someCall retry 2:'));
      } finally {
        console.error = originalError;
      }
    });

    it('logs error message in label-generated callback', async () => {
      const logs = [];
      const originalError = console.error;
      console.error = (...args) => logs.push(args);

      try {
        await assert.rejects(
          () => retry(() => {
            throw new Error('specific error message');
          }, {
            retries: 2,
            delayMs: 0,
            label: '[Module] call'
          })
        );

        assert.strictEqual(logs.length, 1);
        assert.strictEqual(logs[0][1], 'specific error message');
      } finally {
        console.error = originalError;
      }
    });

    it('onRetry takes precedence over label', async () => {
      const logs = [];
      const onRetryLogs = [];
      const originalError = console.error;
      console.error = (...args) => logs.push(args);

      try {
        await assert.rejects(
          () => retry(() => {
            throw new Error('fail');
          }, {
            retries: 2,
            delayMs: 0,
            label: '[Module] call',
            onRetry: (err, attempt) => onRetryLogs.push({ attempt })
          })
        );

        // onRetry should be called, not the label-generated logger
        assert.strictEqual(onRetryLogs.length, 1);
        assert.strictEqual(logs.length, 0);
      } finally {
        console.error = originalError;
      }
    });

    it('does not log when neither label nor onRetry provided', async () => {
      const logs = [];
      const originalError = console.error;
      console.error = (...args) => logs.push(args);

      try {
        await assert.rejects(
          () => retry(() => {
            throw new Error('fail');
          }, {
            retries: 2,
            delayMs: 0
          })
        );

        assert.strictEqual(logs.length, 0);
      } finally {
        console.error = originalError;
      }
    });

    it('supports dynamic label with template literals', async () => {
      const logs = [];
      const originalError = console.error;
      console.error = (...args) => logs.push(args);

      const workerId = 3;
      const skip = 100;

      try {
        await assert.rejects(
          () => retry(() => {
            throw new Error('network error');
          }, {
            retries: 2,
            delayMs: 0,
            label: `[Worker ${workerId}] skip=${skip}`
          })
        );

        assert.strictEqual(logs.length, 1);
        assert.ok(logs[0][0].includes('[Worker 3] skip=100 retry 1:'));
      } finally {
        console.error = originalError;
      }
    });
  });

  describe('edge cases', () => {
    it('handles retries = 1 (no retries, just one attempt)', async () => {
      let callCount = 0;
      await assert.rejects(
        () => retry(() => {
          callCount++;
          throw new Error('fail');
        }, { retries: 1 })
      );
      assert.strictEqual(callCount, 1);
    });

    it('uses default options when not provided', async () => {
      let callCount = 0;
      await assert.rejects(
        () => retry(() => {
          callCount++;
          throw new Error('fail');
        })
      );
      // Default is 3 retries
      assert.strictEqual(callCount, 3);
    });

    it('handles invalid factor gracefully', async () => {
      let callCount = 0;
      await assert.rejects(
        () => retry(() => {
          callCount++;
          throw new Error('fail');
        }, { retries: 2, delayMs: 10, factor: 'invalid' })
      );
      assert.strictEqual(callCount, 2);
    });

    it('handles negative delayMs as 0', async () => {
      const start = Date.now();
      await assert.rejects(
        () => retry(() => { throw new Error('fail'); }, { retries: 3, delayMs: -100 })
      );
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 50, `Expected < 50ms, got ${elapsed}ms`);
    });
  });
});
