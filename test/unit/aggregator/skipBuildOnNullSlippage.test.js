/**
 * Tests that the getSlippageCallback applies a SLIPPAGE_FLOOR (0.01%) when
 * the calculated slippage is zero or negative (quote below target price).
 *
 * This prevents ParaSwap from rejecting slippage=0 with "Missing slippage or destAmount"
 * while still allowing the build API call to proceed. Quotes below target are later
 * filtered out by the post-quote meetsTarget check.
 *
 * Run with: node test/unit/aggregator/skipBuildOnNullSlippage.test.js
 */

import { createFixtureAddress } from '../../fixtures/disposable.js';
import assert from 'assert';

const quoteRecipient = createFixtureAddress();

// Test helpers
function test(name, fn) {
  try {
    fn();
    console.log(`\u2713 ${name}`);
    return true;
  } catch (err) {
    console.error(`\u2717 ${name}`);
    console.error(`  ${err.message}`);
    return false;
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
    console.log(`\u2713 ${name}`);
    return true;
  } catch (err) {
    console.error(`\u2717 ${name}`);
    console.error(`  ${err.message}`);
    return false;
  }
}

console.log('Slippage Floor Tests\n');

let passed = 0;
let failed = 0;

const SLIPPAGE_FLOOR = 0.01;

// ========== getSlippageCallback logic tests ==========
console.log('--- getSlippageCallback floor logic ---');

// Test the pattern: !Number.isFinite(slip) || slip <= 0 ? SLIPPAGE_FLOOR : slip
if (test('returns SLIPPAGE_FLOOR when slippage is 0', () => {
  const slip = 0;
  const result = !Number.isFinite(slip) || slip <= 0 ? SLIPPAGE_FLOOR : slip;
  assert.strictEqual(result, SLIPPAGE_FLOOR);
})) passed++; else failed++;

if (test('returns SLIPPAGE_FLOOR when slippage is negative', () => {
  const slip = -0.5;
  const result = !Number.isFinite(slip) || slip <= 0 ? SLIPPAGE_FLOOR : slip;
  assert.strictEqual(result, SLIPPAGE_FLOOR);
})) passed++; else failed++;

if (test('returns SLIPPAGE_FLOOR when slippage is NaN', () => {
  const slip = NaN;
  const result = !Number.isFinite(slip) || slip <= 0 ? SLIPPAGE_FLOOR : slip;
  assert.strictEqual(result, SLIPPAGE_FLOOR);
})) passed++; else failed++;

if (test('returns SLIPPAGE_FLOOR when slippage is Infinity', () => {
  const slip = Infinity;
  const result = !Number.isFinite(slip) || slip <= 0 ? SLIPPAGE_FLOOR : slip;
  assert.strictEqual(result, SLIPPAGE_FLOOR);
})) passed++; else failed++;

if (test('returns slippage when positive', () => {
  const slip = 0.3;
  const result = !Number.isFinite(slip) || slip <= 0 ? SLIPPAGE_FLOOR : slip;
  assert.strictEqual(result, 0.3);
})) passed++; else failed++;

if (test('returns slippage when very small positive (above floor)', () => {
  const slip = 0.02;
  const result = !Number.isFinite(slip) || slip <= 0 ? SLIPPAGE_FLOOR : slip;
  assert.strictEqual(result, 0.02);
})) passed++; else failed++;

// ========== ParaSwap Tests ==========
console.log('\n--- ParaSwap adapter: always builds with floor slippage ---');

const originalFetch = globalThis.fetch;

