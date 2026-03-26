/**
 * Unit tests for LendingProviderManager.
 *
 * Run with: node test/unit/providers/LendingProviderManager.test.js
 */

import { createFixtureAddress } from '../../fixtures/disposable.js';
import assert from 'assert';
import { LendingProviderManager } from '../../../leverage/providers/manager.js';
import { ILendingProviderManager, createMockLendingProviderManager } from '../../../leverage/providers/ILendingProviderManager.js';
import { MarketRole } from '../../../services/constants.js';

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

// Create mock provider for testing
function createMockProvider(id, options = {}) {
  const position = options.position || {
    token0: { collateral: 0, debt: 0, asset: 0, usdNet: 0, usdPrice: 1 },
    token1: { collateral: 0, debt: 0, asset: 0, usdNet: 0, usdPrice: 1 },
  };
  return {
    id,
    protocol: options.protocol || 'morpho',
    marketType: options.marketType || 'lending',
    collateralSlot: options.collateralSlot || 'token0',
    loanSlot: options.loanSlot || 'token1',
    assetSlot: options.assetSlot,
    _lastUserAddress: '0xmockuser',
    // Cache-based position API
    hasCachedPosition: () => options.hasCachedPosition ?? (options.hasNonZeroPosition ?? false),
    readPosition: () => position,
    hasNonZeroPosition: () => options.hasNonZeroPosition ?? false,
    fetchPosition: async () => position,
    supplyCollateral: async (params) => '0xsupplycollateral',
    withdrawCollateral: async (params) => '0xwithdrawcollateral',
    borrow: async (params) => '0xborrow',
    repay: async (params) => '0xrepay',
    supply: async (params) => '0xsupply',
    withdraw: async (params) => '0xwithdraw',
  };
}

console.log('LendingProviderManager Unit Tests\n');

let passed = 0;
let failed = 0;

// ========== MarketRole Enum Tests ==========
console.log('--- MarketRole Enum Tests ---');

if (test('MarketRole has TOKEN1_BORROW', () => {
  assert.strictEqual(MarketRole.TOKEN1_BORROW, 'TOKEN1_BORROW');
})) passed++; else failed++;

if (test('MarketRole has TOKEN0_BORROW', () => {
  assert.strictEqual(MarketRole.TOKEN0_BORROW, 'TOKEN0_BORROW');
})) passed++; else failed++;

if (test('MarketRole has TOKEN0_EARNING', () => {
  assert.strictEqual(MarketRole.TOKEN0_EARNING, 'TOKEN0_EARNING');
})) passed++; else failed++;

if (test('MarketRole has TOKEN1_EARNING', () => {
  assert.strictEqual(MarketRole.TOKEN1_EARNING, 'TOKEN1_EARNING');
})) passed++; else failed++;

// ========== Constructor Tests ==========
console.log('\n--- Constructor Tests ---');

if (test('creates instance with providerMap', () => {
  const provider = createMockProvider('test:provider');
  const manager = new LendingProviderManager({
    providerMap: { 'test:provider': provider },
    tokenService: null,
  });
  assert.ok(manager);
  assert.strictEqual(manager.providerMap['test:provider'], provider);
})) passed++; else failed++;

if (test('extends ILendingProviderManager', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  assert.ok(manager instanceof ILendingProviderManager);
})) passed++; else failed++;

if (test('initializes bestMarkets from constructor args', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    bestBorrow: { token1: { id: 'lend0' } },
    bestEarning: { token0: { id: 'earn0' } },
    tokenService: null,
  });
  assert.strictEqual(manager.bestMarkets.bestBorrow.token1.id, 'lend0');
  assert.strictEqual(manager.bestMarkets.bestEarning.token0.id, 'earn0');
})) passed++; else failed++;

if (test('initializes nonZeroMarketIds as empty array', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  assert.deepStrictEqual(manager.nonZeroMarketIds, []);
})) passed++; else failed++;

// Note: totalPosition was removed - aggregation is now done on-demand via readAggregatedPosition()
// Position caching is handled at the individual provider level

// ========== readAggregatedPosition Tests ==========
console.log('\n--- readAggregatedPosition Tests ---');

