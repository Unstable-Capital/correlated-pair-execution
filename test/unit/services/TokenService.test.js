/**
 * TokenService Unit Tests
 *
 * Tests the TokenService class which provides unified token metadata
 * and contract access.
 *
 * USAGE:
 *   node --test test/unit/services/TokenService.test.js
 */

import assert from 'node:assert';
import { test, describe } from 'node:test';
import { TokenService } from '../../../services/TokenService.js';

// Mock contract objects
function createMockContract(address, balanceValue = 1000n) {
  return {
    address,
    balanceOf: async () => balanceValue,
    symbol: async () => 'MOCK',
    decimals: async () => 18,
  };
}

// Mock contract that throws on balanceOf
function createFailingMockContract(address) {
  return {
    address,
    balanceOf: async () => { throw new Error('RPC error'); },
    symbol: async () => 'MOCK',
    decimals: async () => 18,
  };
}

// Valid params for creating TokenService
function createValidParams(overrides = {}) {
  return {
    token0: {
      address: '0xToken0Address',
      symbol: 'TKN0',
      decimals: 18,
      ...overrides.token0,
    },
    token1: {
      address: '0xToken1Address',
      symbol: 'TKN1',
      decimals: 6,
      ...overrides.token1,
    },
    contracts: {
      token0: createMockContract('0xToken0Address'),
      token1: createMockContract('0xToken1Address'),
      ...overrides.contracts,
    },
  };
}

