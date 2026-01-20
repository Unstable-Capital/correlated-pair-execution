/**
 * Unit tests for SwapExecutor.
 *
 * Run with: node test/unit/swap/SwapExecutor.test.js
 */

import assert from 'assert';
import { SwapExecutor, ISwapExecutor } from '../../../services/swap/index.js';
import { SlippageMethod } from '../../../services/constants.js';
import { TradeDirection } from '../../../services/swap/swapConstants.js';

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

// Mock TokenService for testing
function createMockTokenService() {
  const tokens = {
    token0: { address: '0xToken0', symbol: 'TKN0', decimals: 18 },
    token1: { address: '0xToken1', symbol: 'TKN1', decimals: 6 },
  };
  return {
    token0: tokens.token0,
    token1: tokens.token1,
    get: (slot) => tokens[slot],
    getOppositeSlot: (slot) => slot === 'token0' ? 'token1' : 'token0',
    getAddress: (slot) => tokens[slot].address,
    getSymbol: (slot) => tokens[slot].symbol,
    getDecimals: (slot) => tokens[slot].decimals,
  };
}

// Mock provider position for testing
function createMockProviderPosition() {
  return {
    token0: { usdPrice: '2000' },
    token1: { usdPrice: '1' },
  };
}

console.log('SwapExecutor Unit Tests\n');

let passed = 0;
let failed = 0;

// ========== Constructor Tests ==========
console.log('--- Constructor Tests ---');

if (test('creates with default config', () => {
  const executor = new SwapExecutor();
  assert.ok(executor);
  assert.strictEqual(executor.aggregator, 'kyberswap');
  assert.ok(executor.slippageStrategy);
})) passed++; else failed++;

if (test('extends ISwapExecutor', () => {
  const executor = new SwapExecutor();
  assert.ok(executor instanceof ISwapExecutor);
})) passed++; else failed++;

if (test('accepts custom aggregator', () => {
  const executor = new SwapExecutor({ aggregator: 'odos' });
  assert.strictEqual(executor.aggregator, 'odos');
})) passed++; else failed++;

if (test('creates with adaptive slippage by default', () => {
  const executor = new SwapExecutor();
  assert.strictEqual(executor.slippageStrategy.getMethod(), SlippageMethod.ADAPTIVE);
})) passed++; else failed++;

if (test('creates with targetBps slippage when configured', () => {
  const executor = new SwapExecutor({
    slippageConfig: {
      slippageMethod: SlippageMethod.TARGET_BPS,
      meanPrice: 1.0,
      executionSignalBpsDiff: 50,
    },
  });
  assert.strictEqual(executor.slippageStrategy.getMethod(), SlippageMethod.TARGET_BPS);
})) passed++; else failed++;

// ========== UpdateSlippageStrategy Tests ==========
console.log('\n--- UpdateSlippageStrategy Tests ---');

if (test('updateSlippageStrategy changes strategy', () => {
  const executor = new SwapExecutor();
  assert.strictEqual(executor.slippageStrategy.getMethod(), SlippageMethod.ADAPTIVE);

  executor.updateSlippageStrategy({
    slippageMethod: SlippageMethod.TARGET_BPS,
    meanPrice: 1.0,
    executionSignalBpsDiff: 50,
  });

  assert.strictEqual(executor.slippageStrategy.getMethod(), SlippageMethod.TARGET_BPS);
})) passed++; else failed++;

if (test('updateSlippageStrategy preserves aggregator', () => {
  const executor = new SwapExecutor({ aggregator: 'odos' });
  executor.updateSlippageStrategy({ slippageMethod: SlippageMethod.ADAPTIVE });
  assert.strictEqual(executor.aggregator, 'odos');
})) passed++; else failed++;

// ========== BuildLeverageSwapParams Tests ==========
console.log('\n--- BuildLeverageSwapParams Tests ---');

if (test('builds params for token0 leverage (buy token0)', () => {
  const executor = new SwapExecutor();
  const tokenService = createMockTokenService();
  const providerPosition = createMockProviderPosition();

  const params = executor.buildLeverageSwapParams({
    targetSlot: 'token0',
    tokenService,
    amount: '1000000',
    chain: 'base',
    signer: {},
    providerPosition,
    approveToken: true,
    signalPrice: 2000,
    action: 'LONG_TOKEN0',
  });

  // Leverage token0 = borrow token1, swap token1 → token0
  assert.strictEqual(params.fromToken, '0xToken1');
  assert.strictEqual(params.toToken, '0xToken0');
  assert.strictEqual(params.swapDirection, TradeDirection.TOKEN1_TO_TOKEN0);
  assert.strictEqual(params.fromSymbol, 'TKN1');
  assert.strictEqual(params.toSymbol, 'TKN0');
  assert.strictEqual(params.amount, '1000000');
  assert.strictEqual(params.chain, 'base');
  assert.strictEqual(params.approveToken, true);
  assert.strictEqual(params.action, 'LONG_TOKEN0');
})) passed++; else failed++;

if (test('builds params for token1 leverage (buy token1)', () => {
  const executor = new SwapExecutor();
  const tokenService = createMockTokenService();
  const providerPosition = createMockProviderPosition();

  const params = executor.buildLeverageSwapParams({
    targetSlot: 'token1',
    tokenService,
    amount: '2000000',
    chain: 'arbitrum',
    signer: {},
    providerPosition,
    approveToken: false,
    signalPrice: 0.0005,
    action: 'LONG_TOKEN1',
  });

  // Leverage token1 = borrow token0, swap token0 → token1
  assert.strictEqual(params.fromToken, '0xToken0');
  assert.strictEqual(params.toToken, '0xToken1');
  assert.strictEqual(params.swapDirection, TradeDirection.TOKEN0_TO_TOKEN1);
  assert.strictEqual(params.fromSymbol, 'TKN0');
  assert.strictEqual(params.toSymbol, 'TKN1');
})) passed++; else failed++;