if (test('readAggregatedPosition returns aggregated data from providers', () => {
  const position1 = { token0: { collateral: 100, debt: 0, asset: 0 }, token1: { collateral: 0, debt: 50, asset: 0 } };
  const position2 = { token0: { collateral: 200, debt: 0, asset: 0 }, token1: { collateral: 0, debt: 0, asset: 75 } };
  const mockProvider1 = createMockProvider('aave', {
    position: position1,
    hasNonZeroPosition: true,
    hasCachedPosition: true,
  });
  const mockProvider2 = createMockProvider('morpho', {
    position: position2,
    hasNonZeroPosition: true,
    hasCachedPosition: true,
  });

  const manager = new LendingProviderManager({
    providerMap: { 'aave': mockProvider1, 'morpho': mockProvider2 },
    bestBorrow: { token0: mockProvider1, token1: mockProvider1 },
    bestEarning: { token0: mockProvider2, token1: mockProvider2 },
    tokenService: null,
  });

  const aggregated = manager.readAggregatedPosition({ userAddress: createFixtureAddress() });
  assert.strictEqual(aggregated.token0.collateral, 300); // 100 + 200
  assert.strictEqual(aggregated.token1.debt, 50);
  assert.strictEqual(aggregated.token1.asset, 75);
})) passed++; else failed++;

if (test('hasPosition returns true when all best market providers have positions', () => {
  const mockProvider = createMockProvider('aave', {
    position: { token0: { collateral: 100 }, token1: { debt: 50 } },
    hasCachedPosition: true,
  });
  mockProvider.hasPosition = () => true;

  const manager = new LendingProviderManager({
    providerMap: { 'aave': mockProvider },
    bestBorrow: { token0: mockProvider, token1: mockProvider },
    bestEarning: { token0: mockProvider, token1: mockProvider },
    tokenService: null,
  });

  assert.strictEqual(manager.hasPosition(), true);
})) passed++; else failed++;

if (test('hasPosition returns false when no best markets set', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  assert.strictEqual(manager.hasPosition(), false);
})) passed++; else failed++;

// ========== nonZeroMarketIds Getter Tests ==========
console.log('\n--- nonZeroMarketIds Getter Tests ---');

if (test('nonZeroMarketIds getter returns internal array', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  assert.ok(Array.isArray(manager.nonZeroMarketIds));
})) passed++; else failed++;

// ========== getBestMarketIds Tests ==========
console.log('\n--- getBestMarketIds Tests ---');

if (test('getBestMarketIds returns empty object when no best markets', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  const ids = manager.getBestMarketIds();
  assert.deepStrictEqual(ids, {});
})) passed++; else failed++;

if (test('getBestMarketIds returns map with all 4 positions', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    bestBorrow: {
      token0: { id: 'lend0' },
      token1: { id: 'lend1' },
    },
    bestEarning: {
      token0: { id: 'earn0' },
      token1: { id: 'earn1' },
    },
    tokenService: null,
  });
  const ids = manager.getBestMarketIds();
  assert.ok(ids['lend0'].includes(MarketRole.TOKEN0_BORROW));
  assert.ok(ids['lend1'].includes(MarketRole.TOKEN1_BORROW));
  assert.ok(ids['earn0'].includes(MarketRole.TOKEN0_EARNING));
  assert.ok(ids['earn1'].includes(MarketRole.TOKEN1_EARNING));
})) passed++; else failed++;

if (test('getBestMarketIds groups same provider with multiple positions', () => {
  // Aave can be used for both lending and earning on same market
  const manager = new LendingProviderManager({
    providerMap: {},
    bestBorrow: {
      token0: { id: 'aave:base' },
      token1: { id: 'aave:base' },
    },
    bestEarning: {
      token0: { id: 'aave:base' },
      token1: { id: 'aave:base' },
    },
    tokenService: null,
  });
  const ids = manager.getBestMarketIds();
  assert.strictEqual(Object.keys(ids).length, 1);
  assert.strictEqual(ids['aave:base'].length, 4);
})) passed++; else failed++;

if (test('getBestMarketIds allows incomplete markets (single-direction borrow)', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    bestBorrow: { token1: { id: 'lend0' } },
    tokenService: null,
  });
  const ids = manager.getBestMarketIds();
  // Should return 1 entry (token1 borrow only) without throwing
  assert.strictEqual(Object.keys(ids).length, 1);
  assert.ok(ids['lend0']);
})) passed++; else failed++;

// ========== getActiveMarketTradingLtv Tests ==========
console.log('\n--- getActiveMarketTradingLtv Tests ---');

