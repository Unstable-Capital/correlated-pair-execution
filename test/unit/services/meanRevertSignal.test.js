/**
 * Unit tests for meanRevertSignal.js
 *
 * Run with: node test/unit/services/meanRevertSignal.test.js
 */

import assert from 'assert';
import {
  computeThresholds,
  determinePosition,
  determineAction,
  Signal,
  Position,
  Action,
} from '../../../services/meanRevertSignal.js';
import { MarketRole } from '../../../services/constants.js';

// Test helper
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

// Helper to generate mock clean data
function generateCleanData(count, options = {}) {
  const { basePrice = 1.0, variance = 0.01, lidoPrice = 1.0 } = options;
  const data = [];

  for (let i = 0; i < count; i++) {
    // Generate prices with slight random variance
    const noise = (Math.random() - 0.5) * variance * 2;
    const midPrice = basePrice + noise;

    data.push({
      lastMidPrice: midPrice,
      lidoPrice: lidoPrice,
      timestamp: Date.now() - (count - i) * 60000,
    });
  }

  return data;
}

// Mock LendingProviderManager for position tests
// Now uses provider-based API: getNonZeroProviders() returns provider objects
function createMockLendingProviderManager(positionData, providers = []) {
  return {
    getNonZeroProviders: () => providers,
    readAggregatedPosition: () => positionData,
    getActiveMarketTargetLtv: () => ({ token0: 0.8, token1: 0.8 }),
    selectMarketToUnwind: () => ({
      marketId: 'morpho-market-1',
      token: 'token1',
      marketType: 'lending',
    }),
  };
}

// Helper to create mock provider for position tests
// Now includes determinePosition() method that delegates based on protocol/marketType
function createMockProvider(protocol, marketType, position, marketRoles = []) {
  const provider = {
    id: `${protocol}-${marketType}-mock`,
    protocol,
    marketType,
    position,
    marketRoles,
    hasNonZeroPosition: () => true,
    hasRole: (role) => marketRoles.includes(role),
    determinePosition: function(token0TargetLTV = 0.8, token1TargetLTV = 0.8) {
      // Simplified mock implementation mirroring actual provider behavior
      const pos = this.position;
      if (!pos) return Position.NEUTRAL;

      const t0 = pos.token0 || {};
      const t1 = pos.token1 || {};
      const t0Collateral = Number(t0.collateral ?? 0);
      const t0Debt = Number(t0.debt ?? 0);
      const t0Asset = Number(t0.asset ?? 0);
      const t1Collateral = Number(t1.collateral ?? 0);
      const t1Debt = Number(t1.debt ?? 0);
      const t1Asset = Number(t1.asset ?? 0);

      // Morpho earning: only TOKEN[01]_SUPPLY or NEUTRAL
      if (protocol === 'morpho' && marketType === 'earning') {
        if (this.hasRole(MarketRole.TOKEN0_EARNING) && t0Asset > 0) return Position.TOKEN0_SUPPLY;
        if (this.hasRole(MarketRole.TOKEN1_EARNING) && t1Asset > 0) return Position.TOKEN1_SUPPLY;
        return Position.NEUTRAL;
      }

      // Morpho lending: only TOKEN[01](_FULLY_LEVERAGED) or NEUTRAL
      if (protocol === 'morpho' && marketType === 'lending') {
        const isToken0Lending = this.hasRole(MarketRole.TOKEN1_BORROW);
        const collateral = isToken0Lending ? t0Collateral : t1Collateral;
        const debt = isToken0Lending ? t1Debt : t0Debt;
        if (collateral === 0) return Position.NEUTRAL;
        // Simplified: no LTV check in mock
        return isToken0Lending ? Position.TOKEN0 : Position.TOKEN1;
      }

      // Aave: check for error positions, then valid positions
      if (protocol === 'aave') {
        // Error checks (simplified)
        if (t0Debt > 0 && t1Debt > 0) return Position.BOTH_DEBT_NO_COLLATERAL;
        if (t0Collateral > 0 && t1Collateral > 0) return Position.BOTH_COLLATERAL_NO_DEBT;

        // TOKEN[01]_SUPPLY: asset > 0, has earning role
        if (t0Asset > 0 && t0Collateral === 0 && t0Debt === 0 &&
            t1Asset === 0 && t1Collateral === 0 && t1Debt === 0 &&
            this.hasRole(MarketRole.TOKEN0_EARNING)) {
          return Position.TOKEN0_SUPPLY;
        }
        if (t1Asset > 0 && t1Collateral === 0 && t1Debt === 0 &&
            t0Asset === 0 && t0Collateral === 0 && t0Debt === 0 &&
            this.hasRole(MarketRole.TOKEN1_EARNING)) {
          return Position.TOKEN1_SUPPLY;
        }

        // Leverage positions
        if (t0Collateral > 0 && t1Debt > 0) return Position.TOKEN0;
        if (t1Collateral > 0 && t0Debt > 0) return Position.TOKEN1;
      }

      return Position.NEUTRAL;
    },
  };
  return provider;
}

