/**
 * Unit tests for LidoFetcher.
 *
 * Run with: node services/strategies/test/unit/LidoFetcher.test.js
 *
 * Note: These tests mock the Lido contract to avoid requiring mainnet RPC.
 */

import assert from 'assert';
import { LidoFetcher } from '../../services/lidoFetcher.js';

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

async function testAsync(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    return true;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    return false;
  }
}

console.log('LidoFetcher Tests\n');

let passed = 0;
let failed = 0;

// ========== Constructor Tests ==========
console.log('--- Constructor Tests ---');

if (test('creates with default config', () => {
  const fetcher = new LidoFetcher();
  assert.strictEqual(fetcher.rpcQueueName, 'default');
  assert.strictEqual(fetcher.pollIntervalMs, 10 * 60 * 1000);
  assert.strictEqual(fetcher.initialized, false);
  assert.strictEqual(fetcher.pollInterval, null);
})) passed++; else failed++;

if (test('creates with custom config', () => {
  const fetcher = new LidoFetcher({
    rpcQueueName: 'custom',
    pollIntervalMs: 5 * 60 * 1000,
  });
  assert.strictEqual(fetcher.rpcQueueName, 'custom');
  assert.strictEqual(fetcher.pollIntervalMs, 5 * 60 * 1000);
})) passed++; else failed++;

// ========== State Tests ==========
console.log('\n--- State Tests ---');

if (test('isInitialized returns false before init', () => {
  const fetcher = new LidoFetcher();
  assert.strictEqual(fetcher.isInitialized(), false);
})) passed++; else failed++;

if (test('isPolling returns false before startPolling', () => {
  const fetcher = new LidoFetcher();
  assert.strictEqual(fetcher.isPolling(), false);
})) passed++; else failed++;

// ========== Pre-initialization Error Tests ==========
console.log('\n--- Pre-initialization Error Tests ---');

if (await testAsync('fetchCurrent throws if not initialized', async () => {
  const fetcher = new LidoFetcher();
  try {
    await fetcher.fetchCurrent();
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('Not initialized'), `Expected "Not initialized" error, got: ${err.message}`);
  }
})) passed++; else failed++;

if (test('startPolling throws if not initialized', () => {
  const fetcher = new LidoFetcher();
  try {
    fetcher.startPolling(() => {});
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('Not initialized'), `Expected "Not initialized" error, got: ${err.message}`);
  }
})) passed++; else failed++;

// ========== Polling Control Tests ==========
console.log('\n--- Polling Control Tests ---');

if (test('stopPolling does nothing if not polling', () => {
  const fetcher = new LidoFetcher();
  // Should not throw
  fetcher.stopPolling();
  assert.strictEqual(fetcher.isPolling(), false);
})) passed++; else failed++;

// ========== Mock Tests (simulating initialized state) ==========
console.log('\n--- Mock Behavior Tests ---');

if (test('startPolling warns if already polling', () => {
  const fetcher = new LidoFetcher();
  // Manually set initialized and pollInterval to simulate state
  fetcher.initialized = true;
  fetcher.lido = {
    getTotalPooledEther: async () => 1000n,
    getTotalShares: async () => 900n,
    runner: { provider: { getBlockNumber: async () => 12345 } },
  };
  fetcher.pollInterval = setInterval(() => {}, 100000); // dummy interval

  // Capture console.warn
  const originalWarn = console.warn;
  let warnCalled = false;
  console.warn = (msg) => { if (msg.includes('already started')) warnCalled = true; };

  fetcher.startPolling(() => {});

  console.warn = originalWarn;
  assert.ok(warnCalled, 'Should have warned about already polling');

  // Cleanup
  clearInterval(fetcher.pollInterval);
})) passed++; else failed++;

if (test('stopPolling clears interval', () => {
  const fetcher = new LidoFetcher();
  fetcher.initialized = true;
  fetcher.pollInterval = setInterval(() => {}, 100000);

  assert.strictEqual(fetcher.isPolling(), true);
  fetcher.stopPolling();
  assert.strictEqual(fetcher.isPolling(), false);
  assert.strictEqual(fetcher.pollInterval, null);
})) passed++; else failed++;

if (await testAsync('fetchCurrent returns correct structure when initialized', async () => {
  const fetcher = new LidoFetcher();
  fetcher.initialized = true;

  // Mock Lido contract with provider for blockNumber
  const mockPooled = 1000000000000000000000n; // 1000 ETH in wei
  const mockShares = 900000000000000000000n;  // 900 shares in wei
  const mockBlockNumber = 20000000;
  fetcher.lido = {
    getTotalPooledEther: async () => mockPooled,
    getTotalShares: async () => mockShares,
    runner: { provider: { getBlockNumber: async () => mockBlockNumber } },
  };

  const record = await fetcher.fetchCurrent();

  assert.ok(record.timestamp > 0, 'Should have timestamp');
  assert.strictEqual(record.blockNumber, mockBlockNumber, 'Should have blockNumber');
  assert.strictEqual(record.totalPooledEther, Number(mockPooled));
  assert.strictEqual(record.totalShares, Number(mockShares));
  assert.ok(Math.abs(record.lidoPrice - 0.9) < 0.001, `Expected lidoPrice ~0.9, got ${record.lidoPrice}`);
})) passed++; else failed++;

if (await testAsync('fetchCurrent throws on zero pooledEther', async () => {
  const fetcher = new LidoFetcher();
  fetcher.initialized = true;

  fetcher.lido = {
    getTotalPooledEther: async () => 0n,
    getTotalShares: async () => 100n,
    runner: { provider: { getBlockNumber: async () => 12345 } },
  };

  // Zero totalPooledEther is invalid on-chain state (would cause division by zero)
  // Per CodeStandard: "Fail Fast, Fail Loud" - throw instead of returning lidoPrice: 0
  await assert.rejects(
    () => fetcher.fetchCurrent(),
    { message: '[LidoFetcher] totalPooledEther is zero - invalid on-chain state' }
  );
})) passed++; else failed++;

if (await testAsync('startPolling calls callback with fetched data', async () => {
  const fetcher = new LidoFetcher({ pollIntervalMs: 50 }); // Short interval for test
  fetcher.initialized = true;

  const mockPooled = 1000n;
  const mockShares = 900n;
  const mockBlockNumber = 99999;
  fetcher.lido = {
    getTotalPooledEther: async () => mockPooled,
    getTotalShares: async () => mockShares,
    runner: { provider: { getBlockNumber: async () => mockBlockNumber } },
  };

  let callbackRecord = null;
  fetcher.startPolling((record) => {
    callbackRecord = record;
  });

  // Wait for one poll cycle
  await new Promise(resolve => setTimeout(resolve, 100));

  fetcher.stopPolling();

  assert.ok(callbackRecord !== null, 'Callback should have been called');
  assert.ok(callbackRecord.timestamp > 0, 'Record should have timestamp');
  assert.strictEqual(callbackRecord.blockNumber, mockBlockNumber, 'Record should have blockNumber');
  assert.strictEqual(callbackRecord.totalPooledEther, Number(mockPooled));
})) passed++; else failed++;

// ========== Summary ==========
console.log();
console.log(`All tests completed: ${passed} passed, ${failed} failed`);

if (failed > 0) process.exit(1);