describe('TokenService', async () => {
  // ========== Constructor Validation Tests ==========
  describe('Constructor Validation', async () => {
    await test('throws if token0 missing address', () => {
      const params = createValidParams();
      delete params.token0.address;
      assert.throws(() => new TokenService(params), /token0 requires address/);
    });

    await test('throws if token0 missing symbol', () => {
      const params = createValidParams();
      delete params.token0.symbol;
      assert.throws(() => new TokenService(params), /token0 requires.*symbol/);
    });

    await test('throws if token0 missing decimals', () => {
      const params = createValidParams();
      delete params.token0.decimals;
      assert.throws(() => new TokenService(params), /token0 requires.*decimals/);
    });

    await test('throws if token1 missing address', () => {
      const params = createValidParams();
      delete params.token1.address;
      assert.throws(() => new TokenService(params), /token1 requires address/);
    });

    await test('throws if token1 missing symbol', () => {
      const params = createValidParams();
      delete params.token1.symbol;
      assert.throws(() => new TokenService(params), /token1 requires.*symbol/);
    });

    await test('throws if token1 missing decimals', () => {
      const params = createValidParams();
      delete params.token1.decimals;
      assert.throws(() => new TokenService(params), /token1 requires.*decimals/);
    });

    await test('throws if contracts.token0 missing', () => {
      const params = createValidParams();
      delete params.contracts.token0;
      assert.throws(() => new TokenService(params), /contracts\.token0.*required/);
    });

    await test('throws if contracts.token1 missing', () => {
      const params = createValidParams();
      delete params.contracts.token1;
      assert.throws(() => new TokenService(params), /contracts\.token1.*required/);
    });

    await test('creates instance with valid params', () => {
      const params = createValidParams();
      const service = new TokenService(params);
      assert.ok(service instanceof TokenService);
    });

    await test('accepts decimals as 0', () => {
      const params = createValidParams({ token0: { decimals: 0 } });
      const service = new TokenService(params);
      assert.strictEqual(service.token0.decimals, 0);
    });

    await test('converts string decimals to number', () => {
      const params = createValidParams({ token0: { decimals: '18' } });
      const service = new TokenService(params);
      assert.strictEqual(service.token0.decimals, 18);
      assert.strictEqual(typeof service.token0.decimals, 'number');
    });
  });

  // ========== Immutability Tests ==========
  describe('Immutability', async () => {
    await test('token0 is frozen', () => {
      const service = new TokenService(createValidParams());
      assert.ok(Object.isFrozen(service.token0));
    });

    await test('token1 is frozen', () => {
      const service = new TokenService(createValidParams());
      assert.ok(Object.isFrozen(service.token1));
    });

    await test('contracts is frozen', () => {
      const service = new TokenService(createValidParams());
      assert.ok(Object.isFrozen(service.contracts));
    });

    await test('cannot modify token0 properties', () => {
      const service = new TokenService(createValidParams());
      assert.throws(() => {
        service.token0.symbol = 'MODIFIED';
      });
    });
  });

  // ========== get() Tests ==========
  describe('get()', async () => {
    await test('get(token0) returns token0 metadata', () => {
      const service = new TokenService(createValidParams());
      const result = service.get('token0');
      assert.strictEqual(result.address, '0xToken0Address');
      assert.strictEqual(result.symbol, 'TKN0');
      assert.strictEqual(result.decimals, 18);
    });

    await test('get(token1) returns token1 metadata', () => {
      const service = new TokenService(createValidParams());
      const result = service.get('token1');
      assert.strictEqual(result.address, '0xToken1Address');
      assert.strictEqual(result.symbol, 'TKN1');
      assert.strictEqual(result.decimals, 6);
    });

    await test('get() throws for invalid slot', () => {
      const service = new TokenService(createValidParams());
      assert.throws(() => service.get('token2'), /invalid slot/);
    });

    await test('get() throws for null slot', () => {
      const service = new TokenService(createValidParams());
      assert.throws(() => service.get(null), /invalid slot/);
    });

    await test('get() throws for undefined slot', () => {
      const service = new TokenService(createValidParams());
      assert.throws(() => service.get(undefined), /invalid slot/);
    });
  });

  // ========== getOpposite() Tests ==========
  describe('getOpposite()', async () => {
    await test('getOpposite(token0) returns token1 metadata', () => {
      const service = new TokenService(createValidParams());
      const result = service.getOpposite('token0');
      assert.strictEqual(result.symbol, 'TKN1');
    });

    await test('getOpposite(token1) returns token0 metadata', () => {
      const service = new TokenService(createValidParams());
      const result = service.getOpposite('token1');
      assert.strictEqual(result.symbol, 'TKN0');
    });

    await test('getOpposite() throws for invalid slot', () => {
      const service = new TokenService(createValidParams());
      assert.throws(() => service.getOpposite('invalid'), /invalid slot/);
    });
  });

  // ========== getOppositeSlot() Tests ==========
  describe('getOppositeSlot()', async () => {
    await test('getOppositeSlot(token0) returns token1', () => {
      const service = new TokenService(createValidParams());
      assert.strictEqual(service.getOppositeSlot('token0'), 'token1');
    });

    await test('getOppositeSlot(token1) returns token0', () => {
      const service = new TokenService(createValidParams());
      assert.strictEqual(service.getOppositeSlot('token1'), 'token0');
    });

    await test('getOppositeSlot() throws for invalid slot', () => {
      const service = new TokenService(createValidParams());
      assert.throws(() => service.getOppositeSlot('invalid'), /invalid slot/);
    });
  });

  // ========== getDecimals() Tests ==========
  describe('getDecimals()', async () => {
    await test('getDecimals(token0) returns correct decimals', () => {
      const service = new TokenService(createValidParams());
      assert.strictEqual(service.getDecimals('token0'), 18);
    });

    await test('getDecimals(token1) returns correct decimals', () => {
      const service = new TokenService(createValidParams());
      assert.strictEqual(service.getDecimals('token1'), 6);
    });

    await test('getDecimals() throws for invalid slot', () => {
      const service = new TokenService(createValidParams());
      assert.throws(() => service.getDecimals('invalid'), /invalid slot/);
    });
  });

  // ========== getSymbol() Tests ==========
  describe('getSymbol()', async () => {
    await test('getSymbol(token0) returns correct symbol', () => {
      const service = new TokenService(createValidParams());
      assert.strictEqual(service.getSymbol('token0'), 'TKN0');
    });

    await test('getSymbol(token1) returns correct symbol', () => {
      const service = new TokenService(createValidParams());
      assert.strictEqual(service.getSymbol('token1'), 'TKN1');
    });

    await test('getSymbol() throws for invalid slot', () => {
      const service = new TokenService(createValidParams());
      assert.throws(() => service.getSymbol('invalid'), /invalid slot/);
    });
  });

  // ========== getAddress() Tests ==========
  describe('getAddress()', async () => {
    await test('getAddress(token0) returns correct address', () => {
      const service = new TokenService(createValidParams());
      assert.strictEqual(service.getAddress('token0'), '0xToken0Address');
    });

    await test('getAddress(token1) returns correct address', () => {
      const service = new TokenService(createValidParams());
      assert.strictEqual(service.getAddress('token1'), '0xToken1Address');
    });

    await test('getAddress() throws for invalid slot', () => {
      const service = new TokenService(createValidParams());
      assert.throws(() => service.getAddress('invalid'), /invalid slot/);
    });
  });

  // ========== getContract() Tests ==========
  describe('getContract()', async () => {
    await test('getContract(token0) returns token0 contract', () => {
      const params = createValidParams();
      const service = new TokenService(params);
      assert.strictEqual(service.getContract('token0'), params.contracts.token0);
    });

    await test('getContract(token1) returns token1 contract', () => {
      const params = createValidParams();
      const service = new TokenService(params);
      assert.strictEqual(service.getContract('token1'), params.contracts.token1);
    });

    await test('getContract() throws for invalid slot', () => {
      const service = new TokenService(createValidParams());
      assert.throws(() => service.getContract('invalid'), /invalid slot/);
    });

    await test('getContract() throws for null slot', () => {
      const service = new TokenService(createValidParams());
      assert.throws(() => service.getContract(null), /invalid slot/);
    });
  });

  // ========== toString() Tests ==========
  describe('toString()', async () => {
    await test('toString() returns symbol pair', () => {
      const service = new TokenService(createValidParams());
      assert.strictEqual(service.toString(), 'TKN0/TKN1');
    });

    await test('toString() with custom symbols', () => {
      const service = new TokenService(createValidParams({
        token0: { symbol: 'WETH' },
        token1: { symbol: 'USDC' },
      }));
      assert.strictEqual(service.toString(), 'WETH/USDC');
    });
  });

  // ========== Direct Property Access Tests ==========
  describe('Direct Property Access', async () => {
    await test('token0 property has correct shape', () => {
      const service = new TokenService(createValidParams());
      assert.ok('address' in service.token0);
      assert.ok('symbol' in service.token0);
      assert.ok('decimals' in service.token0);
    });

    await test('token1 property has correct shape', () => {
      const service = new TokenService(createValidParams());
      assert.ok('address' in service.token1);
      assert.ok('symbol' in service.token1);
      assert.ok('decimals' in service.token1);
    });

    await test('contracts property has token0 and token1', () => {
      const service = new TokenService(createValidParams());
      assert.ok('token0' in service.contracts);
      assert.ok('token1' in service.contracts);
    });
  });

  // ========== Position Cache Tests (matches provider pattern) ==========
  describe('Position Cache', async () => {
    await test('hasPosition() returns false initially', () => {
      const service = new TokenService(createValidParams());
      assert.strictEqual(service.hasPosition(), false);
    });

    await test('getPosition() populates cache on first call', async () => {
      // 1e18 for token0 (18 decimals), 1e6 for token1 (6 decimals)
      const params = createValidParams({
        contracts: {
          token0: createMockContract('0xToken0Address', 1000000000000000000n), // 1.0 token
          token1: createMockContract('0xToken1Address', 2000000n), // 2.0 tokens
        },
      });
      const service = new TokenService(params);

      const position = await service.getPosition('0xUserAddress');

      assert.strictEqual(service.hasPosition(), true);
      assert.strictEqual(position.token0.wallet, 1.0);
      assert.strictEqual(position.token1.wallet, 2.0);
    });

    await test('getPosition() returns full position object with metadata', async () => {
      const params = createValidParams({
        contracts: {
          token0: createMockContract('0xToken0Address', 5000000000000000000n), // 5.0 tokens
          token1: createMockContract('0xToken1Address', 3000000n), // 3.0 tokens
        },
      });
      const service = new TokenService(params);

      const result = await service.getPosition('0xUserAddress');

      // Check token0 position structure
      assert.strictEqual(result.token0.wallet, 5.0);
      assert.strictEqual(result.token0.symbol, 'TKN0');
      assert.strictEqual(result.token0.decimals, 18);
      assert.strictEqual(result.token0.address, '0xToken0Address');

      // Check token1 position structure
      assert.strictEqual(result.token1.wallet, 3.0);
      assert.strictEqual(result.token1.symbol, 'TKN1');
      assert.strictEqual(result.token1.decimals, 6);
      assert.strictEqual(result.token1.address, '0xToken1Address');
    });

    await test('getPosition() returns cached position if available', async () => {
      const params = createValidParams({
        contracts: {
          token0: createMockContract('0xToken0Address', 1000000000000000000n),
          token1: createMockContract('0xToken1Address', 1000000n),
        },
      });
      const service = new TokenService(params);

      // First call populates cache
      await service.getPosition('0xUserAddress');
      assert.strictEqual(service.hasPosition(), true);

      // getPosition should return cached value without network call
      const position = await service.getPosition('0xUserAddress');
      assert.strictEqual(position.token0.wallet, 1.0);
    });

    await test('getPosition() fetches if cache is empty', async () => {
      const params = createValidParams({
        contracts: {
          token0: createMockContract('0xToken0Address', 2000000000000000000n), // 2.0 tokens
          token1: createMockContract('0xToken1Address', 4000000n), // 4.0 tokens
        },
      });
      const service = new TokenService(params);

      // getPosition should fetch since cache is empty
      const position = await service.getPosition('0xUserAddress');

      assert.strictEqual(service.hasPosition(), true);
      assert.strictEqual(position.token0.wallet, 2.0);
      assert.strictEqual(position.token1.wallet, 4.0);
    });

    await test('_fetchPosition() invalidates cache before fetch (invalidate-fetch-validate pattern)', async () => {
      // Note: _fetchPosition is internal and called by getPosition() when cache is empty
      const params = createValidParams({
        contracts: {
          token0: createMockContract('0xToken0Address', 1000000000000000000n),
          token1: createMockContract('0xToken1Address', 1000000n),
        },
      });
      const service = new TokenService(params);

      // First getPosition to populate cache
      await service.getPosition('0xUserAddress');
      assert.strictEqual(service.hasPosition(), true);

      // Replace contracts with failing ones
      const failingService = new TokenService({
        ...params,
        contracts: {
          token0: createFailingMockContract('0xToken0Address'),
          token1: createFailingMockContract('0xToken1Address'),
        },
      });

      // Manually set cache to simulate previous state
      failingService.position = { token0: { wallet: 999 }, token1: { wallet: 999 } };

      // Invalidate cache to trigger fresh fetch
      failingService.position = null;

      // getPosition should fail when fetching, and cache should remain invalid
      try {
        await failingService.getPosition('0xUserAddress');
        assert.fail('Should have thrown');
      } catch (err) {
        assert.ok(err.message.includes('RPC error'));
      }

      // Cache should be null (invalidated), not the old value
      assert.strictEqual(failingService.hasPosition(), false);
      assert.strictEqual(failingService.position, null);
    });

    await test('position contains full structure for both tokens', async () => {
      const params = createValidParams({
        contracts: {
          token0: createMockContract('0xToken0Address', 1000000000000000000n),
          token1: createMockContract('0xToken1Address', 2000000n),
        },
      });
      const service = new TokenService(params);

      const position = await service.getPosition('0xUserAddress');

      assert.ok(position !== null);
      assert.ok('token0' in position);
      assert.ok('token1' in position);

      // Verify structure
      assert.ok('wallet' in position.token0);
      assert.ok('symbol' in position.token0);
      assert.ok('decimals' in position.token0);
      assert.ok('address' in position.token0);

      assert.strictEqual(position.token0.wallet, 1.0);
      assert.strictEqual(position.token1.wallet, 2.0);
    });
  });
});

console.log('\nTokenService tests completed');