console.log('meanRevertSignal.js Tests\n');

let passed = 0;
let failed = 0;

// ========== computeThresholds Tests ==========
console.log('--- computeThresholds Tests ---');

if (test('computeThresholds returns null values for empty clean data', () => {
  const result = computeThresholds([], 7, 85, 15, false);
  assert.strictEqual(result.mu, null);
  assert.strictEqual(result.thresholdHigh, null);
  assert.strictEqual(result.thresholdLow, null);
})) passed++; else failed++;

if (test('computeThresholds returns null values for insufficient data (1 record)', () => {
  const cleanData = [{ lastMidPrice: 1.0 }];
  const result = computeThresholds(cleanData, 7, 85, 15, false);
  assert.strictEqual(result.mu, null);
})) passed++; else failed++;

if (test('computeThresholds returns valid thresholds for sufficient data', () => {
  const cleanData = generateCleanData(100, { basePrice: 1.0, variance: 0.01 });
  const result = computeThresholds(cleanData, 7, 85, 15, false);

  assert.ok(result.mu !== null);
  assert.ok(Number.isFinite(result.mu));
  assert.ok(result.thresholdHigh !== null);
  assert.ok(result.thresholdLow !== null);
  assert.ok(result.thresholdHigh > result.thresholdLow);
})) passed++; else failed++;

if (test('computeThresholds returns currentValue as last value', () => {
  const cleanData = [
    { lastMidPrice: 0.99 },
    { lastMidPrice: 1.0 },
    { lastMidPrice: 1.01 },
    { lastMidPrice: 1.02 },
  ];
  const result = computeThresholds(cleanData, 7, 85, 15, false);

  assert.strictEqual(result.currentValue, 1.02);
  assert.strictEqual(result.lastMidPrice, 1.02);
})) passed++; else failed++;

if (test('computeThresholds returns percentile for currentValue', () => {
  const cleanData = generateCleanData(100, { basePrice: 1.0, variance: 0.01 });
  const result = computeThresholds(cleanData, 7, 85, 15, false);

  assert.ok(result.currentValuePercentile !== null);
  assert.ok(result.currentValuePercentile >= 0);
  assert.ok(result.currentValuePercentile <= 100);
})) passed++; else failed++;

if (test('computeThresholds high threshold > low threshold', () => {
  const cleanData = generateCleanData(50, { basePrice: 1.0, variance: 0.01 });
  const result = computeThresholds(cleanData, 7, 85, 15, false);

  assert.ok(result.thresholdHigh > result.thresholdLow);
})) passed++; else failed++;

