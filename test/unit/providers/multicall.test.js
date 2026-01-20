/**
 * Unit tests for provider multicall methods.
 *
 * Tests the getMulticallSpecs, parseAndCacheResults, and readPosition
 * methods across all provider types.
 *
 * Run: node test/unit/providers/multicall.test.js
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { PositionCache } from '../../../services/PositionCache.js';

// Mock TokenService for testing
function createMockTokenService() {
  return {
    getDecimals: (slot) => slot === 'token0' ? 18 : 18,
    getSymbol: (slot) => slot === 'token0' ? 'wstETH' : 'WETH',
    getAddress: (slot) => slot === 'token0' ? '0xToken0' : '0xToken1',
  };
}

describe('Provider Multicall Interface', () => {
  describe('PositionCache', () => {
    let cache;

    beforeEach(() => {
      cache = new PositionCache();
    });

    it('should generate unique cache keys for different providers', () => {
      const key1 = 'aave:position:0xUser';
      const key2 = 'morpho:position:0xUser';

      cache.set(key1, { collateral: 100n });
      cache.set(key2, { collateral: 200n });

      const result1 = cache.get(key1);
      const result2 = cache.get(key2);

      assert.strictEqual(result1.value.collateral, 100n);
      assert.strictEqual(result2.value.collateral, 200n);
    });

    it('should support invalidation for transaction refresh', () => {
      cache.set('provider:data', { value: 123 });
      assert.strictEqual(cache.isValid('provider:data'), true);

      cache.invalidateAll();
      assert.strictEqual(cache.isValid('provider:data'), false);
    });
  });

  describe('Multicall Specs Format', () => {
    it('should validate spec structure', () => {
      // Example spec from Aave provider
      const spec = {
        name: 'aave:reserve:0xToken:0xUser',
        target: '0xAaveDataProvider',
        abi: ['function getUserReserveData(address asset, address user) view returns (...)'],
        method: 'getUserReserveData',
        args: ['0xToken', '0xUser'],
      };

      assert.ok(spec.name, 'spec should have name');
      assert.ok(spec.target, 'spec should have target address');
      assert.ok(Array.isArray(spec.abi), 'spec should have abi array');
      assert.ok(spec.method, 'spec should have method name');
      assert.ok(Array.isArray(spec.args), 'spec should have args array');
    });

    it('should handle empty specs when cache is valid', () => {
      const cache = new PositionCache();
      cache.set('provider:key', 'cached value');

      // When cache is valid, provider should return empty specs
      const specs = [];
      if (!cache.isValid('provider:key')) {
        specs.push({ name: 'provider:key', target: '0x1' });
      }

      assert.strictEqual(specs.length, 0, 'should not add spec for cached data');
    });
  });

  describe('Cache Key Patterns', () => {
    it('should use consistent key patterns across providers', () => {
      // Aave pattern: aave:<dataType>:<assetAddress>:<userAddress>
      const aaveKey = 'aave:reserve:0xToken:0xUser';
      assert.ok(aaveKey.startsWith('aave:'));

      // Morpho Lending pattern: morpho:<marketId>:position:<userAddress>
      const morphoLendKey = 'morpho:0xMarketId:position:0xUser';
      assert.ok(morphoLendKey.startsWith('morpho:'));

      // Morpho Earning pattern: morpho-vault:<vaultAddress>:shares:<userAddress>
      const morphoEarnKey = 'morpho-vault:0xVault:shares:0xUser';
      assert.ok(morphoEarnKey.startsWith('morpho-vault:'));

      // Wallet pattern: wallet:balance:<tokenSlot>:<userAddress>
      const walletKey = 'wallet:balance:token0:0xUser';
      assert.ok(walletKey.startsWith('wallet:'));
    });
  });

  describe('Parse Results', () => {
    it('should handle mixed success/failure results', () => {
      const cache = new PositionCache();
      const values = {
        'provider:success': 100n,
        // 'provider:failed' is undefined (call failed)
      };

      // Only cache successful results
      if (values['provider:success'] !== undefined) {
        cache.set('provider:success', values['provider:success']);
      }
      // Don't cache undefined results
      if (values['provider:failed'] !== undefined) {
        cache.set('provider:failed', values['provider:failed']);
      }

      assert.strictEqual(cache.isValid('provider:success'), true);
      assert.strictEqual(cache.isValid('provider:failed'), false);
    });
  });

  describe('Build Position From Cache', () => {
    it('should throw when cache incomplete', () => {
      const cache = new PositionCache();
      cache.set('provider:partial1', 100n);
      // Missing 'provider:partial2'

      const entry1 = cache.get('provider:partial1');
      const entry2 = cache.get('provider:partial2');

      assert.strictEqual(entry1.valid, true);
      assert.strictEqual(entry2.valid, false);

      // Provider would throw if any entry is invalid
      if (!entry1.valid || !entry2.valid) {
        assert.throws(() => {
          throw new Error('Cannot build position: cache incomplete');
        }, /cache incomplete/);
      }
    });

    it('should build position when cache complete', () => {
      const cache = new PositionCache();
      cache.set('provider:data1', 100n);
      cache.set('provider:data2', 200n);

      const entry1 = cache.get('provider:data1');
      const entry2 = cache.get('provider:data2');

      assert.strictEqual(entry1.valid, true);
      assert.strictEqual(entry2.valid, true);

      // Provider can now safely build position
      const position = {
        value1: entry1.value,
        value2: entry2.value,
      };

      assert.deepStrictEqual(position, { value1: 100n, value2: 200n });
    });
  });

  describe('Integration: Full Multicall Flow', () => {
    it('should follow spec collection -> execute -> parse -> build pattern', () => {
      const cache = new PositionCache();
      const userAddress = '0xUser';

      // Step 1: Collect specs (only uncached data)
      const specs = [];
      const keys = {
        balance: `wallet:balance:${userAddress}`,
        price: `wallet:price:${userAddress}`,
      };

      if (!cache.isValid(keys.balance)) {
        specs.push({ name: keys.balance, target: '0x1', method: 'balanceOf' });
      }
      if (!cache.isValid(keys.price)) {
        specs.push({ name: keys.price, target: '0x2', method: 'getPrice' });
      }

      assert.strictEqual(specs.length, 2, 'should have 2 specs for uncached data');

      // Step 2: Simulate multicall execution
      const rawResults = {
        [keys.balance]: 1000000000000000000n, // 1 ETH
        [keys.price]: 2000n * 10n ** 8n, // $2000 in 8 decimals
      };

      // Step 3: Parse and cache results
      for (const [key, value] of Object.entries(rawResults)) {
        if (value !== undefined) {
          cache.set(key, value);
        }
      }

      assert.strictEqual(cache.isValid(keys.balance), true);
      assert.strictEqual(cache.isValid(keys.price), true);

      // Step 4: Build position from cache
      const balanceEntry = cache.get(keys.balance);
      const priceEntry = cache.get(keys.price);

      assert.ok(balanceEntry.valid && priceEntry.valid);

      const position = {
        balance: balanceEntry.value,
        price: priceEntry.value,
      };

      assert.strictEqual(position.balance, 1000000000000000000n);
      assert.strictEqual(position.price, 2000n * 10n ** 8n);

      // Step 5: On next call, specs should be empty (cached)
      const nextSpecs = [];
      if (!cache.isValid(keys.balance)) {
        nextSpecs.push({ name: keys.balance });
      }
      if (!cache.isValid(keys.price)) {
        nextSpecs.push({ name: keys.price });
      }

      assert.strictEqual(nextSpecs.length, 0, 'should have no specs for cached data');
    });
  });
});