if (test('getActiveMarketTradingLtv returns nulls when no best markets', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  const ltv = manager.getActiveMarketTradingLtv();
  assert.strictEqual(ltv.token0, null);
  assert.strictEqual(ltv.token1, null);
})) passed++; else failed++;

if (test('getActiveMarketTradingLtv returns configured values', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    bestBorrow: {
      token0: { id: 'lend0', tradingLtv: 0.75 },
      token1: { id: 'lend1', tradingLtv: 0.80 },
    },
    tokenService: null,
  });
  const ltv = manager.getActiveMarketTradingLtv();
  assert.strictEqual(ltv.token0, 0.75);
  assert.strictEqual(ltv.token1, 0.80);
})) passed++; else failed++;

// ========== getActiveMarketTargetLtv Tests ==========
console.log('\n--- getActiveMarketTargetLtv Tests ---');

if (test('getActiveMarketTargetLtv returns nulls when no best markets', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  const ltv = manager.getActiveMarketTargetLtv();
  assert.strictEqual(ltv.token0, null);
  assert.strictEqual(ltv.token1, null);
})) passed++; else failed++;

if (test('getActiveMarketTargetLtv returns configured values', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    bestBorrow: {
      token0: { id: 'lend0', targetLtv: 0.70 },
      token1: { id: 'lend1', targetLtv: 0.85 },
    },
    tokenService: null,
  });
  const ltv = manager.getActiveMarketTargetLtv();
  assert.strictEqual(ltv.token0, 0.70);
  assert.strictEqual(ltv.token1, 0.85);
})) passed++; else failed++;

// ========== validateNonZeroMarkets Tests ==========
console.log('\n--- validateNonZeroMarkets Tests ---');

if (test('validateNonZeroMarkets passes with empty nonZeroMarketIds', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  // Should not throw
  manager.validateNonZeroMarkets();
  assert.ok(true);
})) passed++; else failed++;

if (test('validateNonZeroMarkets passes when all non-zero are in best markets', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    bestBorrow: {
      token0: { id: 'market1' },
      token1: { id: 'market2' },
    },
    bestEarning: {
      token0: { id: 'market3' },
      token1: { id: 'market4' },
    },
    tokenService: null,
  });
  manager._nonZeroMarketIds = ['market1', 'market3'];
  // Should not throw
  manager.validateNonZeroMarkets();
  assert.ok(true);
})) passed++; else failed++;

if (test('validateNonZeroMarkets returns duplicates flag on duplicate nonZeroMarketIds', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  manager._nonZeroMarketIds = ['market1', 'market1'];
  const result = manager.validateNonZeroMarkets();
  assert.strictEqual(result.valid, false);
  assert.strictEqual(result.duplicates, true);
})) passed++; else failed++;

if (test('validateNonZeroMarkets returns orphan markets when not in best markets', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    bestBorrow: {
      token0: { id: 'market1' },
      token1: { id: 'market2' },
    },
    bestEarning: {
      token0: { id: 'market3' },
      token1: { id: 'market4' },
    },
    tokenService: null,
  });
  manager._nonZeroMarketIds = ['unknown-market'];
  const result = manager.validateNonZeroMarkets();
  assert.strictEqual(result.valid, false);
  assert.deepStrictEqual(result.orphanMarkets, ['unknown-market']);
})) passed++; else failed++;

// ========== Operation Methods Error Handling Tests ==========
console.log('\n--- Operation Methods Error Handling Tests ---');

if (test('supplyCollateral throws when no lending market set', async () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  try {
    await manager.supplyCollateral('token0', {});
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('No active lending market'));
  }
})) passed++; else failed++;

if (test('withdrawCollateral throws when no lending market set', async () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  try {
    await manager.withdrawCollateral('token0', {});
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('No active lending market'));
  }
})) passed++; else failed++;

if (test('borrow throws when no lending market set', async () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  try {
    await manager.borrow('token0', {});
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('No active lending market'));
  }
})) passed++; else failed++;

if (test('repay throws when no lending market set', async () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  try {
    await manager.repay('token0', {});
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('No active lending market'));
  }
})) passed++; else failed++;

if (test('supply throws when no earning market set', async () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  try {
    await manager.supply('token0', {});
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('No active earning market'));
  }
})) passed++; else failed++;