if (test('computeThresholds in Lido mode calculates ratio', () => {
  const cleanData = [
    { lastMidPrice: 1.10, lidoPrice: 1.0 },
    { lastMidPrice: 1.11, lidoPrice: 1.0 },
    { lastMidPrice: 1.09, lidoPrice: 1.0 },
    { lastMidPrice: 1.10, lidoPrice: 1.0 },
  ];
  const result = computeThresholds(cleanData, 7, 85, 15, true);

  // In Lido mode, values should be lastMidPrice / lidoPrice
  assert.ok(result.mu !== null);
  // Mean should be around 1.1 (avg of 1.10, 1.11, 1.09, 1.10)
  assert.ok(Math.abs(result.mu - 1.1) < 0.02);
})) passed++; else failed++;

if (test('computeThresholds in Lido mode filters out zero lidoPrice', () => {
  const cleanData = [
    { lastMidPrice: 1.0, lidoPrice: 0 }, // Should be filtered
    { lastMidPrice: 1.1, lidoPrice: 1.0 },
    { lastMidPrice: 1.2, lidoPrice: 1.0 },
    { lastMidPrice: 1.1, lidoPrice: 1.0 },
  ];
  const result = computeThresholds(cleanData, 7, 85, 15, true);

  assert.ok(result.mu !== null);
  // Mean should be based on 3 records, not 4
  assert.ok(Math.abs(result.mu - 1.133) < 0.05);
})) passed++; else failed++;

// ========== computeThresholds BPS Mode Tests ==========
// Note: thresholdMethod='bps' controls signal threshold calculation (separate from slippageMethod)
console.log('\n--- computeThresholds BPS Mode Tests ---');

if (test('computeThresholds with thresholdMethod=bps uses BPS-based thresholds', () => {
  const cleanData = generateCleanData(50, { basePrice: 1.0, variance: 0.005 });
  const cfg = { thresholdMethod: 'bps', signalBps: 100 };
  const result = computeThresholds(cleanData, 7, 85, 15, false, null, cfg);

  assert.ok(result.mu !== null);
  // With signalBps=100 (1%), thresholds should be mean +/- 1%
  const expectedHigh = result.mu * 1.01;
  const expectedLow = result.mu * 0.99;

  assert.ok(Math.abs(result.thresholdHigh - expectedHigh) < 0.001);
  assert.ok(Math.abs(result.thresholdLow - expectedLow) < 0.001);
})) passed++; else failed++;

if (test('computeThresholds with thresholdMethod=bps requires signalBps', () => {
  const cleanData = generateCleanData(50, { basePrice: 1.0, variance: 0.005 });
  const cfg = { thresholdMethod: 'bps' }; // Missing signalBps

  try {
    computeThresholds(cleanData, 7, 85, 15, false, null, cfg);
    assert.fail('Should have thrown an error');
  } catch (err) {
    assert.ok(err.message.includes('signalBps'));
  }
})) passed++; else failed++;

// ========== determinePosition Tests ==========
console.log('\n--- determinePosition Tests ---');

if (test('determinePosition returns NEUTRAL for no providers (empty position)', () => {
  const positionData = {
    token0: { collateral: 0, debt: 0, net: 100, wallet: 100, usdPrice: 2500 },
    token1: { collateral: 0, debt: 0, net: 100, wallet: 100, usdPrice: 1 },
  };
  const lpm = createMockLendingProviderManager(positionData, []);

  const result = determinePosition(lpm, 0.8, 0.8);
  assert.strictEqual(result, Position.NEUTRAL);
})) passed++; else failed++;

if (test('determinePosition returns NEUTRAL for no collateral or debt', () => {
  const positionData = {
    token0: { collateral: 0, debt: 0, net: 100, wallet: 100, usdPrice: 2500 },
    token1: { collateral: 0, debt: 0, net: 100, wallet: 100, usdPrice: 1 },
  };
  const lpm = createMockLendingProviderManager(positionData, []);

  const result = determinePosition(lpm, 0.8, 0.8);
  assert.strictEqual(result, Position.NEUTRAL);
})) passed++; else failed++;