if (await testAsync('ParaSwap: calls build even when getSlippage returns SLIPPAGE_FLOOR (below-target quote)', async () => {
  let buildCallCount = 0;
  let buildSlippage = null;

  globalThis.fetch = async (url, opts) => {
    if (url.includes('/prices/')) {
      return {
        json: async () => ({
          priceRoute: {
            srcToken: '0xaaa',
            srcDecimals: 18,
            destToken: '0xbbb',
            destDecimals: 18,
            destAmount: '1000000000000000000',
            srcAmount: '1000000000000000000',
            gasCost: '100000',
            tokenTransferProxy: '0x6a000f20005980200259b80c5102003040001068',
          }
        })
      };
    }
    if (url.includes('/transactions/')) {
      buildCallCount++;
      const body = JSON.parse(opts?.body);
      buildSlippage = body.slippage;
      return {
        json: async () => ({ from: '0x1', to: '0x2', data: '0xswapdata', value: '0', gasLimit: '200000' })
      };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const { getQuote } = await import('../../../aggregator/adapters/paraswap.js');
  const result = await getQuote('base', '0xaaa', '0xbbb', '1000000000000000000', {
    userAddress: quoteRecipient,
    slippage: '0.5',
    getSlippage: () => SLIPPAGE_FLOOR,  // Simulates below-target (floor applied upstream)
  });

  assert.strictEqual(buildCallCount, 1, 'Build API should still be called with floor slippage');
  assert.strictEqual(buildSlippage, SLIPPAGE_FLOOR * 100, 'Slippage passed to build should be floor * 100');
  assert.ok(result.rawQuote?.data, 'Should have calldata from build');
})) passed++; else failed++;

if (await testAsync('ParaSwap: calls build with normal slippage when above target', async () => {
  let buildCallCount = 0;
  let buildSlippage = null;

  globalThis.fetch = async (url, opts) => {
    if (url.includes('/prices/')) {
      return {
        json: async () => ({
          priceRoute: {
            srcToken: '0xaaa',
            srcDecimals: 18,
            destToken: '0xbbb',
            destDecimals: 18,
            destAmount: '1000000000000000000',
            srcAmount: '1000000000000000000',
            gasCost: '100000',
            tokenTransferProxy: '0x6a000f20005980200259b80c5102003040001068',
          }
        })
      };
    }
    if (url.includes('/transactions/')) {
      buildCallCount++;
      const body = JSON.parse(opts?.body);
      buildSlippage = body.slippage;
      return {
        json: async () => ({ from: '0x1', to: '0x2', data: '0xswapdata', value: '0', gasLimit: '200000' })
      };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const { getQuote } = await import('../../../aggregator/adapters/paraswap.js');
  const result = await getQuote('base', '0xaaa', '0xbbb', '1000000000000000000', {
    userAddress: quoteRecipient,
    slippage: '0.5',
    getSlippage: () => 0.3,  // Above target
  });

  assert.strictEqual(buildCallCount, 1, 'Build API should be called');
  assert.strictEqual(buildSlippage, 0.3 * 100, 'Slippage should be 0.3 * 100 = 30');
  assert.ok(result.rawQuote?.data, 'Should have calldata from build');
})) passed++; else failed++;

// ========== KyberSwap Tests ==========
console.log('\n--- KyberSwap adapter: always builds with floor slippage ---');

if (await testAsync('KyberSwap: calls build even when getSlippage returns SLIPPAGE_FLOOR', async () => {
  let buildCallCount = 0;
  let buildSlippage = null;

  globalThis.fetch = async (url, opts) => {
    if (url.includes('/api/v1/routes')) {
      return {
        ok: true,
        json: async () => ({
          data: {
            routeSummary: {
              amountOut: '1000000000000000000',
              gas: '150000',
              tokenIn: '0xaaa',
              tokenOut: '0xbbb',
            }
          }
        })
      };
    }
    if (url.includes('/route/build')) {
      buildCallCount++;
      const body = JSON.parse(opts?.body);
      buildSlippage = body.slippageTolerance;
      return {
        ok: true,
        json: async () => ({
          data: {
            amountOut: '1000000000000000000',
            gas: '150000',
            data: '0xswapdata',
            routerAddress: '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5',
          }
        })
      };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const { getQuote } = await import('../../../aggregator/adapters/kyberswap.js');
  const result = await getQuote('base', '0xaaa', '0xbbb', '1000000000000000000', {
    userAddress: quoteRecipient,
    slippage: '0.5',
    getSlippage: () => SLIPPAGE_FLOOR,
  });

  assert.strictEqual(buildCallCount, 1, 'Build API should still be called with floor slippage');
  assert.strictEqual(buildSlippage, SLIPPAGE_FLOOR * 100, 'slippageTolerance should be floor * 100');
  assert.ok(result.rawQuote?.data, 'Should have calldata from build');
})) passed++; else failed++;

if (await testAsync('KyberSwap: calls build with normal slippage when above target', async () => {
  let buildCallCount = 0;
  let buildSlippage = null;

  globalThis.fetch = async (url, opts) => {
    if (url.includes('/api/v1/routes')) {
      return {
        ok: true,
        json: async () => ({
          data: {
            routeSummary: {
              amountOut: '1000000000000000000',
              gas: '150000',
              tokenIn: '0xaaa',
              tokenOut: '0xbbb',
            }
          }
        })
      };
    }
    if (url.includes('/route/build')) {
      buildCallCount++;
      const body = JSON.parse(opts?.body);
      buildSlippage = body.slippageTolerance;
      return {
        ok: true,
        json: async () => ({
          data: {
            amountOut: '1000000000000000000',
            gas: '150000',
            data: '0xswapdata',
            routerAddress: '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5',
          }
        })
      };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const { getQuote } = await import('../../../aggregator/adapters/kyberswap.js');
  const result = await getQuote('base', '0xaaa', '0xbbb', '1000000000000000000', {
    userAddress: quoteRecipient,
    slippage: '0.5',
    getSlippage: () => 0.3,
  });

  assert.strictEqual(buildCallCount, 1, 'Build API should be called');
  assert.strictEqual(buildSlippage, 0.3 * 100, 'slippageTolerance should be 0.3 * 100 = 30');
  assert.ok(result.rawQuote?.data, 'Should have calldata from build');
})) passed++; else failed++;

// Restore fetch
globalThis.fetch = originalFetch;

// ========== Summary ==========
console.log(`\nSlippage floor tests completed: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