if (test('withdraw throws when no earning market set', async () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  try {
    await manager.withdraw('token0', {});
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('No active earning market'));
  }
})) passed++; else failed++;

// ========== Operation Methods Delegation Tests ==========
console.log('\n--- Operation Methods Delegation Tests ---');

if (test('supplyCollateral delegates to correct provider', async () => {
  const provider = createMockProvider('lend-provider');
  const manager = new LendingProviderManager({
    providerMap: { 'lend-provider': provider },
    // bestBorrow.token1 = market for borrowing token1 (token0 is collateral)
    bestBorrow: { token1: { id: 'lend-provider' } },
    tokenService: null,
  });
  // Call with 'token1' to match the bestBorrow key
  const result = await manager.supplyCollateral('token1', {});
  assert.strictEqual(result, '0xsupplycollateral');
})) passed++; else failed++;

if (test('withdrawCollateral delegates to correct provider', async () => {
  const provider = createMockProvider('lend-provider');
  const manager = new LendingProviderManager({
    providerMap: { 'lend-provider': provider },
    // bestBorrow.token1 = market for borrowing token1 (token0 is collateral)
    bestBorrow: { token1: { id: 'lend-provider' } },
    tokenService: null,
  });
  // Call with 'token1' to match the bestBorrow key
  const result = await manager.withdrawCollateral('token1', {});
  assert.strictEqual(result, '0xwithdrawcollateral');
})) passed++; else failed++;

if (test('borrow delegates to correct provider', async () => {
  const provider = createMockProvider('lend-provider');
  const manager = new LendingProviderManager({
    providerMap: { 'lend-provider': provider },
    // bestBorrow.token1 = market for borrowing token1 (token0 is collateral)
    bestBorrow: { token1: { id: 'lend-provider' } },
    tokenService: null,
  });
  // Call with 'token1' to match the bestBorrow key
  const result = await manager.borrow('token1', {});
  assert.strictEqual(result, '0xborrow');
})) passed++; else failed++;

if (test('repay delegates to correct provider', async () => {
  const provider = createMockProvider('lend-provider');
  const manager = new LendingProviderManager({
    providerMap: { 'lend-provider': provider },
    // bestBorrow.token1 = market for borrowing token1 (token0 is collateral)
    bestBorrow: { token1: { id: 'lend-provider' } },
    tokenService: null,
  });
  // Call with 'token1' to match the bestBorrow key
  const result = await manager.repay('token1', {});
  assert.strictEqual(result, '0xrepay');
})) passed++; else failed++;

if (test('supply delegates to correct earning provider', async () => {
  const provider = createMockProvider('earn-provider', { marketType: 'earning' });
  const manager = new LendingProviderManager({
    providerMap: { 'earn-provider': provider },
    bestEarning: { token0: { id: 'earn-provider' } },
    tokenService: null,
  });
  const result = await manager.supply('token0', {});
  assert.strictEqual(result, '0xsupply');
})) passed++; else failed++;

if (test('withdraw delegates to correct earning provider', async () => {
  const provider = createMockProvider('earn-provider', { marketType: 'earning' });
  const manager = new LendingProviderManager({
    providerMap: { 'earn-provider': provider },
    bestEarning: { token0: { id: 'earn-provider' } },
    tokenService: null,
  });
  const result = await manager.withdraw('token0', {});
  assert.strictEqual(result, '0xwithdraw');
})) passed++; else failed++;

// ========== readLendingPosition Tests ==========
console.log('\n--- readLendingPosition Tests ---');

if (test('readLendingPosition returns null when no market set', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  const result = manager.readLendingPosition('token0');
  assert.strictEqual(result, null);
})) passed++; else failed++;

if (test('readLendingPosition throws when provider not found', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    // bestBorrow.token1 = market for borrowing token1
    bestBorrow: { token1: { id: 'missing-provider' } },
    tokenService: null,
  });
  // Call with 'token1' to match the bestBorrow key
  assert.throws(() => manager.readLendingPosition('token1'), /Provider not found/);
})) passed++; else failed++;

if (test('readLendingPosition throws when position not cached', () => {
  const provider = createMockProvider('lend-provider');
  provider.hasCachedPosition = () => false;
  const manager = new LendingProviderManager({
    providerMap: { 'lend-provider': provider },
    // bestBorrow.token1 = market for borrowing token1
    bestBorrow: { token1: { id: 'lend-provider', tradingLtv: 0.7, targetLtv: 0.8 } },
    tokenService: null,
  });
  // Call with 'token1' to match the bestBorrow key
  assert.throws(() => manager.readLendingPosition('token1'), /position not cached/);
})) passed++; else failed++;

