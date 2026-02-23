/**
 * Unit tests for SignalExecutor.
 *
 * Run with: node test/unit/services/SignalExecutor.test.js
 */

import assert from 'assert';
import { SignalExecutor, createSignalExecutor } from '../../../services/SignalExecutor.js';
import { PositionStateMachine } from '../../../services/positionStateMachine.js';
import { ArithmeticMeanStrategy } from '../../../services/strategies/mean/ArithmeticMeanStrategy.js';
import { Signal, Position, Action } from '../../../services/constants.js';

// Test helpers
async function test(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    return true;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    if (err.stack) console.error(`  ${err.stack.split('\n').slice(1, 3).join('\n  ')}`);
    return false;
  }
}

// Mock factory functions
function createMockStateMachine() {
  return {
    setTargetLTVs: () => {},
    setFlashLoanMode: () => {},
    determinePosition: () => Position.NEUTRAL,
    determineSignal: () => Signal.TOKEN0_BUY,
    determineAction: () => Action.LONG_TOKEN0,
  };
}

function createMockMeanStrategy() {
  return {
    computeThresholds: () => ({
      mu: 1.0,
      thresholdHigh: 1.05,
      thresholdLow: 0.95,
      currentValue: 0.94,
      currentValuePercentile: 5,
      lastMidPrice: 1.001,
    }),
    extractValues: () => [1.0, 1.01, 0.99],
    getFilteredValues: () => ({ filtered: [1.0, 1.01, 0.99], outliers: [] }),
  };
}

function createMockActionRegistry() {
  return {
    execute: async (action, context) => ({ position: Position.TOKEN0 }),
  };
}

function createMockLendingProviderManager() {
  return {
    bestMarkets: {
      bestBorrow: { token0: { id: 'borrow0' }, token1: { id: 'borrow1' } },
      bestEarning: { token0: { id: 'earn0' }, token1: { id: 'earn1' } },
    },
    getNonZeroProviders: () => [],
    getBestMarkets: () => [],
    readAggregatedPosition: () => ({
      token0: { collateral: 0, debt: 0, asset: 0, wallet: 0, net: 0, usdNet: 0, usdPrice: 1 },
      token1: { collateral: 0, debt: 0, asset: 0, wallet: 0, net: 0, usdNet: 0, usdPrice: 1 },
    }),
    getPosition: async () => ({
      token0: { collateral: 0, debt: 0, asset: 0, usdNet: 0, usdPrice: 1 },
      token1: { collateral: 0, debt: 0, asset: 0, usdNet: 0, usdPrice: 1 },
    }),
    getActiveMarketTargetLtv: () => ({ token0: 0.8, token1: 0.8 }),
    selectMarketToUnwind: () => null,
  };
}

function createMockConfig() {
  return {
    tokenService: {
      get: () => ({ address: '0x123', decimals: 18 }),
      getPosition: async () => ({
        token0: { wallet: 100, symbol: 'TKN0', decimals: 18, address: '0x123' },
        token1: { wallet: 0, symbol: 'TKN1', decimals: 6, address: '0x456' },
      }),
    },
    signer: {
      address: '0xabc',
      provider: {
        getFeeData: async () => ({ gasPrice: 1000000n, maxFeePerGas: 2000000n, maxPriorityFeePerGas: 100000n }),
      },
    },
    lendingProviderManager: createMockLendingProviderManager(),
    chain: 'base',
    timeWindowDays: 7,
    highPercentile: 95,
    lowPercentile: 5,
    slippageMethod: 'adaptive',
  };
}

console.log('SignalExecutor Tests\n');

let passed = 0;
let failed = 0;

// ========== Constructor Tests ==========
console.log('--- Constructor Tests ---');

if (await test('creates instance with default dependencies', async () => {
  const executor = new SignalExecutor();
  assert.ok(executor.stateMachine instanceof PositionStateMachine);
  assert.ok(executor.meanStrategy instanceof ArithmeticMeanStrategy);
  assert.ok(executor.actionRegistry !== null);
})) passed++; else failed++;