if (test('includes USD prices from providerPosition', () => {
  const executor = new SwapExecutor();
  const tokenService = createMockTokenService();
  const providerPosition = {
    token0: { usdPrice: '1500.50' },
    token1: { usdPrice: '0.99' },
  };

  const params = executor.buildLeverageSwapParams({
    targetSlot: 'token0',
    tokenService,
    amount: '1000000',
    chain: 'base',
    signer: {},
    providerPosition,
  });

  // from = token1, to = token0
  assert.strictEqual(params.fromPriceUsd, 0.99);
  assert.strictEqual(params.toPriceUsd, 1500.50);
})) passed++; else failed++;

// ========== BuildDeleverageSwapParams Tests ==========
console.log('\n--- BuildDeleverageSwapParams Tests ---');

if (test('builds params for token0 deleverage (sell token0)', () => {
  const executor = new SwapExecutor();
  const tokenService = createMockTokenService();
  const providerPosition = createMockProviderPosition();

  const params = executor.buildDeleverageSwapParams({
    collateralSlot: 'token0',
    tokenService,
    amount: '500000',
    chain: 'base',
    signer: {},
    providerPosition,
    approveToken: true,
    signalPrice: 2000,
    action: 'CLOSE_LONG_TOKEN0',
  });

  // Deleverage token0 = withdraw token0, swap token0 → token1 to repay
  assert.strictEqual(params.fromToken, '0xToken0');
  assert.strictEqual(params.toToken, '0xToken1');
  assert.strictEqual(params.swapDirection, TradeDirection.TOKEN0_TO_TOKEN1);
  assert.strictEqual(params.fromSymbol, 'TKN0');
  assert.strictEqual(params.toSymbol, 'TKN1');
  assert.strictEqual(params.action, 'CLOSE_LONG_TOKEN0');
})) passed++; else failed++;

if (test('builds params for token1 deleverage (sell token1)', () => {
  const executor = new SwapExecutor();
  const tokenService = createMockTokenService();
  const providerPosition = createMockProviderPosition();

  const params = executor.buildDeleverageSwapParams({
    collateralSlot: 'token1',
    tokenService,
    amount: '300000',
    chain: 'arbitrum',
    signer: {},
    providerPosition,
    approveToken: false,
    signalPrice: 0.0005,
    action: 'CLOSE_LONG_TOKEN1',
  });

  // Deleverage token1 = withdraw token1, swap token1 → token0 to repay
  assert.strictEqual(params.fromToken, '0xToken1');
  assert.strictEqual(params.toToken, '0xToken0');
  assert.strictEqual(params.swapDirection, TradeDirection.TOKEN1_TO_TOKEN0);
  assert.strictEqual(params.fromSymbol, 'TKN1');
  assert.strictEqual(params.toSymbol, 'TKN0');
})) passed++; else failed++;

if (test('includes correct decimals', () => {
  const executor = new SwapExecutor();
  const tokenService = createMockTokenService();
  const providerPosition = createMockProviderPosition();

  const leverageParams = executor.buildLeverageSwapParams({
    targetSlot: 'token0',
    tokenService,
    amount: '1000000',
    chain: 'base',
    signer: {},
    providerPosition,
  });

  // from = token1 (6 decimals), to = token0 (18 decimals)
  assert.strictEqual(leverageParams.fromDecimals, 6);
  assert.strictEqual(leverageParams.toDecimals, 18);

  const deleverageParams = executor.buildDeleverageSwapParams({
    collateralSlot: 'token0',
    tokenService,
    amount: '1000000',
    chain: 'base',
    signer: {},
    providerPosition,
  });

  // from = token0 (18 decimals), to = token1 (6 decimals)
  assert.strictEqual(deleverageParams.fromDecimals, 18);
  assert.strictEqual(deleverageParams.toDecimals, 6);
})) passed++; else failed++;

// ========== SlippageStrategy Integration Tests ==========
console.log('\n--- SlippageStrategy Integration Tests ---');

if (test('adaptive strategy calculates slippage', () => {
  const executor = new SwapExecutor();
  const result = executor.slippageStrategy.calculate({
    signalPrice: 1.0,
    action: 'LONG_TOKEN0',
  });

  assert.strictEqual(result.method, SlippageMethod.ADAPTIVE);
  assert.ok(result.slippage);
  assert.strictEqual(result.targetPrice, null);
})) passed++; else failed++;

if (test('targetBps strategy calculates target price', () => {
  const executor = new SwapExecutor({
    slippageConfig: {
      slippageMethod: SlippageMethod.TARGET_BPS,
      meanPrice: 1.0,
      signalBps: 100,
      executionSignalBpsDiff: 50,
    },
  });

  const result = executor.slippageStrategy.calculate({
    signalPrice: 1.01,
    action: 'LONG_TOKEN0',
  });

  assert.strictEqual(result.method, SlippageMethod.TARGET_BPS);
  assert.ok(result.targetPrice);
  // effectiveBps = signalBps (100) + executionSignalBpsDiff (50) = 150
  // For TOKEN1_TO_TOKEN0 (buying token0): target = mean * (1 - effectiveBps/10000)
  // = 1.0 * (1 - 0.015) = 0.985
  assert.strictEqual(result.targetPrice, 0.985);
})) passed++; else failed++;

// Cleanup
console.log();
console.log(`SwapExecutor tests completed: ${passed} passed, ${failed} failed`);

if (failed > 0) process.exit(1);
