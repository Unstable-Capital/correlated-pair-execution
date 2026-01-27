import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { PositionCache } from '../../../services/PositionCache.js';

describe('LendingProviderManager Flash Loan Caching', () => {
  // Simulate the manager's flash loan cache using PositionCache (matching actual implementation)
  let flashLoanCache;

  function getFlashLoanLiquidity(tokenSlot) {
    const morphoKey = `flashLoan:${tokenSlot}:morpho`;
    const balancerKey = `flashLoan:${tokenSlot}:balancer`;
    const morphoEntry = flashLoanCache.get(morphoKey);
    const balancerEntry = flashLoanCache.get(balancerKey);
    return {
      morpho: morphoEntry.valid ? morphoEntry.value : undefined,
      balancer: balancerEntry.valid ? balancerEntry.value : undefined,
    };
  }

  function getFlashLoanMulticallSpecs() {
    const specs = [];
    const keys = [
      'flashLoan:token0:morpho',
      'flashLoan:token1:morpho',
      'flashLoan:token0:balancer',
      'flashLoan:token1:balancer',
    ];

    // Only add specs for uncached keys (same pattern as providers)
    for (const key of keys) {
      if (!flashLoanCache.isValid(key)) {
        specs.push({ name: key });
      }
    }

    return specs;
  }

  function parseFlashLoanResults(values) {
    const keys = [
      'flashLoan:token0:morpho',
      'flashLoan:token1:morpho',
      'flashLoan:token0:balancer',
      'flashLoan:token1:balancer',
    ];
    for (const key of keys) {
      if (values[key] !== undefined) {
        flashLoanCache.set(key, values[key]);
      }
    }
  }

  function invalidateAllCaches() {
    flashLoanCache.invalidateAll();
  }

  beforeEach(() => {
    flashLoanCache = new PositionCache();
  });

  describe('PositionCache integration', () => {
    it('should start with empty cache', () => {
      assert.strictEqual(flashLoanCache.isValid('flashLoan:token0:morpho'), false);
      assert.strictEqual(flashLoanCache.isValid('flashLoan:token1:morpho'), false);
    });

    it('should return all specs when cache is empty', () => {
      const specs = getFlashLoanMulticallSpecs();
      assert.strictEqual(specs.length, 4);
    });

    it('should return only uncached specs after partial cache', () => {
      // Cache only morpho keys
      parseFlashLoanResults({
        'flashLoan:token0:morpho': 1000n,
        'flashLoan:token1:morpho': 2000n,
      });

      // Should only return balancer specs (uncached)
      const specs = getFlashLoanMulticallSpecs();
      assert.strictEqual(specs.length, 2);
      assert.ok(specs.some(s => s.name === 'flashLoan:token0:balancer'));
      assert.ok(specs.some(s => s.name === 'flashLoan:token1:balancer'));
    });

    it('should return empty specs when all cached', () => {
      parseFlashLoanResults({
        'flashLoan:token0:morpho': 1000n,
        'flashLoan:token1:morpho': 2000n,
        'flashLoan:token0:balancer': 3000n,
        'flashLoan:token1:balancer': 4000n,
      });

      assert.strictEqual(getFlashLoanMulticallSpecs().length, 0);
    });
  });

  describe('getFlashLoanLiquidity', () => {
    it('should return undefined when cache is empty', () => {
      const liquidity = getFlashLoanLiquidity('token0');
      assert.strictEqual(liquidity.morpho, undefined);
      assert.strictEqual(liquidity.balancer, undefined);
    });

    it('should return cached values after parsing', () => {
      parseFlashLoanResults({
        'flashLoan:token0:morpho': 1000n,
        'flashLoan:token0:balancer': 2000n,
        'flashLoan:token1:morpho': 3000n,
        'flashLoan:token1:balancer': 4000n,
      });

      const token0Liquidity = getFlashLoanLiquidity('token0');
      assert.strictEqual(token0Liquidity.morpho, 1000n);
      assert.strictEqual(token0Liquidity.balancer, 2000n);

      const token1Liquidity = getFlashLoanLiquidity('token1');
      assert.strictEqual(token1Liquidity.morpho, 3000n);
      assert.strictEqual(token1Liquidity.balancer, 4000n);
    });

    it('should return undefined after invalidation', () => {
      parseFlashLoanResults({
        'flashLoan:token0:morpho': 1000n,
      });

      invalidateAllCaches();

      const liquidity = getFlashLoanLiquidity('token0');
      assert.strictEqual(liquidity.morpho, undefined);
    });
  });

  describe('parseFlashLoanResults', () => {
    it('should populate cache from multicall results', () => {
      const values = {
        'flashLoan:token0:morpho': 1000n,
        'flashLoan:token1:morpho': 2000n,
        'flashLoan:token0:balancer': 3000n,
        'flashLoan:token1:balancer': 4000n,
      };

      parseFlashLoanResults(values);

      assert.strictEqual(flashLoanCache.get('flashLoan:token0:morpho').value, 1000n);
      assert.strictEqual(flashLoanCache.get('flashLoan:token1:morpho').value, 2000n);
      assert.strictEqual(flashLoanCache.get('flashLoan:token0:balancer').value, 3000n);
      assert.strictEqual(flashLoanCache.get('flashLoan:token1:balancer').value, 4000n);
    });

    it('should handle partial results', () => {
      const values = {
        'flashLoan:token0:morpho': 1000n,
        'flashLoan:token1:balancer': 2000n,
      };

      parseFlashLoanResults(values);

      assert.strictEqual(flashLoanCache.get('flashLoan:token0:morpho').valid, true);
      assert.strictEqual(flashLoanCache.get('flashLoan:token0:balancer').valid, false);
      assert.strictEqual(flashLoanCache.get('flashLoan:token1:morpho').valid, false);
      assert.strictEqual(flashLoanCache.get('flashLoan:token1:balancer').valid, true);
    });
  });

  describe('cache lifecycle', () => {
    it('should follow position caching pattern: fetch once, use cache, invalidate after tx', () => {
      // Step 1: First fetch - should return all specs (cache empty)
      assert.strictEqual(getFlashLoanMulticallSpecs().length, 4);

      // Step 2: Parse results into cache (all keys)
      parseFlashLoanResults({
        'flashLoan:token0:morpho': 1000n,
        'flashLoan:token1:morpho': 2000n,
        'flashLoan:token0:balancer': 3000n,
        'flashLoan:token1:balancer': 4000n,
      });

      // Step 3: Second fetch - should return empty (all cached)
      assert.strictEqual(getFlashLoanMulticallSpecs().length, 0);
      assert.strictEqual(flashLoanCache.isValid('flashLoan:token0:morpho'), true);

      // Step 4: After successful tx, invalidate caches
      invalidateAllCaches();

      // Step 5: Next cycle - should return all specs again (cache invalidated)
      assert.strictEqual(getFlashLoanMulticallSpecs().length, 4);
      assert.strictEqual(flashLoanCache.isValid('flashLoan:token0:morpho'), false);
    });
  });

  describe('selectBestFlashLoanProvider integration', () => {
    it('should use cached liquidity values for provider selection', () => {
      // Simulate what selectBestFlashLoanProvider does with cached values
      parseFlashLoanResults({
        'flashLoan:token0:morpho': 1000000n,  // 1M available
        'flashLoan:token0:balancer': 500000n, // 500k available
      });

      const cachedLiquidity = getFlashLoanLiquidity('token0');

      // selectBestFlashLoanProvider would check:
      // - cachedLiquidity.morpho >= requiredAmount → use Morpho
      // - else cachedLiquidity.balancer >= requiredAmount → use Balancer
      assert.strictEqual(cachedLiquidity.morpho, 1000000n);
      assert.strictEqual(cachedLiquidity.balancer, 500000n);

      // With these cached values, provider selection doesn't need RPC calls
    });
  });
});