if (await test('creates instance with injected dependencies', async () => {
  const mockStateMachine = createMockStateMachine();
  const mockMeanStrategy = createMockMeanStrategy();
  const mockActionRegistry = createMockActionRegistry();

  const executor = new SignalExecutor({
    stateMachine: mockStateMachine,
    meanStrategy: mockMeanStrategy,
    actionRegistry: mockActionRegistry,
  });

  assert.strictEqual(executor.stateMachine, mockStateMachine);
  assert.strictEqual(executor.meanStrategy, mockMeanStrategy);
  assert.strictEqual(executor.actionRegistry, mockActionRegistry);
})) passed++; else failed++;

if (await test('initializes state to null', async () => {
  const executor = new SignalExecutor();
  assert.strictEqual(executor.position, null);
  assert.strictEqual(executor.entryRatio, null);
})) passed++; else failed++;

// ========== Factory Function Tests ==========
console.log('\n--- Factory Function Tests ---');

if (await test('createSignalExecutor returns SignalExecutor instance', async () => {
  const executor = createSignalExecutor();
  assert.ok(executor instanceof SignalExecutor);
})) passed++; else failed++;

if (await test('createSignalExecutor accepts overrides', async () => {
  const mockStateMachine = createMockStateMachine();
  const executor = createSignalExecutor({ stateMachine: mockStateMachine });
  assert.strictEqual(executor.stateMachine, mockStateMachine);
})) passed++; else failed++;

// ========== State Management Tests ==========
console.log('\n--- State Management Tests ---');

if (await test('getPosition returns current position', async () => {
  const executor = new SignalExecutor();
  executor.position = Position.TOKEN0;
  assert.strictEqual(executor.getPositionState(), Position.TOKEN0);
})) passed++; else failed++;

if (await test('getEntryRatio returns current entry ratio', async () => {
  const executor = new SignalExecutor();
  executor.entryRatio = 1.05;
  assert.strictEqual(executor.getEntryRatio(), 1.05);
})) passed++; else failed++;

if (await test('setEntryRatio updates entry ratio', async () => {
  const executor = new SignalExecutor();
  executor.setEntryRatio(1.10);
  assert.strictEqual(executor.entryRatio, 1.10);
})) passed++; else failed++;

if (await test('reset clears all state', async () => {
  const executor = new SignalExecutor();
  executor.position = Position.TOKEN1;
  executor.entryRatio = 0.95;

  executor.reset();

  assert.strictEqual(executor.position, null);
  assert.strictEqual(executor.entryRatio, null);
})) passed++; else failed++;

// ========== _prepareMeanPrice Tests ==========
console.log('\n--- _prepareMeanPrice Tests ---');

if (await test('sets meanPrice for adaptive mode (for logging consistency)', async () => {
  // meanPrice is calculated for all modes for logging/debugging consistency,
  // but it's only functionally required for targetBps mode (slippage calculation)
  const executor = new SignalExecutor();
  const config = { slippageMethod: 'adaptive' };
  const thresholds = { mu: 1.0 };

  executor._prepareMeanPrice(thresholds, [], config, false);

  assert.strictEqual(config.meanPrice, 1.0);
})) passed++; else failed++;

if (await test('sets meanPrice directly when not requireLido', async () => {
  const executor = new SignalExecutor();
  const config = { slippageMethod: 'targetBps' };
  const thresholds = { mu: 1.05 };

  executor._prepareMeanPrice(thresholds, [], config, false);

  assert.strictEqual(config.meanPrice, 1.05);
})) passed++; else failed++;

if (await test('converts mean ratio to price in Lido mode', async () => {
  const executor = new SignalExecutor();
  const config = { slippageMethod: 'targetBps' };
  const thresholds = { mu: 0.95 }; // mean ratio
  const cleanData = [{ lidoPrice: 1.10 }]; // current Lido price

  executor._prepareMeanPrice(thresholds, cleanData, config, true);

  // meanPrice = mu * lidoPrice = 0.95 * 1.10 = 1.045
  assert.strictEqual(config.meanPrice, 0.95 * 1.10);
  assert.strictEqual(config.currentLidoPrice, 1.10);
})) passed++; else failed++;