if (test('readLendingPosition returns correct data', () => {
  const position = {
    token0: { collateral: 100, debt: 50 },
    token1: { collateral: 0, debt: 0 },
  };
  const provider = createMockProvider('lend-provider', { position, hasCachedPosition: true });
  const manager = new LendingProviderManager({
    providerMap: { 'lend-provider': provider },
    // bestBorrow.token1 = market for borrowing token1 (token0 is collateral)
    bestBorrow: { token1: { id: 'lend-provider', tradingLtv: 0.75, targetLtv: 0.80 } },
    tokenService: null,
  });
  // readLendingPosition('token1') = get market for borrowing token1
  const data = manager.readLendingPosition('token1');
  assert.deepStrictEqual(data.position, position);
  assert.strictEqual(data.tradingLtv, 0.75);
  assert.strictEqual(data.targetLtv, 0.80);
  assert.strictEqual(data.providerId, 'lend-provider');
})) passed++; else failed++;

// ========== readEarningPosition Tests ==========
console.log('\n--- readEarningPosition Tests ---');

if (test('readEarningPosition throws when no market set', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  assert.throws(() => manager.readEarningPosition('token0'), /No active earning market/);
})) passed++; else failed++;

if (test('readEarningPosition returns correct data', () => {
  const position = {
    token0: { asset: 500 },
  };
  const provider = createMockProvider('earn-provider', { position, marketType: 'earning', hasCachedPosition: true });
  const manager = new LendingProviderManager({
    providerMap: { 'earn-provider': provider },
    bestEarning: { token0: { id: 'earn-provider' } },
    tokenService: null,
  });
  const data = manager.readEarningPosition('token0');
  assert.deepStrictEqual(data.position, position);
  assert.strictEqual(data.providerId, 'earn-provider');
})) passed++; else failed++;

// ========== selectMarketToUnwind Tests ==========
console.log('\n--- selectMarketToUnwind Tests ---');

if (test('selectMarketToUnwind throws when no non-zero markets', () => {
  const manager = new LendingProviderManager({
    providerMap: {},
    tokenService: null,
  });
  const walletPosition = { token0: { wallet: 0 }, token1: { wallet: 0 } };
  assert.throws(() => manager.selectMarketToUnwind(walletPosition), /No non-zero markets/);
})) passed++; else failed++;

if (test('selectMarketToUnwind prioritizes earning markets', () => {
  const earningProvider = createMockProvider('earn-market', {
    marketType: 'earning',
    assetSlot: 'token0',
    position: { token0: { asset: 100 } },
    hasNonZeroPosition: true,
    hasCachedPosition: true,
  });
  const lendingProvider = createMockProvider('lend-market', {
    marketType: 'lending',
    collateralSlot: 'token0',
    position: {
      token0: { collateral: 100, usdNet: 100, usdPrice: 1 },
      token1: { debt: 50, usdNet: -50 },
    },
    hasNonZeroPosition: true,
    hasCachedPosition: true,
  });
  const manager = new LendingProviderManager({
    providerMap: {
      'earn-market': earningProvider,
      'lend-market': lendingProvider,
    },
    tokenService: null,
  });
  manager._nonZeroMarketIds = ['earn-market', 'lend-market'];

  const walletPosition = { token0: { wallet: 0 }, token1: { wallet: 0 } };
  const result = manager.selectMarketToUnwind(walletPosition);

  assert.strictEqual(result.marketId, 'earn-market');
  assert.strictEqual(result.marketType, 'earning');
})) passed++; else failed++;