if (test('determinePosition returns TOKEN0_SUPPLY for Aave token0 supply (asset field, best earning)', () => {
  // Aave now uses asset field for pure supply positions (no debt)
  // Provider must have TOKEN0_EARNING role to return TOKEN0_SUPPLY
  const positionData = {
    token0: { collateral: 0, debt: 0, asset: 1000, net: 1100, wallet: 100, usdPrice: 2500 },
    token1: { collateral: 0, debt: 0, asset: 0, net: 100, wallet: 100, usdPrice: 1 },
  };
  const providers = [createMockProvider('aave', 'both', positionData, [MarketRole.TOKEN0_EARNING])];
  const lpm = createMockLendingProviderManager(positionData, providers);

  const result = determinePosition(lpm, 0.8, 0.8);
  assert.strictEqual(result, Position.TOKEN0_SUPPLY);
})) passed++; else failed++;

if (test('determinePosition returns TOKEN1_SUPPLY for Aave token1 supply (asset field, best earning)', () => {
  // Aave now uses asset field for pure supply positions (no debt)
  // Provider must have TOKEN1_EARNING role to return TOKEN1_SUPPLY
  const positionData = {
    token0: { collateral: 0, debt: 0, asset: 0, net: 100, wallet: 100, usdPrice: 2500 },
    token1: { collateral: 0, debt: 0, asset: 1000, net: 1100, wallet: 100, usdPrice: 1 },
  };
  const providers = [createMockProvider('aave', 'both', positionData, [MarketRole.TOKEN1_EARNING])];
  const lpm = createMockLendingProviderManager(positionData, providers);

  const result = determinePosition(lpm, 0.8, 0.8);
  assert.strictEqual(result, Position.TOKEN1_SUPPLY);
})) passed++; else failed++;

if (test('determinePosition returns TOKEN0 for token0 leveraged position', () => {
  // Token0 collateral, token1 debt = leveraged long token0
  const positionData = {
    token0: { collateral: 1000, debt: 0, asset: 0, net: 1100, wallet: 100, usdPrice: 2500, usdNet: 2750000 },
    token1: { collateral: 0, debt: 500, asset: 0, net: -400, wallet: 100, usdPrice: 1, usdNet: -400 },
  };
  const providers = [createMockProvider('morpho', 'lending', positionData, [MarketRole.TOKEN1_BORROW])];
  const lpm = createMockLendingProviderManager(positionData, providers);

  const result = determinePosition(lpm, 0.8, 0.8);
  assert.strictEqual(result, Position.TOKEN0);
})) passed++; else failed++;

if (test('determinePosition returns TOKEN1 for token1 leveraged position', () => {
  // Token1 collateral, token0 debt = leveraged long token1
  const positionData = {
    token0: { collateral: 0, debt: 0.2, asset: 0, net: -0.2, wallet: 0.0, usdPrice: 2500, usdNet: -500 },
    token1: { collateral: 1000, debt: 0, asset: 0, net: 1000, wallet: 0, usdPrice: 1, usdNet: 1000 },
  };
  const providers = [createMockProvider('morpho', 'lending', positionData, [MarketRole.TOKEN0_BORROW])];
  const lpm = createMockLendingProviderManager(positionData, providers);

  const result = determinePosition(lpm, 0.8, 0.8);
  assert.strictEqual(result, Position.TOKEN1);
})) passed++; else failed++;

if (test('determinePosition returns MULTI_MARKET for multiple active providers', () => {
  const positionData1 = {
    token0: { collateral: 0, debt: 0, asset: 1000, net: 1100, usdPrice: 2500 },
    token1: { collateral: 0, debt: 0, asset: 0, net: 100, usdPrice: 1 },
  };
  const positionData2 = {
    token0: { collateral: 0, debt: 0, asset: 0, net: 100, usdPrice: 2500 },
    token1: { collateral: 0, debt: 0, asset: 500, net: 500, usdPrice: 1 },
  };
  // Two active providers
  const providers = [
    createMockProvider('morpho', 'earning', positionData1, [MarketRole.TOKEN0_EARNING]),
    createMockProvider('morpho', 'earning', positionData2, [MarketRole.TOKEN1_EARNING]),
  ];
  const lpm = createMockLendingProviderManager(positionData1, providers);

  const result = determinePosition(lpm, 0.8, 0.8);
  assert.strictEqual(result, Position.MULTI_MARKET);
})) passed++; else failed++;