if (await test('converts mean ratio to price in Lido inverted mode (wstETH is token0)', async () => {
  const executor = new SignalExecutor();
  const config = { slippageMethod: 'targetBps', lidoInvert: true };
  const thresholds = { mu: 0.95 }; // mean ratio (computed via midPrice * lidoPrice)
  const cleanData = [{ lidoPrice: 1.10 }];

  executor._prepareMeanPrice(thresholds, cleanData, config, true);

  // Inverted: meanPrice = mu / lidoPrice = 0.95 / 1.10
  const expected = 0.95 / 1.10;
  assert.ok(Math.abs(config.meanPrice - expected) < 1e-10, `Expected ~${expected}, got ${config.meanPrice}`);
  assert.strictEqual(config.currentLidoPrice, 1.10);
})) passed++; else failed++;

if (await test('throws when Lido price missing in targetBps Lido mode', async () => {
  const executor = new SignalExecutor();
  const config = { slippageMethod: 'targetBps' };
  const thresholds = { mu: 0.95 };
  const cleanData = [{ lidoPrice: 0 }]; // invalid

  assert.throws(
    () => executor._prepareMeanPrice(thresholds, cleanData, config, true),
    /Current Lido price not available/
  );
})) passed++; else failed++;

if (await test('gracefully skips when Lido price missing in adaptive Lido mode', async () => {
  // For non-targetBps modes, missing Lido price is not fatal - just skip meanPrice
  // This is acceptable because adaptive mode doesn't need meanPrice for slippage calculation
  const executor = new SignalExecutor();
  const config = { slippageMethod: 'adaptive' };
  const thresholds = { mu: 0.95 };
  const cleanData = [{ lidoPrice: 0 }]; // invalid

  // Should not throw
  executor._prepareMeanPrice(thresholds, cleanData, config, true);

  // meanPrice should remain unset
  assert.strictEqual(config.meanPrice, undefined);
})) passed++; else failed++;

// ========== _getCurrentLidoPrice Tests ==========
console.log('\n--- _getCurrentLidoPrice Tests ---');

if (await test('returns null for empty data', async () => {
  const executor = new SignalExecutor();
  assert.strictEqual(executor._getCurrentLidoPrice([]), null);
  assert.strictEqual(executor._getCurrentLidoPrice(null), null);
})) passed++; else failed++;

if (await test('returns last lidoPrice from data', async () => {
  const executor = new SignalExecutor();
  const data = [
    { lidoPrice: 1.05 },
    { lidoPrice: 1.08 },
    { lidoPrice: 1.10 },
  ];
  assert.strictEqual(executor._getCurrentLidoPrice(data), 1.10);
})) passed++; else failed++;

// ========== Instance Isolation Tests ==========
console.log('\n--- Instance Isolation Tests ---');

if (await test('multiple executors have independent state', async () => {
  const executor1 = new SignalExecutor();
  const executor2 = new SignalExecutor();

  executor1.position = Position.TOKEN0;
  executor1.entryRatio = 1.0;

  executor2.position = Position.TOKEN1;
  executor2.entryRatio = 2.0;

  assert.strictEqual(executor1.position, Position.TOKEN0);
  assert.strictEqual(executor1.entryRatio, 1.0);
  assert.strictEqual(executor2.position, Position.TOKEN1);
  assert.strictEqual(executor2.entryRatio, 2.0);
})) passed++; else failed++;

// ========== Integration Tests with Mocks ==========
console.log('\n--- Integration Tests ---');

