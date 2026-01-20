/**
 * Unit Tests: rateLimiter.js
 *
 * Tests the queue-based RPC rate limiter.
 *
 * Run: node --test test/unit/services/rateLimiter.test.js
 */

import { createFixtureToken } from '../../fixtures/disposable.js';
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';

import {
  initRateLimiter,
  queueNameFromUrl,
  setQueueLimit,
  wrapProviderSend,
} from '../../../services/rateLimiter.js';

describe('queueNameFromUrl', () => {
  describe('Alchemy URLs', () => {
    it('extracts API key from /v2/ path', () => {
      const mockToken = createFixtureToken();
      const url = `https://rpc.example.invalid/v2/${mockToken}`;
      assert.strictEqual(queueNameFromUrl(url), `v2:${mockToken}`);
    });

    it('handles trailing path after key', () => {
      const mockToken = createFixtureToken();
      const url = `https://rpc.example.invalid/v2/${mockToken}/extra/path`;
      assert.strictEqual(queueNameFromUrl(url), `v2:${mockToken}`);
    });
  });

  describe('Infura URLs', () => {
    it('extracts API key from /v3/ path', () => {
      const mockToken = createFixtureToken();
      const url = `https://rpc.example.invalid/v3/${mockToken}`;
      assert.strictEqual(queueNameFromUrl(url), `v3:${mockToken}`);
    });
  });

  describe('Query parameter API keys', () => {
    it('extracts apikey query param', () => {
      const mockToken = createFixtureToken();
      const url = `https://rpc.example.invalid/rpc?apikey=${mockToken}`;
      assert.strictEqual(queueNameFromUrl(url), `q:${mockToken}`);
    });

    it('extracts api_key query param', () => {
      const mockToken = createFixtureToken();
      const url = `https://rpc.example.invalid/rpc?api_key=${mockToken}`;
      assert.strictEqual(queueNameFromUrl(url), `q:${mockToken}`);
    });

    it('extracts key query param', () => {
      const mockToken = createFixtureToken();
      const url = `https://rpc.example.invalid/rpc?key=${mockToken}`;
      assert.strictEqual(queueNameFromUrl(url), `q:${mockToken}`);
    });
  });

  describe('fallback behavior', () => {
    it('returns default for URLs without identifiable key', () => {
      const url = 'https://rpc.example.com/eth';
      assert.strictEqual(queueNameFromUrl(url), 'default');
    });

    it('returns default for invalid URLs', () => {
      assert.strictEqual(queueNameFromUrl('not a url'), 'default');
    });

    it('returns default for empty string', () => {
      assert.strictEqual(queueNameFromUrl(''), 'default');
    });

    it('returns default for null', () => {
      assert.strictEqual(queueNameFromUrl(null), 'default');
    });

    it('returns default for undefined', () => {
      assert.strictEqual(queueNameFromUrl(undefined), 'default');
    });
  });
});

describe('initRateLimiter', () => {
  it('accepts valid configuration', () => {
    // Should not throw
    initRateLimiter({ periodMs: 2000, maxInPeriod: 10 });
  });

  it('uses defaults when not provided', () => {
    // Should not throw
    initRateLimiter({});
    initRateLimiter();
  });

  it('clamps periodMs to minimum 1', () => {
    // Should not throw, internal clamping
    initRateLimiter({ periodMs: 0, maxInPeriod: 5 });
    initRateLimiter({ periodMs: -100, maxInPeriod: 5 });
  });

  it('clamps maxInPeriod to minimum 1', () => {
    // Should not throw, internal clamping
    initRateLimiter({ periodMs: 1000, maxInPeriod: 0 });
    initRateLimiter({ periodMs: 1000, maxInPeriod: -10 });
  });
});

describe('setQueueLimit', () => {
  it('sets limit for a named queue', () => {
    // Should not throw
    setQueueLimit('test-queue', 5);
  });

  it('clamps limit to minimum 1', () => {
    // Should not throw
    setQueueLimit('test-queue-min', 0);
    setQueueLimit('test-queue-neg', -10);
  });
});

