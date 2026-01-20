import { describe, it } from 'node:test';
import assert from 'node:assert';
import { PositionCache } from '../../../services/PositionCache.js';

describe('PositionCache', () => {
  describe('basic operations', () => {
    it('should store and retrieve values', () => {
      const cache = new PositionCache();
      cache.set('key1', 'value1');

      const result = cache.get('key1');
      assert.strictEqual(result.valid, true);
      assert.strictEqual(result.value, 'value1');
    });

    it('should return invalid for missing keys', () => {
      const cache = new PositionCache();

      const result = cache.get('missing');
      assert.strictEqual(result.valid, false);
      assert.strictEqual(result.value, undefined);
    });

    it('should check validity with isValid', () => {
      const cache = new PositionCache();

      assert.strictEqual(cache.isValid('missing'), false);

      cache.set('key1', 'value1');
      assert.strictEqual(cache.isValid('key1'), true);
    });
  });

  describe('invalidation', () => {
    it('should invalidate specific keys', () => {
      const cache = new PositionCache();
      cache.set('key1', 'value1');
      cache.set('key2', 'value2');

      cache.invalidate('key1');

      assert.strictEqual(cache.isValid('key1'), false);
      assert.strictEqual(cache.isValid('key2'), true);
    });

    it('should invalidate all keys', () => {
      const cache = new PositionCache();
      cache.set('key1', 'value1');
      cache.set('key2', 'value2');
      cache.set('key3', 'value3');

      cache.invalidateAll();

      assert.strictEqual(cache.isValid('key1'), false);
      assert.strictEqual(cache.isValid('key2'), false);
      assert.strictEqual(cache.isValid('key3'), false);
    });

    it('should keep value after invalidation but mark invalid', () => {
      const cache = new PositionCache();
      cache.set('key1', 'value1');

      cache.invalidate('key1');

      const result = cache.get('key1');
      assert.strictEqual(result.valid, false);
      // Value may still be in map but not accessible as valid
    });
  });

  describe('hasValidData', () => {
    it('should return false for empty cache', () => {
      const cache = new PositionCache();
      assert.strictEqual(cache.hasValidData(), false);
    });

    it('should return true when has valid data', () => {
      const cache = new PositionCache();
      cache.set('key1', 'value1');
      assert.strictEqual(cache.hasValidData(), true);
    });

    it('should return false after invalidateAll', () => {
      const cache = new PositionCache();
      cache.set('key1', 'value1');
      cache.invalidateAll();
      assert.strictEqual(cache.hasValidData(), false);
    });
  });

  describe('getValidKeys', () => {
    it('should return valid keys only', () => {
      const cache = new PositionCache();
      cache.set('key1', 'value1');
      cache.set('key2', 'value2');
      cache.set('key3', 'value3');

      cache.invalidate('key2');

      const validKeys = cache.getValidKeys();
      assert.deepStrictEqual(validKeys.sort(), ['key1', 'key3'].sort());
    });
  });

  describe('clear', () => {
    it('should remove all data', () => {
      const cache = new PositionCache();
      cache.set('key1', 'value1');
      cache.set('key2', 'value2');

      cache.clear();

      assert.strictEqual(cache.hasValidData(), false);
      assert.deepStrictEqual(cache.getValidKeys(), []);
    });
  });

  describe('complex values', () => {
    it('should store BigInt values', () => {
      const cache = new PositionCache();
      cache.set('balance', 1000000000000000000n);

      const result = cache.get('balance');
      assert.strictEqual(result.valid, true);
      assert.strictEqual(result.value, 1000000000000000000n);
    });

    it('should store object values', () => {
      const cache = new PositionCache();
      const data = { collateral: '100', debt: '50', price: 2000 };
      cache.set('position', data);

      const result = cache.get('position');
      assert.strictEqual(result.valid, true);
      assert.deepStrictEqual(result.value, data);
    });

    it('should store array values', () => {
      const cache = new PositionCache();
      const data = [100n, 200n, 300n];
      cache.set('reserves', data);

      const result = cache.get('reserves');
      assert.strictEqual(result.valid, true);
      assert.deepStrictEqual(result.value, data);
    });
  });
});