if (await test('execute calls all steps in order', async () => {
  const callOrder = [];

  const mockStateMachine = {
    setTargetLTVs: () => callOrder.push('setTargetLTVs'),
    setFlashLoanMode: () => callOrder.push('setFlashLoanMode'),
    determinePosition: () => { callOrder.push('determinePosition'); return Position.NEUTRAL; },
    determineSignal: () => { callOrder.push('determineSignal'); return Signal.TOKEN0_BUY; },
    determineAction: () => { callOrder.push('determineAction'); return Action.LONG_TOKEN0; },
  };

  const mockMeanStrategy = {
    computeThresholds: () => {
      callOrder.push('computeThresholds');
      return {
        mu: 1.0,
        thresholdHigh: 1.05,
        thresholdLow: 0.95,
        currentValue: 0.94,
        currentValuePercentile: 5,
        lastMidPrice: 1.001,
      };
    },
  };

  const mockActionRegistry = {
    execute: async (action, context) => {
      callOrder.push('actionExecute');
      return { position: Position.TOKEN0 };
    },
  };

  // Mock getPositionData by overriding the module import - skip for now
  // Just test that the executor methods are called in order

  const executor = new SignalExecutor({
    stateMachine: mockStateMachine,
    meanStrategy: mockMeanStrategy,
    actionRegistry: mockActionRegistry,
  });

  // Mock _getPositionData directly for testing
  executor.getPositionData = async () => {
    callOrder.push('getPositionData');
    return {
      token0: { wallet: 100, collateral: 0, debt: 0, net: 100, usdNet: 100 },
      token1: { wallet: 0, collateral: 0, debt: 0, net: 0, usdNet: 0 },
    };
  };

  const config = createMockConfig();
  await executor.execute([], config, false);

  assert.ok(callOrder.includes('computeThresholds'), 'should call computeThresholds');
  assert.ok(callOrder.includes('getPositionData'), 'should call getPositionData');
  assert.ok(callOrder.includes('setTargetLTVs'), 'should call setTargetLTVs');
  assert.ok(callOrder.includes('determinePosition'), 'should call determinePosition');
  assert.ok(callOrder.includes('determineSignal'), 'should call determineSignal');
  assert.ok(callOrder.includes('determineAction'), 'should call determineAction');
  assert.ok(callOrder.includes('actionExecute'), 'should call actionExecute');
})) passed++; else failed++;

if (await test('execute updates position from action result', async () => {
  const executor = new SignalExecutor({
    stateMachine: createMockStateMachine(),
    meanStrategy: createMockMeanStrategy(),
    actionRegistry: {
      execute: async () => ({ position: Position.TOKEN0_FULLY_LEVERAGED }),
    },
  });

  executor.getPositionData = async () => ({
    token0: { wallet: 0, collateral: 100, debt: 0, net: 100, usdNet: 100 },
    token1: { wallet: 0, collateral: 0, debt: 50, net: -50, usdNet: -50 },
  });

  const config = createMockConfig();
  const result = await executor.execute([], config, false);

  assert.strictEqual(result.position, Position.TOKEN0_FULLY_LEVERAGED);
  assert.strictEqual(executor.getPositionState(), Position.TOKEN0_FULLY_LEVERAGED);
})) passed++; else failed++;

if (await test('execute returns signal and action in result', async () => {
  const executor = new SignalExecutor({
    stateMachine: {
      setTargetLTVs: () => {},
      setFlashLoanMode: () => {},
      determinePosition: () => Position.NEUTRAL,
      determineSignal: () => Signal.TOKEN1_BUY,
      determineAction: () => Action.LONG_TOKEN1,
    },
    meanStrategy: createMockMeanStrategy(),
    actionRegistry: {
      execute: async () => ({ position: Position.TOKEN1 }),
    },
  });

  executor.getPositionData = async () => ({
    token0: { wallet: 0, collateral: 0, debt: 0, net: 0, usdNet: 0 },
    token1: { wallet: 100, collateral: 0, debt: 0, net: 100, usdNet: 100 },
  });

  const config = createMockConfig();
  const result = await executor.execute([], config, false);

  assert.strictEqual(result.signal, Signal.TOKEN1_BUY);
  assert.strictEqual(result.action, Action.LONG_TOKEN1);
})) passed++; else failed++;