// ========== Protocol-aware Position Tests ==========
console.log('\n--- Protocol-aware Position Tests ---');

if (test('determinePosition returns TOKEN0 for Morpho lending collateral (no debt)', () => {
  const positionData = {
    token0: { collateral: 1000, debt: 0, asset: 0, net: 1100, wallet: 100, usdPrice: 2500 },
    token1: { collateral: 0, debt: 0, asset: 0, net: 100, wallet: 100, usdPrice: 1 },
  };
  // Morpho lending market with TOKEN1_BORROW role
  const providers = [createMockProvider('morpho', 'lending', positionData, [MarketRole.TOKEN1_BORROW])];
  const lpm = createMockLendingProviderManager(positionData, providers);

  const result = determinePosition(lpm, 0.8, 0.8);
  assert.strictEqual(result, Position.TOKEN0);
})) passed++; else failed++;

if (test('determinePosition returns TOKEN1 for Morpho lending collateral (no debt)', () => {
  const positionData = {
    token0: { collateral: 0, debt: 0, asset: 0, net: 100, wallet: 100, usdPrice: 2500 },
    token1: { collateral: 1000, debt: 0, asset: 0, net: 1100, wallet: 100, usdPrice: 1 },
  };
  // Morpho lending market with TOKEN0_BORROW role
  const providers = [createMockProvider('morpho', 'lending', positionData, [MarketRole.TOKEN0_BORROW])];
  const lpm = createMockLendingProviderManager(positionData, providers);

  const result = determinePosition(lpm, 0.8, 0.8);
  assert.strictEqual(result, Position.TOKEN1);
})) passed++; else failed++;

if (test('determinePosition returns TOKEN0_SUPPLY for Aave supply (asset field, best earning)', () => {
  // In the new architecture, Aave converts collateral→asset in fetchProtocolPosition when no debt
  // Provider must have TOKEN0_EARNING role to return TOKEN0_SUPPLY
  const positionData = {
    token0: { collateral: 0, debt: 0, asset: 1000, net: 1100, wallet: 100, usdPrice: 2500 },
    token1: { collateral: 0, debt: 0, asset: 0, net: 100, wallet: 100, usdPrice: 1 },
  };
  // Aave market with TOKEN0_EARNING role
  const providers = [createMockProvider('aave', 'both', positionData, [MarketRole.TOKEN0_EARNING])];
  const lpm = createMockLendingProviderManager(positionData, providers);

  const result = determinePosition(lpm, 0.8, 0.8);
  assert.strictEqual(result, Position.TOKEN0_SUPPLY);
})) passed++; else failed++;

if (test('determinePosition returns TOKEN0_SUPPLY for Morpho earning vault (asset > 0)', () => {
  const positionData = {
    token0: { collateral: 0, debt: 0, asset: 1000, net: 1100, wallet: 100, usdPrice: 2500 },
    token1: { collateral: 0, debt: 0, asset: 0, net: 100, wallet: 100, usdPrice: 1 },
  };
  // Morpho earning vault with TOKEN0_EARNING role
  const providers = [createMockProvider('morpho', 'earning', positionData, [MarketRole.TOKEN0_EARNING])];
  const lpm = createMockLendingProviderManager(positionData, providers);

  const result = determinePosition(lpm, 0.8, 0.8);
  assert.strictEqual(result, Position.TOKEN0_SUPPLY);
})) passed++; else failed++;

