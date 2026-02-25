/**
 * Unit tests for config/gas.js — applyPriorityFeeFloor()
 *
 * Run with: node test/unit/config/gas.test.js
 */

import assert from 'assert';
import { applyPriorityFeeFloor, minPriorityFeeWei } from '../../../config/gas.js';
import { chainId } from '../../../config/chains.js';

// Test helper
function test(name, fn) {
  try {
    fn();
    console.log(`✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    failed++;
  }
}

async function asyncTest(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    failed++;
  }
}

let passed = 0;
let failed = 0;

console.log('\n--- applyPriorityFeeFloor Tests ---');

await asyncTest('mainnet: priority fee below floor → floor applied', async () => {
  const result = await applyPriorityFeeFloor(
    Promise.resolve({ maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 0n }),
    'mainnet'
  );
  assert.strictEqual(result.maxPriorityFeePerGas, minPriorityFeeWei[chainId.mainnet]);
  assert.strictEqual(result.maxFeePerGas, 1_000_000_000n);
});

await asyncTest('mainnet: priority fee already above floor → unchanged', async () => {
  const result = await applyPriorityFeeFloor(
    Promise.resolve({ maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 100_000_000n }),
    'mainnet'
  );
  assert.strictEqual(result.maxPriorityFeePerGas, 100_000_000n);
});

await asyncTest('mainnet: null priority fee → floor applied', async () => {
  const result = await applyPriorityFeeFloor(
    Promise.resolve({ maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: null }),
    'mainnet'
  );
  assert.strictEqual(result.maxPriorityFeePerGas, minPriorityFeeWei[chainId.mainnet]);
});

await asyncTest('mainnet: floor clamped to maxFeePerGas when maxFee < floor', async () => {
  const tinyMaxFee = 10_000_000n; // less than 0.05 gwei floor
  const result = await applyPriorityFeeFloor(
    Promise.resolve({ maxFeePerGas: tinyMaxFee, maxPriorityFeePerGas: 0n }),
    'mainnet'
  );
  assert.strictEqual(result.maxPriorityFeePerGas, tinyMaxFee);
});

await asyncTest('base: floor is 0 → original promise returned (no wrapping)', async () => {
  const original = Promise.resolve({ maxFeePerGas: 1_000_000n, maxPriorityFeePerGas: 0n });
  const result = applyPriorityFeeFloor(original, 'base');
  assert.strictEqual(result, original); // same reference, no .then() wrapping
});

await asyncTest('arbitrum: floor is 0 → original promise returned', async () => {
  const original = Promise.resolve({ maxFeePerGas: 1_000_000n, maxPriorityFeePerGas: 0n });
  const result = applyPriorityFeeFloor(original, 'arbitrum');
  assert.strictEqual(result, original);
});

await asyncTest('unknown chain → original promise returned', async () => {
  const original = Promise.resolve({ maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 0n });
  const result = applyPriorityFeeFloor(original, 'unknown_chain');
  assert.strictEqual(result, original);
});

await asyncTest('legacy feeData (gasPrice only, no maxFeePerGas) → unchanged', async () => {
  const result = await applyPriorityFeeFloor(
    Promise.resolve({ gasPrice: 5_000_000_000n }),
    'mainnet'
  );
  assert.strictEqual(result.gasPrice, 5_000_000_000n);
  assert.strictEqual(result.maxFeePerGas, undefined);
  assert.strictEqual(result.maxPriorityFeePerGas, undefined);
});

console.log(`\napplyPriorityFeeFloor tests completed: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