describe('wrapProviderSend', () => {
  beforeEach(() => {
    // Reset to known configuration
    initRateLimiter({ periodMs: 1000, maxInPeriod: 100 });
  });

  function createMockProvider(responses = {}) {
    const calls = [];
    return {
      calls,
      send: async (method, params) => {
        calls.push({ method, params, time: Date.now() });
        if (responses[method] instanceof Error) {
          throw responses[method];
        }
        return responses[method] ?? `result:${method}`;
      },
    };
  }

  describe('basic functionality', () => {
    it('wraps provider and forwards calls', async () => {
      const provider = createMockProvider({ eth_blockNumber: '0x100' });
      wrapProviderSend(provider);

      const result = await provider.send('eth_blockNumber', []);
      assert.strictEqual(result, '0x100');
      assert.strictEqual(provider.calls.length, 1);
      assert.strictEqual(provider.calls[0].method, 'eth_blockNumber');
    });

    it('passes parameters correctly', async () => {
      const provider = createMockProvider();
      wrapProviderSend(provider);

      await provider.send('eth_call', [{ to: '0x123' }, 'latest']);
      assert.deepStrictEqual(provider.calls[0].params, [{ to: '0x123' }, 'latest']);
    });

    it('propagates errors from original send', async () => {
      const provider = createMockProvider({
        eth_call: new Error('RPC error'),
      });
      wrapProviderSend(provider);

      await assert.rejects(
        () => provider.send('eth_call', []),
        { message: 'RPC error' }
      );
    });
  });

  describe('eth_chainId caching', () => {
    it('caches eth_chainId response', async () => {
      const provider = createMockProvider({ eth_chainId: '0x1' });
      wrapProviderSend(provider);

      // First call hits the provider
      const result1 = await provider.send('eth_chainId', []);
      assert.strictEqual(result1, '0x1');
      assert.strictEqual(provider.calls.length, 1);

      // Second call uses cache
      const result2 = await provider.send('eth_chainId', []);
      assert.strictEqual(result2, '0x1');
      assert.strictEqual(provider.calls.length, 1); // Still 1, used cache
    });

    it('does not cache other methods', async () => {
      const provider = createMockProvider({ eth_blockNumber: '0x100' });
      wrapProviderSend(provider);

      await provider.send('eth_blockNumber', []);
      await provider.send('eth_blockNumber', []);

      assert.strictEqual(provider.calls.length, 2);
    });
  });

  describe('queue name resolution', () => {
    it('uses explicit queueName option', async () => {
      const mockToken = createFixtureToken();
      const provider = createMockProvider();
      provider.url = `https://rpc.example.invalid/v2/${mockToken}`;

      wrapProviderSend(provider, { queueName: 'my-custom-queue' });

      const result = await provider.send('eth_blockNumber', []);
      assert.ok(result);
    });

    it('infers queue name from provider URL', async () => {
      const mockToken = createFixtureToken();
      const provider = createMockProvider();
      provider.url = `https://rpc.example.invalid/v2/${mockToken}`;

      wrapProviderSend(provider);

      const result = await provider.send('eth_blockNumber', []);
      assert.ok(result);
    });

    it('uses default when no URL available', async () => {
      const provider = createMockProvider();
      // No url property

      wrapProviderSend(provider);

      const result = await provider.send('eth_blockNumber', []);
      assert.ok(result);
    });
  });

  describe('rate limiting behavior', () => {
    it('processes multiple requests', async () => {
      initRateLimiter({ periodMs: 1000, maxInPeriod: 10 });
      const provider = createMockProvider();
      wrapProviderSend(provider, { queueName: 'multi-test' });

      const promises = [];
      for (let i = 0; i < 5; i++) {
        promises.push(provider.send('eth_blockNumber', [i]));
      }

      const results = await Promise.all(promises);
      assert.strictEqual(results.length, 5);
      assert.strictEqual(provider.calls.length, 5);
    });

    it('queues requests beyond limit', async () => {
      // Configure very restrictive limit
      initRateLimiter({ periodMs: 100, maxInPeriod: 2 });
      setQueueLimit('limit-test', 2);

      const provider = createMockProvider();
      wrapProviderSend(provider, { queueName: 'limit-test' });

      const start = Date.now();
      const promises = [];
      for (let i = 0; i < 4; i++) {
        promises.push(provider.send('eth_blockNumber', [i]));
      }

      await Promise.all(promises);
      const elapsed = Date.now() - start;

      // Should take at least 100ms because 2 requests per 100ms period
      // 4 requests = 2 batches = at least 100ms delay
      assert.ok(elapsed >= 90, `Expected >= 90ms, got ${elapsed}ms`);
      assert.strictEqual(provider.calls.length, 4);
    });

    it('handles concurrent requests from same queue', async () => {
      initRateLimiter({ periodMs: 1000, maxInPeriod: 50 });
      const provider = createMockProvider();
      wrapProviderSend(provider, { queueName: 'concurrent-test' });

      // Fire many requests at once
      const promises = Array.from({ length: 20 }, (_, i) =>
        provider.send('eth_call', [{ index: i }])
      );

      const results = await Promise.all(promises);
      assert.strictEqual(results.length, 20);
      assert.strictEqual(provider.calls.length, 20);
    });
  });

  describe('error handling', () => {
    it('rejects promise when provider throws', async () => {
      const provider = createMockProvider({
        eth_estimateGas: new Error('gas estimation failed'),
      });
      wrapProviderSend(provider);

      await assert.rejects(
        () => provider.send('eth_estimateGas', []),
        { message: 'gas estimation failed' }
      );
    });

    it('does not break queue on error', async () => {
      const provider = createMockProvider({
        eth_call: new Error('call failed'),
        eth_blockNumber: '0x100',
      });
      wrapProviderSend(provider, { queueName: 'error-recovery' });

      // First call fails
      await assert.rejects(() => provider.send('eth_call', []));

      // Second call should still work
      const result = await provider.send('eth_blockNumber', []);
      assert.strictEqual(result, '0x100');
    });
  });

  describe('provider URL formats', () => {
    it('handles provider.connection.url', async () => {
      const mockToken = createFixtureToken();
      const provider = createMockProvider();
      provider.connection = { url: `https://rpc.example.invalid/v2/${mockToken}` };

      wrapProviderSend(provider);
      const result = await provider.send('eth_blockNumber', []);
      assert.ok(result);
    });

    it('handles provider._url', async () => {
      const mockToken = createFixtureToken();
      const provider = createMockProvider();
      provider._url = `https://rpc.example.invalid/v2/${mockToken}`;

      wrapProviderSend(provider);
      const result = await provider.send('eth_blockNumber', []);
      assert.ok(result);
    });
  });
});

describe('integration: shared queues', () => {
  beforeEach(() => {
    initRateLimiter({ periodMs: 1000, maxInPeriod: 100 });
  });

  it('multiple providers share same queue when using same queueName', async () => {
    function createMockProvider() {
      return {
        calls: [],
        send: async (method) => {
          return `result:${method}`;
        },
      };
    }

    const provider1 = createMockProvider();
    const provider2 = createMockProvider();

    wrapProviderSend(provider1, { queueName: 'shared-queue' });
    wrapProviderSend(provider2, { queueName: 'shared-queue' });

    // Both providers should work
    const [r1, r2] = await Promise.all([
      provider1.send('eth_blockNumber', []),
      provider2.send('eth_chainId', []),
    ]);

    assert.strictEqual(r1, 'result:eth_blockNumber');
    assert.strictEqual(r2, 'result:eth_chainId');
  });
});