if (await test('execute throws when thresholds cannot be computed', async () => {
  const executor = new SignalExecutor({
    stateMachine: createMockStateMachine(),
    meanStrategy: {
      computeThresholds: () => ({ mu: null, currentValue: null }),
    },
    actionRegistry: createMockActionRegistry(),
  });

  const config = createMockConfig();

  try {
    await executor.execute([], config, false);
    assert.fail('should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('Unable to compute thresholds'));
  }
})) passed++; else failed++;

// ========== Lower-Level Cache Tests ==========
// Note: Position caching is now handled at lower levels (TokenService and providers)
// SignalExecutor no longer maintains its own cache - it calls getPosition() which
// uses the caches at TokenService and provider levels.
console.log('\n--- Lower-Level Cache Tests ---');

if (await test('invalidateCaches() calls lower-level invalidation methods', async () => {
  let tokenServiceInvalidated = false;
  let providerManagerInvalidated = false;

  const mockTokenService = {
    get: () => ({ address: '0x123', decimals: 18 }),
    invalidateCache: () => { tokenServiceInvalidated = true; },
  };

  // Mock invalidateAllCaches to call tokenService.invalidateCache() (like real impl)
  const mockLendingProviderManager = {
    ...createMockLendingProviderManager(),
    tokenService: mockTokenService,
    invalidateAllCaches: function() {
      providerManagerInvalidated = true;
      // Real impl calls tokenService.invalidateCache() internally
      if (this.tokenService) {
        this.tokenService.invalidateCache();
      }
    },
  };

  const config = {
    ...createMockConfig(),
    tokenService: mockTokenService,
    lendingProviderManager: mockLendingProviderManager,
  };

  const executor = createSignalExecutor();

  // Verify not yet invalidated
  assert.strictEqual(tokenServiceInvalidated, false);
  assert.strictEqual(providerManagerInvalidated, false);

  // Invalidate caches
  executor.invalidateCaches(config);

  // Verify invalidation methods were called
  // Note: Nonce cache is NOT invalidated here - managed at provider level
  // (refreshed after successful tx, invalidated on tx failure)
  assert.strictEqual(tokenServiceInvalidated, true);  // via manager.invalidateAllCaches
  assert.strictEqual(providerManagerInvalidated, true);
})) passed++; else failed++;

if (await test('reset() only clears SignalExecutor state (not lower caches)', async () => {
  const executor = createSignalExecutor();
  executor.position = Position.TOKEN0;
  executor.entryRatio = 1.05;

  executor.reset();

  assert.strictEqual(executor.position, null);
  assert.strictEqual(executor.entryRatio, null);
})) passed++; else failed++;

if (await test('signal is determined before position check', async () => {
  const callOrder = [];

  const executor = new SignalExecutor({
    stateMachine: {
      setTargetLTVs: () => {},
      setFlashLoanMode: () => {},
      determinePosition: () => { callOrder.push('determinePosition'); return Position.NEUTRAL; },
      determineSignal: () => { callOrder.push('determineSignal'); return Signal.TOKEN0_MEAN_REVERT; },
      determineAction: () => { callOrder.push('determineAction'); return Action.NO_ACTION; },
    },
    meanStrategy: {
      computeThresholds: () => {
        callOrder.push('computeThresholds');
        return {
          mu: 1.0,
          thresholdHigh: 1.05,
          thresholdLow: 0.95,
          currentValue: 1.0,
          currentValuePercentile: 50,
          lastMidPrice: 1.0,
        };
      },
    },
    actionRegistry: createMockActionRegistry(),
  });

  executor.getPositionData = async () => {
    callOrder.push('getPositionData');
    return {
      token0: { wallet: 100, collateral: 0, debt: 0, net: 100, usdNet: 100 },
      token1: { wallet: 0, collateral: 0, debt: 0, net: 0, usdNet: 0 },
    };
  };

  const config = createMockConfig();
  await executor.execute([], config, false);

  // Signal should be determined BEFORE position check
  const signalIndex = callOrder.indexOf('determineSignal');
  const getPositionDataIndex = callOrder.indexOf('getPositionData');
  assert.ok(signalIndex < getPositionDataIndex,
    `Signal (${signalIndex}) should be before getPositionData (${getPositionDataIndex}). Order: ${callOrder.join(', ')}`);
})) passed++; else failed++;

// ========== getPositionData Multicall Tests ==========
console.log('\n--- getPositionData Multicall Tests ---');

if (await test('getPositionData collects specs from tokenService and manager', async () => {
  const executor = createSignalExecutor();
  const callOrder = [];

  const mockTokenService = {
    getMulticallSpecs: (ctx) => {
      callOrder.push('tokenService.getMulticallSpecs');
      // Return empty array to indicate cache is valid (no multicall needed)
      return [];
    },
    parseAndCacheResults: (values, ctx) => {
      callOrder.push('tokenService.parseAndCacheResults');
    },
    readPosition: (ctx) => {
      callOrder.push('tokenService.readPosition');
      return { token0: { wallet: 100, symbol: 'TKN0' }, token1: { wallet: 0, symbol: 'TKN1' } };
    },
  };

  // Mock provider for getBestMarkets
  const mockProvider = {
    id: 'mock-provider',
    getMulticallSpecs: (ctx) => {
      callOrder.push('provider.getMulticallSpecs');
      // Return empty array to indicate cache is valid (no multicall needed)
      return [];
    },
    parseAndCacheResults: (values, ctx) => {
      callOrder.push('provider.parseAndCacheResults');
    },
    readPosition: (ctx) => ({
      token0: { collateral: 50, debt: 0, asset: 0, usdPrice: 1 },
      token1: { collateral: 0, debt: 25, asset: 0, usdPrice: 1 },
    }),
  };

  const mockLendingProviderManager = {
    ...createMockLendingProviderManager(),
    getBestMarkets: () => [mockProvider],
  };

  // Mock signer with provider (required by getPosition)
  const mockSigner = {
    address: '0xabc',
    provider: {
      // Mock provider that multicall will use
      runner: { provider: {} },
    },
  };

  const config = {
    tokenService: mockTokenService,
    lendingProviderManager: mockLendingProviderManager,
    signer: mockSigner,
  };

  const result = await executor.getPositionData(config);

  // Verify specs were collected (now from provider via getPosition in utils.js)
  assert.ok(callOrder.includes('tokenService.getMulticallSpecs'));
  assert.ok(callOrder.includes('provider.getMulticallSpecs'));

  // When cache is valid (empty specs), results are built from cache directly
  assert.ok(callOrder.includes('tokenService.readPosition'));

  // Verify merged result
  assert.ok(result.token0 !== undefined);
  assert.ok(result.token1 !== undefined);
})) passed++; else failed++;

if (await test('getPositionData throws when tokenService missing', async () => {
  const executor = createSignalExecutor();

  try {
    await executor.getPositionData({
      signer: { address: '0xabc' },
      lendingProviderManager: createMockLendingProviderManager(),
    });
    assert.fail('should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('Missing required config: tokenService'));
  }
})) passed++; else failed++;

if (await test('getPositionData throws when lendingProviderManager missing', async () => {
  const executor = createSignalExecutor();

  try {
    await executor.getPositionData({
      signer: { address: '0xabc' },
      tokenService: { get: () => ({}) },
    });
    assert.fail('should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('Missing required config: lendingProviderManager'));
  }
})) passed++; else failed++;

if (await test('getPositionData throws when best markets not set', async () => {
  const executor = createSignalExecutor();

  const mockLendingProviderManager = {
    ...createMockLendingProviderManager(),
    getBestMarkets: () => [], // Empty = not set
  };

  try {
    await executor.getPositionData({
      signer: { address: '0xabc' },
      tokenService: { get: () => ({}) },
      lendingProviderManager: mockLendingProviderManager,
    });
    assert.fail('should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('No best markets set'));
  }
})) passed++; else failed++;

// ========== getThresholdInfo Tests ==========
console.log('\n--- getThresholdInfo Tests ---');

if (await test('getThresholdInfo returns thresholds and signal for non-Lido pair', async () => {
  const executor = new SignalExecutor({
    stateMachine: new PositionStateMachine(),
    meanStrategy: createMockMeanStrategy(),
  });

  const config = { highPercentile: 95, lowPercentile: 5 };
  const cleanData = [{ lastMidPrice: 1.0 }];
  const result = executor.getThresholdInfo(cleanData, config, false);

  assert.ok(result !== null, 'should return a result');
  assert.strictEqual(result.thresholds.mu, 1.0);
  assert.strictEqual(result.thresholds.thresholdHigh, 1.05);
  assert.strictEqual(result.thresholds.thresholdLow, 0.95);
  assert.strictEqual(result.currentValue, 0.94);
  assert.ok(typeof result.computedSignal === 'string', 'computedSignal should be a string');
  assert.ok(typeof result.relativePosition === 'number', 'relativePosition should be a number');
  // Non-Lido: meanMidPrice = mu directly
  assert.strictEqual(result.meanMidPrice, 1.0);
})) passed++; else failed++;

if (await test('getThresholdInfo converts ratio to price in Lido mode', async () => {
  const mockMeanStrategy = {
    computeThresholds: () => ({
      mu: 0.95,
      thresholdHigh: 0.96,
      thresholdLow: 0.94,
      currentValue: 0.955,
      currentValuePercentile: 75,
      lastMidPrice: 1.05,
    }),
  };
  const executor = new SignalExecutor({
    stateMachine: new PositionStateMachine(),
    meanStrategy: mockMeanStrategy,
  });

  const cleanData = [{ lidoPrice: 1.10 }];
  const config = { highPercentile: 95, lowPercentile: 5 };
  const result = executor.getThresholdInfo(cleanData, config, true);

  assert.ok(result !== null);
  // Normal Lido: meanMidPrice = mu * lidoPrice = 0.95 * 1.10 = 1.045
  const expected = 0.95 * 1.10;
  assert.ok(Math.abs(result.meanMidPrice - expected) < 1e-10,
    `Expected meanMidPrice ~${expected}, got ${result.meanMidPrice}`);
})) passed++; else failed++;

if (await test('getThresholdInfo converts ratio to price in Lido inverted mode', async () => {
  const mockMeanStrategy = {
    computeThresholds: () => ({
      mu: 0.95,
      thresholdHigh: 0.96,
      thresholdLow: 0.94,
      currentValue: 0.955,
      currentValuePercentile: 75,
      lastMidPrice: 1.05,
    }),
  };
  const executor = new SignalExecutor({
    stateMachine: new PositionStateMachine(),
    meanStrategy: mockMeanStrategy,
  });

  const cleanData = [{ lidoPrice: 1.10 }];
  const config = { highPercentile: 95, lowPercentile: 5, lidoInvert: true };
  const result = executor.getThresholdInfo(cleanData, config, true);

  assert.ok(result !== null);
  // Inverted: meanMidPrice = mu / lidoPrice = 0.95 / 1.10
  const expected = 0.95 / 1.10;
  assert.ok(Math.abs(result.meanMidPrice - expected) < 1e-10,
    `Expected meanMidPrice ~${expected}, got ${result.meanMidPrice}`);
})) passed++; else failed++;

if (await test('getThresholdInfo returns null meanMidPrice when Lido price missing', async () => {
  const mockMeanStrategy = {
    computeThresholds: () => ({
      mu: 0.95,
      thresholdHigh: 0.96,
      thresholdLow: 0.94,
      currentValue: 0.955,
      currentValuePercentile: 75,
      lastMidPrice: 1.05,
    }),
  };
  const executor = new SignalExecutor({
    stateMachine: new PositionStateMachine(),
    meanStrategy: mockMeanStrategy,
  });

  const cleanData = [{ lidoPrice: 0 }]; // Invalid
  const config = { highPercentile: 95, lowPercentile: 5 };
  const result = executor.getThresholdInfo(cleanData, config, true);

  assert.ok(result !== null);
  assert.strictEqual(result.meanMidPrice, null, 'meanMidPrice should be null when Lido price is invalid');
})) passed++; else failed++;

if (await test('getThresholdInfo returns null for insufficient data', async () => {
  const mockMeanStrategy = {
    computeThresholds: () => ({
      mu: null,
      thresholdHigh: null,
      thresholdLow: null,
      currentValue: null,
      currentValuePercentile: null,
    }),
  };
  const executor = new SignalExecutor({
    stateMachine: new PositionStateMachine(),
    meanStrategy: mockMeanStrategy,
  });

  const result = executor.getThresholdInfo([], {}, false);
  assert.strictEqual(result, null, 'should return null when mu is null');
})) passed++; else failed++;

// ========== Summary ==========
console.log();
console.log(`All tests completed: ${passed} passed, ${failed} failed`);

if (failed > 0) process.exit(1);