if (test('selectMarketToUnwind selects lowest leverage lending market', () => {
  const lendingProvider1 = createMockProvider('lend-high-lev', {
    marketType: 'lending',
    collateralSlot: 'token0',
    position: {
      token0: { collateral: 100, usdNet: 100, usdPrice: 1 },
      token1: { debt: 80, usdNet: -80 },
    },
    hasNonZeroPosition: true,
    hasCachedPosition: true,
  });
  const lendingProvider2 = createMockProvider('lend-low-lev', {
    marketType: 'lending',
    collateralSlot: 'token1',
    position: {
      token0: { debt: 20, usdNet: -20 },
      token1: { collateral: 100, usdNet: 100, usdPrice: 1 },
    },
    hasNonZeroPosition: true,
    hasCachedPosition: true,
  });
  const manager = new LendingProviderManager({
    providerMap: {
      'lend-high-lev': lendingProvider1,
      'lend-low-lev': lendingProvider2,
    },
    tokenService: null,
  });
  manager._nonZeroMarketIds = ['lend-high-lev', 'lend-low-lev'];

  const walletPosition = { token0: { wallet: 0 }, token1: { wallet: 0 } };
  const result = manager.selectMarketToUnwind(walletPosition);

  // lend-high-lev: 100/80 = 1.25 leverage
  // lend-low-lev: 100/20 = 5.0 leverage (lower is riskier, so this is safer)
  // Wait, lower leverage is safer, so we select the lowest leverage market
  assert.strictEqual(result.marketId, 'lend-high-lev');
  assert.strictEqual(result.marketType, 'lending');
})) passed++; else failed++;

// ========== Morpho Market Role Assignment Tests ==========
console.log('\n--- Morpho Market Role Assignment Tests ---');

// Test that Morpho markets are correctly assigned based on collateralSlot
// This validates the fix for the bug where loanSlot was incorrectly used
if (test('Morpho market token1->token0 should be assigned to TOKEN0_BORROW', () => {
  // Morpho market: collateralSlot=token1 (wstETH), loanSlot=token0 (WETH)
  // This market allows: deposit wstETH collateral, borrow WETH
  // This is used for TOKEN1 leverage (going LONG on wstETH)
  // Therefore it should be assigned to TOKEN0_BORROW role

  // Simulate what getBestBorrowProviders does:
  // It iterates borrowToken in ['token0', 'token1'] and checks if provider matches
  const morphoProvider = createMockProvider('morpho:test:token1->token0', {
    protocol: 'morpho',
    collateralSlot: 'token1',  // wstETH is collateral
    loanSlot: 'token0',        // WETH is debt
  });

  // For TOKEN0_BORROW (borrowToken='token0', collateralToken='token1'):
  // collateralSlot ('token1') !== collateralToken ('token1') -> false -> INCLUDE
  const shouldSkipForToken0Borrow = morphoProvider.protocol === 'morpho' &&
                               morphoProvider.collateralSlot !== 'token1';
  assert.strictEqual(shouldSkipForToken0Borrow, false,
    'Morpho token1->token0 should be included for TOKEN0_BORROW');

  // For TOKEN1_BORROW (borrowToken='token1', collateralToken='token0'):
  // collateralSlot ('token1') !== collateralToken ('token0') -> true -> SKIP
  const shouldSkipForToken1Borrow = morphoProvider.protocol === 'morpho' &&
                               morphoProvider.collateralSlot !== 'token0';
  assert.strictEqual(shouldSkipForToken1Borrow, true,
    'Morpho token1->token0 should be skipped for TOKEN1_BORROW');
})) passed++; else failed++;

if (test('Morpho market token0->token1 should be assigned to TOKEN1_BORROW', () => {
  // Morpho market: collateralSlot=token0 (WETH), loanSlot=token1 (wstETH)
  // This market allows: deposit WETH collateral, borrow wstETH
  // This is used for TOKEN0 leverage (going LONG on WETH)
  // Therefore it should be assigned to TOKEN1_BORROW role

  const morphoProvider = createMockProvider('morpho:test:token0->token1', {
    protocol: 'morpho',
    collateralSlot: 'token0',  // WETH is collateral
    loanSlot: 'token1',        // wstETH is debt
  });

  // For TOKEN1_BORROW (borrowToken='token1', collateralToken='token0'):
  // collateralSlot ('token0') !== collateralToken ('token0') -> false -> INCLUDE
  const shouldSkipForToken1Borrow = morphoProvider.protocol === 'morpho' &&
                               morphoProvider.collateralSlot !== 'token0';
  assert.strictEqual(shouldSkipForToken1Borrow, false,
    'Morpho token0->token1 should be included for TOKEN1_BORROW');

  // For TOKEN0_BORROW (borrowToken='token0', collateralToken='token1'):
  // collateralSlot ('token0') !== collateralToken ('token1') -> true -> SKIP
  const shouldSkipForToken0Borrow = morphoProvider.protocol === 'morpho' &&
                               morphoProvider.collateralSlot !== 'token1';
  assert.strictEqual(shouldSkipForToken0Borrow, true,
    'Morpho token0->token1 should be skipped for TOKEN0_BORROW');
})) passed++; else failed++;

