/**
 * Multi-DEX pool discovery — loads all adapters, filters by chain,
 * runs them in parallel, and merges results by pairKey.
 */

import { UniswapV3Adapter } from './uniswapV3.js';
import { UniswapV2Adapter } from './uniswapV2.js';
import { AerodromeAdapter } from './aerodrome.js';
import { CamelotAdapter } from './camelot.js';
import { CurveAdapter } from './curve.js';
import { PancakeSwapV3Adapter } from './pancakeswapV3.js';
import { FluidAdapter } from './fluid.js';
import { UniswapV4Adapter } from './uniswapV4.js';
import { BalancerAdapter } from './balancer.js';
import { SushiswapV3Adapter } from './sushiswapV3.js';
import { AerodromeSlipstreamAdapter } from './aerodromeSlipstream.js';

export { pairKey } from './common.js';

/** All registered DEX adapters */
const ALL_ADAPTERS = [
  new UniswapV3Adapter(),
  new UniswapV4Adapter(),
  new UniswapV2Adapter(),
  new AerodromeAdapter(),
  new CamelotAdapter(),
  new CurveAdapter(),
  new PancakeSwapV3Adapter(),
  new FluidAdapter(),
  new BalancerAdapter(),
  new SushiswapV3Adapter(),
  new AerodromeSlipstreamAdapter(),
];

/**
 * Find DEX pools across all supported adapters for a given chain.
 *
 * @param {import('../correlation.js').CorrelatedPair[]} pairs - Correlated token pairs
 * @param {string} chain - Chain name (e.g., 'base', 'mainnet', 'arbitrum')
 * @param {import('ethers').Provider} provider - Ethers provider
 * @param {Map<string,number>} tokenPrices - Lowercase address → USD price
 * @returns {Promise<Map<string, import('./IDexAdapter.js').DexPool[]>>} Map from pairKey to pool array
 */
export async function findDexPools(pairs, chain, provider, tokenPrices) {
  if (pairs.length === 0) return new Map();

  // Filter adapters to those that support this chain
  const chainAdapters = ALL_ADAPTERS.filter((a) => a.supportedChains.includes(chain));

  if (chainAdapters.length === 0) {
    console.warn(`[DEX] No adapters support chain "${chain}"`);
    return new Map();
  }

  console.log(`[DEX] Scanning ${chainAdapters.length} DEX(es) on ${chain}: ${chainAdapters.map((a) => a.name).join(', ')}`);

  // Run all adapters in parallel
  const results = await Promise.allSettled(
    chainAdapters.map(async (adapter) => {
      try {
        const pools = await adapter.findPools(pairs, chain, provider, tokenPrices);
        const totalPools = [...pools.values()].reduce((sum, arr) => sum + arr.length, 0);
        console.log(`[DEX] ${adapter.name}: found ${totalPools} pools across ${pools.size} pairs`);
        return { name: adapter.name, pools };
      } catch (err) {
        console.error(`[DEX] ${adapter.name} failed: ${err.message}`);
        return { name: adapter.name, pools: new Map() };
      }
    }),
  );

  // Merge all adapter results by pairKey
  const merged = new Map();
  for (const result of results) {
    const poolMap = result.status === 'fulfilled' ? result.value.pools : new Map();
    for (const [key, pools] of poolMap) {
      if (!merged.has(key)) {
        merged.set(key, []);
      }
      merged.get(key).push(...pools);
    }
  }

  // Sort pools within each pair by TVL descending
  for (const [, pools] of merged) {
    pools.sort((a, b) => (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0));
  }

  return merged;
}

/**
 * Get a specific DEX adapter by name.
 * Accepts 'balancer-v2' and 'balancer-v3' as aliases for the unified 'balancer' adapter.
 * @param {string} name - Adapter name (e.g., 'uniswap-v3', 'balancer', 'balancer-v2')
 * @returns {import('./IDexAdapter.js').IDexAdapter|undefined}
 */
export function getDexAdapter(name) {
  // Map legacy names to unified adapter
  const lookup = (name === 'balancer-v2' || name === 'balancer-v3') ? 'balancer' : name;
  return ALL_ADAPTERS.find((a) => a.name === lookup);
}

/**
 * Get all DEX adapters that support a given chain.
 * @param {string} chain - Chain name
 * @returns {import('./IDexAdapter.js').IDexAdapter[]}
 */
export function getDexAdaptersForChain(chain) {
  return ALL_ADAPTERS.filter((a) => a.supportedChains.includes(chain));
}