if (test('determinePosition returns TOKEN1_SUPPLY for Morpho earning vault (asset > 0)', () => {
  const positionData = {
    token0: { collateral: 0, debt: 0, asset: 0, net: 100, wallet: 100, usdPrice: 2500 },
    token1: { collateral: 0, debt: 0, asset: 1000, net: 1100, wallet: 100, usdPrice: 1 },
  };
  // Morpho earning vault with TOKEN1_EARNING role
  const providers = [createMockProvider('morpho', 'earning', positionData, [MarketRole.TOKEN1_EARNING])];
  const lpm = createMockLendingProviderManager(positionData, providers);

  const result = determinePosition(lpm, 0.8, 0.8);
  assert.strictEqual(result, Position.TOKEN1_SUPPLY);
})) passed++; else failed++;

// ========== determineAction Tests ==========
console.log('\n--- determineAction Tests ---');

if (test('determineAction returns LONG_TOKEN0 for NEUTRAL with TOKEN0_BUY', () => {
  // TOKEN0_BUY from NEUTRAL goes directly to leverage
  const result = determineAction(Position.NEUTRAL, Signal.TOKEN0_BUY);
  assert.strictEqual(result, Action.LONG_TOKEN0);
})) passed++; else failed++;

if (test('determineAction returns LONG_TOKEN1 for NEUTRAL with TOKEN1_BUY', () => {
  // TOKEN1_BUY from NEUTRAL goes directly to leverage
  const result = determineAction(Position.NEUTRAL, Signal.TOKEN1_BUY);
  assert.strictEqual(result, Action.LONG_TOKEN1);
})) passed++; else failed++;

if (test('determineAction returns TOKEN0_WITHDRAW from TOKEN0_SUPPLY with TOKEN0_BUY (withdraw first)', () => {
  // SUPPLY positions must WITHDRAW first to go NEUTRAL, then leverage on next cycle
  const result = determineAction(Position.TOKEN0_SUPPLY, Signal.TOKEN0_BUY);
  assert.strictEqual(result, Action.TOKEN0_WITHDRAW);
})) passed++; else failed++;

if (test('determineAction returns TOKEN1_WITHDRAW from TOKEN1_SUPPLY with TOKEN1_BUY (withdraw first)', () => {
  // SUPPLY positions must WITHDRAW first to go NEUTRAL, then leverage on next cycle
  const result = determineAction(Position.TOKEN1_SUPPLY, Signal.TOKEN1_BUY);
  assert.strictEqual(result, Action.TOKEN1_WITHDRAW);
})) passed++; else failed++;

if (test('determineAction returns CLOSE_LONG_TOKEN0 from TOKEN0 with TOKEN0_MEAN_REVERT', () => {
  const result = determineAction(Position.TOKEN0, Signal.TOKEN0_MEAN_REVERT);
  assert.strictEqual(result, Action.CLOSE_LONG_TOKEN0);
})) passed++; else failed++;

if (test('determineAction returns CLOSE_LONG_TOKEN1 from TOKEN1 with TOKEN1_MEAN_REVERT', () => {
  const result = determineAction(Position.TOKEN1, Signal.TOKEN1_MEAN_REVERT);
  assert.strictEqual(result, Action.CLOSE_LONG_TOKEN1);
})) passed++; else failed++;

if (test('determineAction returns LONG_TOKEN0 for TOKEN0 with TOKEN0_BUY (can leverage more)', () => {
  const result = determineAction(Position.TOKEN0, Signal.TOKEN0_BUY);
  // TOKEN0 position can still leverage more
  assert.strictEqual(result, Action.LONG_TOKEN0);
})) passed++; else failed++;

if (test('determineAction throws for MULTI_MARKET without lendingProviderManager', () => {
  try {
    determineAction(Position.MULTI_MARKET, Signal.TOKEN0_BUY);
    assert.fail('Should have thrown an error');
  } catch (err) {
    assert.ok(err.message.includes('MULTI_MARKET'));
  }
})) passed++; else failed++;

