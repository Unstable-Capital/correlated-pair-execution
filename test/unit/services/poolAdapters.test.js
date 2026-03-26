/**
 * Unit tests for pool adapters (Phase 4: Multi-DEX support).
 *
 * Run with: node --test test/unit/services/poolAdapters.test.js
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { IPoolAdapter } from '../../../services/poolAdapters/IPoolAdapter.js';
import { UniswapV3PoolAdapter } from '../../../services/poolAdapters/uniswapV3.js';
import { CurvePoolAdapter } from '../../../services/poolAdapters/curve.js';
import { FluidPoolAdapter } from '../../../services/poolAdapters/fluid.js';
import { createPoolAdapter } from '../../../services/poolAdapters/registry.js';

// ========== IPoolAdapter ==========

describe('IPoolAdapter', () => {
  it('throws on eventAbi access', () => {
    const adapter = new IPoolAdapter();
    assert.throws(() => adapter.eventAbi, /abstract/);
  });

  it('returns "Swap" as default eventName', () => {
    const adapter = new IPoolAdapter();
    assert.equal(adapter.eventName, 'Swap');
  });

  it('throws on parseSwapEvent call', () => {
    const adapter = new IPoolAdapter();
    assert.throws(() => adapter.parseSwapEvent(), /abstract/);
  });
});

// ========== UniswapV3PoolAdapter ==========

describe('UniswapV3PoolAdapter', () => {
  it('returns uniswap pool ABI', () => {
    const adapter = new UniswapV3PoolAdapter();
    assert.ok(Array.isArray(adapter.eventAbi));
    assert.ok(adapter.eventAbi.length > 0);
    // Should contain the Swap event
    const swapEvent = adapter.eventAbi.find(e => e.name === 'Swap' && e.type === 'event');
    assert.ok(swapEvent, 'ABI should contain Swap event');
  });

  it('eventName is "Swap"', () => {
    const adapter = new UniswapV3PoolAdapter();
    assert.equal(adapter.eventName, 'Swap');
  });

  it('parseSwapEvent returns correct object', () => {
    const adapter = new UniswapV3PoolAdapter();
    const fakeEvent = { log: { blockNumber: 100 } };
    const result = adapter.parseSwapEvent(
      '0xSender', '0xRecipient',
      -123456n, 789012n,
      79228162514264337593543950336n, // sqrt(1) * 2^96
      1000000n,
      0,
      fakeEvent
    );

    assert.equal(result.sender, '0xSender');
    assert.equal(result.recipient, '0xRecipient');
    assert.equal(result.amount0, '-123456');
    assert.equal(result.amount1, '789012');
    assert.equal(result.sqrtPriceX96, '79228162514264337593543950336');
    assert.equal(result.liquidity, '1000000');
    assert.equal(result.tick, '0');
    assert.equal(result.midPrice, null);
  });
});

// ========== CurvePoolAdapter ==========

describe('CurvePoolAdapter', () => {
  const TOKEN0 = '0xaaa';
  const TOKEN1 = '0xbbb';
  const DECIMALS_6 = 6;
  const DECIMALS_18 = 18;

  it('eventName is "TokenExchange"', () => {
    const adapter = new CurvePoolAdapter(TOKEN0, TOKEN1, DECIMALS_6, DECIMALS_18);
    assert.equal(adapter.eventName, 'TokenExchange');
  });

  it('eventAbi returns single variant based on poolVariant (classic)', () => {
    const adapter = new CurvePoolAdapter(TOKEN0, TOKEN1, DECIMALS_6, DECIMALS_18);
    assert.ok(Array.isArray(adapter.eventAbi));
    assert.equal(adapter.eventAbi.length, 1);
    assert.ok(adapter.eventAbi[0].includes('TokenExchange'));
    assert.ok(adapter.eventAbi[0].includes('int128'), 'default should be classic (int128)');
  });

  it('eventAbi returns NG variant when poolVariant=ng', () => {
    const adapter = new CurvePoolAdapter(TOKEN0, TOKEN1, DECIMALS_6, DECIMALS_18, null, 'ng');
    assert.equal(adapter.eventAbi.length, 1);
    assert.ok(adapter.eventAbi[0].includes('uint256'), 'NG variant uses uint256');
    assert.ok(!adapter.eventAbi[0].includes('int128'), 'NG variant should not have int128');
  });

  it('parses token0 → token1 swap correctly (default coinMapping)', () => {
    // token0 = 6 decimals, token1 = 18 decimals
    // Selling 1,000,000 token0 (= 1.0) for 999,000,000,000,000,000 token1 (= 0.999)
    const adapter = new CurvePoolAdapter(TOKEN0, TOKEN1, DECIMALS_6, DECIMALS_18);
    const fakeEvent = { log: { blockNumber: 100 } };
    const result = adapter.parseSwapEvent(
      '0xBuyer',
      0,       // sold_id = coin 0 = token0
      1000000n, // tokens_sold
      1,       // bought_id = coin 1 = token1
      999000000000000000n, // tokens_bought
      fakeEvent
    );

    assert.equal(result.sender, '0xBuyer');
    assert.equal(result.recipient, '0xBuyer');
    assert.equal(result.sqrtPriceX96, '0');
    assert.equal(result.liquidity, '0');
    assert.equal(result.tick, '0');
    // midPrice = boughtFloat / soldFloat = 0.999 / 1.0 = 0.999 (token1/token0)
    assert.ok(Math.abs(result.midPrice - 0.999) < 0.001, `midPrice ${result.midPrice} should be ~0.999`);
    // amount0 should be negative (sold), amount1 positive (bought)
    assert.equal(result.amount0, '-1000000');
  });

  it('parses token1 → token0 swap correctly (default coinMapping)', () => {
    // Selling token1 for token0
    // token0 = 6 decimals, token1 = 18 decimals
    const adapter = new CurvePoolAdapter(TOKEN0, TOKEN1, DECIMALS_6, DECIMALS_18);
    const fakeEvent = { log: { blockNumber: 100 } };
    const result = adapter.parseSwapEvent(
      '0xBuyer',
      1,       // sold_id = coin 1 = token1
      2000000000000000000n, // tokens_sold = 2.0 token1
      0,       // bought_id = coin 0 = token0
      2010000n, // tokens_bought = 2.01 token0
      fakeEvent
    );

    // midPrice = soldFloat / boughtFloat = 2.0 / 2.01 (token1/token0)
    const expected = 2.0 / 2.01;
    assert.ok(Math.abs(result.midPrice - expected) < 0.001, `midPrice ${result.midPrice} should be ~${expected}`);
    // amount0 positive (bought), amount1 negative (sold)
    assert.equal(result.amount1, (-2000000000000000000n).toString());
  });

  it('handles custom coinMapping', () => {
    // Reversed: coin 0 = token1, coin 1 = token0
    const adapter = new CurvePoolAdapter(TOKEN0, TOKEN1, DECIMALS_6, DECIMALS_18, { 0: 'token1', 1: 'token0' });
    const fakeEvent = { log: { blockNumber: 100 } };
    const result = adapter.parseSwapEvent(
      '0xBuyer',
      0,       // sold_id = coin 0 = token1 (per custom mapping)
      1000000000000000000n, // tokens_sold = 1.0 token1 (18 dec)
      1,       // bought_id = coin 1 = token0 (per custom mapping)
      1005000n, // tokens_bought = 1.005 token0 (6 dec)
      fakeEvent
    );

    // Selling token1 for token0: midPrice = soldFloat / boughtFloat = 1.0 / 1.005
    const expected = 1.0 / 1.005;
    assert.ok(Math.abs(result.midPrice - expected) < 0.001, `midPrice ${result.midPrice} should be ~${expected}`);
  });

  it('parses NG event (uint256 indices) the same as classic', () => {
    // NG pools pass sold_id/bought_id as uint256 instead of int128.
    // Number() handles both, so parseSwapEvent works identically.
    const adapter = new CurvePoolAdapter(TOKEN0, TOKEN1, DECIMALS_6, DECIMALS_18);
    const fakeEvent = { log: { blockNumber: 200 } };
    // Pass uint256 BigInt values for sold_id and bought_id (as NG pools would)
    const result = adapter.parseSwapEvent(
      '0xBuyer',
      0n,      // sold_id as uint256 BigInt (NG style)
      1000000n, // tokens_sold
      1n,      // bought_id as uint256 BigInt (NG style)
      999000000000000000n, // tokens_bought
      fakeEvent
    );

    assert.equal(result.sender, '0xBuyer');
    assert.ok(Math.abs(result.midPrice - 0.999) < 0.001, `midPrice ${result.midPrice} should be ~0.999`);
    assert.equal(result.amount0, '-1000000');
  });

  it('handles unknown coin index gracefully', () => {
    const adapter = new CurvePoolAdapter(TOKEN0, TOKEN1, DECIMALS_6, DECIMALS_18);
    const fakeEvent = { log: { blockNumber: 100 } };
    const result = adapter.parseSwapEvent(
      '0xBuyer',
      2,       // sold_id = unknown
      1000000n,
      3,       // bought_id = unknown
      999000n,
      fakeEvent
    );

    assert.equal(result.midPrice, null);
  });
});

// ========== FluidPoolAdapter ==========

describe('FluidPoolAdapter', () => {
  it('eventName is "Swap"', () => {
    const adapter = new FluidPoolAdapter(18, 6);
    assert.equal(adapter.eventName, 'Swap');
  });

  it('eventAbi contains Swap event', () => {
    const adapter = new FluidPoolAdapter(18, 6);
    assert.ok(Array.isArray(adapter.eventAbi));
    assert.ok(adapter.eventAbi[0].includes('Swap'));
    assert.ok(adapter.eventAbi[0].includes('swap0to1'));
  });

  it('parses swap0to1=true correctly', () => {
    // token0 = 18 decimals, token1 = 6 decimals
    // Selling 1.0 token0 for 0.999 token1
    const adapter = new FluidPoolAdapter(18, 6);
    const fakeEvent = { log: { blockNumber: 100 } };
    const result = adapter.parseSwapEvent(
      true,    // swap0to1
      1000000000000000000n, // amountIn = 1.0 (18 dec)
      999000n,              // amountOut = 0.999 (6 dec)
      '0xTo',
      fakeEvent
    );

    assert.equal(result.sender, '0xTo');
    assert.equal(result.recipient, '0xTo');
    assert.equal(result.sqrtPriceX96, '0');
    assert.equal(result.liquidity, '0');
    assert.equal(result.tick, '0');
    // midPrice = amountOutFloat / amountInFloat = 0.999 / 1.0 = 0.999
    assert.ok(Math.abs(result.midPrice - 0.999) < 0.001, `midPrice ${result.midPrice} should be ~0.999`);
    // amount0 = -amountIn (negative, token0 sold)
    assert.equal(result.amount0, (-1000000000000000000n).toString());
    // amount1 = amountOut (positive, token1 received)
    assert.equal(result.amount1, '999000');
  });

  it('parses swap0to1=false correctly', () => {
    // token0 = 18 decimals, token1 = 6 decimals
    // Selling 2.0 token1 for 2.01 token0
    const adapter = new FluidPoolAdapter(18, 6);
    const fakeEvent = { log: { blockNumber: 100 } };
    const result = adapter.parseSwapEvent(
      false,   // swap0to1
      2000000n,              // amountIn = 2.0 token1 (6 dec)
      2010000000000000000n,  // amountOut = 2.01 token0 (18 dec)
      '0xTo',
      fakeEvent
    );

    // midPrice = amountInFloat / amountOutFloat = 2.0 / 2.01 (token1/token0)
    const expected = 2.0 / 2.01;
    assert.ok(Math.abs(result.midPrice - expected) < 0.001, `midPrice ${result.midPrice} should be ~${expected}`);
    // amount0 = amountOut (positive, token0 received)
    assert.equal(result.amount0, '2010000000000000000');
    // amount1 = -amountIn (negative, token1 sold)
    assert.equal(result.amount1, (-2000000n).toString());
  });
});

// ========== Registry ==========

describe('createPoolAdapter', () => {
  it('creates UniswapV3PoolAdapter for "uniswap-v3"', () => {
    const adapter = createPoolAdapter('uniswap-v3');
    assert.ok(adapter instanceof UniswapV3PoolAdapter);
  });

  it('creates CurvePoolAdapter for "curve"', () => {
    const adapter = createPoolAdapter('curve', {
      token0Address: '0xaaa',
      token1Address: '0xbbb',
      token0Decimals: 6,
      token1Decimals: 18,
    });
    assert.ok(adapter instanceof CurvePoolAdapter);
  });

  it('creates FluidPoolAdapter for "fluid-dex"', () => {
    const adapter = createPoolAdapter('fluid-dex', {
      token0Decimals: 18,
      token1Decimals: 6,
    });
    assert.ok(adapter instanceof FluidPoolAdapter);
  });

  it('throws for unknown DEX type', () => {
    assert.throws(() => createPoolAdapter('unknown-dex'), /Unknown DEX type/);
  });
});

// ========== DataStore normalizeSwap midPrice passthrough ==========

import { DataStore } from '../../../services/dataStore.js';

describe('DataStore normalizeSwap midPrice handling', () => {
  it('uses pre-computed midPrice when present', () => {
    const ds = new DataStore({ swapFilePath: '/tmp/test.ndjson', timeWindowDays: 7 });
    const normalized = ds.normalizeSwap({
      timestamp: 1234567890,
      sqrtPriceX96: '0',
      midPrice: 1.5,
    });
    assert.equal(normalized.midPrice, 1.5);
  });

  it('still computes midPrice from sqrtPriceX96 when midPrice not set', () => {
    const ds = new DataStore({ swapFilePath: '/tmp/test.ndjson', timeWindowDays: 7 });
    const normalized = ds.normalizeSwap({
      timestamp: 1234567890,
      sqrtPriceX96: '79228162514264337593543950336', // sqrt(1) * 2^96
    });
    assert.ok(Math.abs(normalized.midPrice - 1) < 0.001);
  });

  it('preserves existing midPrice over sqrtPriceX96', () => {
    const ds = new DataStore({ swapFilePath: '/tmp/test.ndjson', timeWindowDays: 7 });
    const normalized = ds.normalizeSwap({
      timestamp: 1234567890,
      sqrtPriceX96: '79228162514264337593543950336',
      midPrice: 2.5,
    });
    // midPrice should be the pre-computed value, not derived from sqrtPriceX96
    assert.equal(normalized.midPrice, 2.5);
  });

  it('handles numeric midPrice from non-Uniswap adapter with sqrtPriceX96=0', () => {
    const ds = new DataStore({ swapFilePath: '/tmp/test.ndjson', timeWindowDays: 7 });
    const normalized = ds.normalizeSwap({
      timestamp: 1234567890,
      sqrtPriceX96: '0',
      liquidity: '0',
      tick: '0',
      midPrice: 0.99823,
    });
    assert.equal(normalized.midPrice, 0.99823);
  });
});