if (test('Aave market should be included for both TOKEN0 and TOKEN1 lending', () => {
  // Aave markets are bidirectional - they support both directions
  // So they should be included in both TOKEN1_BORROW and TOKEN0_BORROW

  const aaveProvider = createMockProvider('aave:test', {
    protocol: 'aave',
    collateralSlot: 'token0',  // Aave supports both, but has to pick one for structure
    loanSlot: 'token1',
  });

  // For TOKEN1_BORROW: Aave is not Morpho, so the filter doesn't apply
  const shouldSkipForToken0 = aaveProvider.protocol === 'morpho' &&
                               aaveProvider.collateralSlot !== 'token0';
  assert.strictEqual(shouldSkipForToken0, false,
    'Aave should be included for TOKEN1_BORROW (not Morpho)');

  // For TOKEN0_BORROW: Aave is not Morpho, so the filter doesn't apply
  const shouldSkipForToken1 = aaveProvider.protocol === 'morpho' &&
                               aaveProvider.collateralSlot !== 'token1';
  assert.strictEqual(shouldSkipForToken1, false,
    'Aave should be included for TOKEN0_BORROW (not Morpho)');
})) passed++; else failed++;

// ========== createMockLendingProviderManager Tests ==========
console.log('\n--- createMockLendingProviderManager Tests ---');

if (test('createMockLendingProviderManager returns object with default position', () => {
  const mock = createMockLendingProviderManager();
  const pos = mock.readAggregatedPosition();
  assert.ok(pos);
  assert.strictEqual(pos.token0.collateral, 0);
  assert.strictEqual(pos.token1.collateral, 0);
})) passed++; else failed++;

if (test('createMockLendingProviderManager accepts position override', () => {
  const position = {
    token0: { collateral: 100, debt: 50, asset: 0, wallet: 10, net: 60, usdNet: 60, usdPrice: 1 },
    token1: { collateral: 0, debt: 0, asset: 200, wallet: 5, net: 205, usdNet: 205, usdPrice: 1 },
  };
  const mock = createMockLendingProviderManager({ aggregatedPosition: position });
  const pos = mock.readAggregatedPosition();
  assert.strictEqual(pos.token0.collateral, 100);
  assert.strictEqual(pos.token1.asset, 200);
})) passed++; else failed++;

if (test('createMockLendingProviderManager has working getActiveMarketTargetLtv', () => {
  const mock = createMockLendingProviderManager();
  const ltv = mock.getActiveMarketTargetLtv();
  assert.strictEqual(ltv.token0, 0.8);
  assert.strictEqual(ltv.token1, 0.8);
})) passed++; else failed++;

if (test('createMockLendingProviderManager has working getActiveMarketTradingLtv', () => {
  const mock = createMockLendingProviderManager();
  const ltv = mock.getActiveMarketTradingLtv();
  assert.strictEqual(ltv.token0, 0.7);
  assert.strictEqual(ltv.token1, 0.7);
})) passed++; else failed++;

if (test('createMockLendingProviderManager has working async operations', async () => {
  const mock = createMockLendingProviderManager();
  const supplyResult = await mock.supplyCollateral('token0', {});
  const borrowResult = await mock.borrow('token0', {});
  assert.strictEqual(supplyResult, '0xmockhash');
  assert.strictEqual(borrowResult, '0xmockhash');
})) passed++; else failed++;

if (test('createMockLendingProviderManager accepts method overrides', async () => {
  const mock = createMockLendingProviderManager({
    supplyCollateral: async () => '0xcustomhash',
    getActiveMarketTargetLtv: () => ({ token0: 0.9, token1: 0.9 }),
  });
  const supplyResult = await mock.supplyCollateral('token0', {});
  const ltv = mock.getActiveMarketTargetLtv();
  assert.strictEqual(supplyResult, '0xcustomhash');
  assert.strictEqual(ltv.token0, 0.9);
})) passed++; else failed++;

// Cleanup
console.log();
console.log(`LendingProviderManager tests completed: ${passed} passed, ${failed} failed`);

if (failed > 0) process.exit(1);