if (test('determineAction handles MULTI_MARKET with provider (earning market)', () => {
  const lpm = {
    selectMarketToUnwind: (walletPosition) => ({
      marketId: 'morpho-vault-1',
      marketType: 'earning',
      token: 'token0',
    }),
  };
  const walletPosition = { token0: { wallet: 100 }, token1: { wallet: 100 } };

  const result = determineAction(Position.MULTI_MARKET, Signal.TOKEN0_BUY, lpm, walletPosition);
  // Should return TOKEN0_WITHDRAW for unwinding an earning market
  assert.strictEqual(result, Action.TOKEN0_WITHDRAW);
})) passed++; else failed++;

if (test('determineAction handles MULTI_MARKET with provider (lending market)', () => {
  const lpm = {
    selectMarketToUnwind: (walletPosition) => ({
      marketId: 'morpho-market-1',
      marketType: 'lending',
      token: 'token1',
    }),
  };
  const walletPosition = { token0: { wallet: 100 }, token1: { wallet: 100 } };

  const result = determineAction(Position.MULTI_MARKET, Signal.TOKEN0_BUY, lpm, walletPosition);
  // Should return CLOSE_LONG_TOKEN1 for unwinding a lending market
  assert.strictEqual(result, Action.CLOSE_LONG_TOKEN1);
})) passed++; else failed++;

// ========== Signal/Position/Action Re-exports Tests ==========
console.log('\n--- Enum Re-exports Tests ---');

if (test('Signal enum is correctly re-exported', () => {
  assert.ok(Signal.TOKEN0_BUY);
  assert.ok(Signal.TOKEN1_BUY);
  assert.ok(Signal.TOKEN0_MEAN_REVERT);
  assert.ok(Signal.TOKEN1_MEAN_REVERT);
})) passed++; else failed++;

if (test('Position enum is correctly re-exported', () => {
  assert.ok(Position.TOKEN0);
  assert.ok(Position.TOKEN1);
  assert.ok(Position.NEUTRAL);
  assert.ok(Position.TOKEN0_FULLY_LEVERAGED);
  assert.ok(Position.MULTI_MARKET);
})) passed++; else failed++;

if (test('Action enum is correctly re-exported', () => {
  assert.ok(Action.LONG_TOKEN0);
  assert.ok(Action.LONG_TOKEN1);
  assert.ok(Action.CLOSE_LONG_TOKEN0);
  assert.ok(Action.CLOSE_LONG_TOKEN1);
  assert.ok(Action.NO_ACTION);
})) passed++; else failed++;

// ========== Edge Cases ==========
console.log('\n--- Edge Cases ---');

if (test('computeThresholds handles data with zero/negative prices', () => {
  const cleanData = [
    { lastMidPrice: 0 },     // Should be filtered
    { lastMidPrice: -1 },    // Should be filtered
    { lastMidPrice: 1.0 },
    { lastMidPrice: 1.1 },
    { lastMidPrice: 1.05 },
  ];
  const result = computeThresholds(cleanData, 7, 85, 15, false);

  // Only 3 valid records
  assert.ok(result.mu !== null);
})) passed++; else failed++;

if (test('computeThresholds handles very stable data (zero variance)', () => {
  const cleanData = [
    { lastMidPrice: 1.0 },
    { lastMidPrice: 1.0 },
    { lastMidPrice: 1.0 },
    { lastMidPrice: 1.0 },
  ];
  const result = computeThresholds(cleanData, 7, 85, 15, false);

  // Mean should be exactly 1.0
  assert.strictEqual(result.mu, 1.0);
  // With zero variance, percentile defaults to 50
  assert.strictEqual(result.currentValuePercentile, 50);
})) passed++; else failed++;

// ========== Summary ==========
console.log('\n--- Summary ---');
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);

if (failed > 0) {
  process.exitCode = 1;
}
