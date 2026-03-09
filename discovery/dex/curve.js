/**
 * Curve DEX adapter for pool discovery.
 *
 * Uses Curve's MetaRegistry (where available) to find pools for correlated
 * token pairs. The MetaRegistry provides a unified
 * `find_pools_for_coins(tokenA, tokenB)` that returns all pool addresses
 * across Curve's various pool types (plain, meta, lending, crypto, etc.).
 *
 * On chains without a MetaRegistry (e.g. Base), the adapter queries
 * individual factory contracts via `find_pool_for_coins(tokenA, tokenB, i)`,
 * iterating the index until ZeroAddress is returned, then deduplicates
 * results across factories.
 *
 * Pool fees are fetched on-chain via each pool's `fee()` view function.
 * Curve fees are denominated as fee / 1e10 (e.g., 4000000 = 0.04%).
 */

import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { IDexAdapter } from './IDexAdapter.js';
import { pairKey, getPoolTvl } from './common.js';

/**
 * Chains with a deployed MetaRegistry contract.
 * Source: https://github.com/curvefi/metaregistry/blob/main/deployments.yaml
 */
const META_REGISTRIES = {
  mainnet: '0xF98B45FA17DE75FB1aD0e7aFD971b0ca00e379fC',
  arbitrum: '0x13526206545e2DC7CcfBaF28dC88F440ce7AD3e0',
};

/**
 * Chains without a MetaRegistry — use individual factory contracts instead.
 * Each factory supports `find_pool_for_coins(from, to, i)` for index-based
 * iteration. Addresses sourced from on-chain pool.factory() calls and
 * cross-referenced with the Curve API pool registry data.
 */
const FACTORY_REGISTRIES = {
  base: [
    '0xd2002373543Ce3527023C75e7518C274A51ce712', // stable-ng (346 pools)
    '0xc9Fe0C63Af9A39402e8a5514f9c43Af0322b665F', // twocrypto (251 pools)
    '0xA5961898870943c68037F6848d2D866Ed2016bcB', // tricrypto (77 pools)
    '0x5EF72230578b3e399E6C6F4F6360edF95e83BBfd', // crypto (34 pools)
  ],
};

/** All chains this adapter supports */
const SUPPORTED_CHAINS = [
  ...Object.keys(META_REGISTRIES),
  ...Object.keys(FACTORY_REGISTRIES),
];

const META_REGISTRY_ABI = [
  'function find_pools_for_coins(address _from, address _to) view returns (address[])',
];

const FACTORY_ABI = [
  'function find_pool_for_coins(address _from, address _to, uint256 i) view returns (address)',
];

/** Max pools to iterate per factory per pair (safety bound) */
const MAX_FACTORY_POOL_ITER = 20;

const POOL_FEE_ABI = [
  'function fee() view returns (uint256)',
];

/** Curve fee divisor: fee() returns value in units of 1e-10 */
const FEE_DIVISOR = 1e10;

/** Default fee in bps if on-chain fee() call fails */
const DEFAULT_FEE_BPS = 4; // 0.04%

/**
 * Convert Curve's raw fee value to basis points.
 * Curve fee is in units of 1e-10, so 4000000 = 0.04% = 4 bps.
 * @param {bigint} rawFee
 * @returns {number}
 */
function curveFeetoBps(rawFee) {
  return Number(rawFee) / (FEE_DIVISOR / 1e4);
}

/**
 * Format fee in bps to human-readable percent string.
 * @param {number} bps
 * @returns {string}
 */
function bpsToPercent(bps) {
  const pct = bps / 100;
  // Avoid trailing zeros: 0.04 → '0.04%', 0.3 → '0.3%', 1 → '1%'
  return `${parseFloat(pct.toFixed(4))}%`;
}

export class CurveAdapter extends IDexAdapter {
  get name() { return 'curve'; }
  get supportedChains() { return SUPPORTED_CHAINS; }

  /**
   * @param {import('../correlation.js').CorrelatedPair[]} pairs
   * @param {string} chain
   * @param {import('ethers').Provider} provider
   * @param {Map<string,number>} tokenPrices
   * @returns {Promise<Map<string, import('./IDexAdapter.js').DexPool[]>>}
   */
  async findPools(pairs, chain, provider, tokenPrices) {
    if (pairs.length === 0) return new Map();

    const hasMetaRegistry = chain in META_REGISTRIES;
    const hasFactories = chain in FACTORY_REGISTRIES;
    if (!hasMetaRegistry && !hasFactories) return new Map();

    // Step 1: Discover pools — either via MetaRegistry or factory iteration
    const foundPools = []; // { pairKey, address, pair }
    const allPoolAddresses = new Set();

    if (hasMetaRegistry) {
      await this._lookupViaMetaRegistry(
        pairs, META_REGISTRIES[chain], provider, foundPools, allPoolAddresses,
      );
    } else {
      await this._lookupViaFactories(
        pairs, FACTORY_REGISTRIES[chain], provider, foundPools, allPoolAddresses,
      );
    }

    if (foundPools.length === 0) return new Map();

    // Step 2: Batch fee() calls for all unique pool addresses
    const feeCalls = [];
    for (const addr of allPoolAddresses) {
      feeCalls.push({
        name: addr,
        target: addr,
        abi: POOL_FEE_ABI,
        method: 'fee',
        args: [],
      });
    }

    const { values: feeResults } = await multicall(provider, feeCalls, {
      allowFailure: true,
      context: 'Curve-PoolFees',
      logErrors: false,
    });

    // Build fee map: pool address → fee in bps
    const feeMap = new Map();
    for (const addr of allPoolAddresses) {
      const rawFee = feeResults[addr];
      if (rawFee != null && rawFee !== 0n) {
        feeMap.set(addr, curveFeetoBps(rawFee));
      } else {
        feeMap.set(addr, DEFAULT_FEE_BPS);
      }
    }

    // Step 3: Group pools by pair for TVL lookup
    const poolsByPair = new Map();
    for (const pool of foundPools) {
      if (!poolsByPair.has(pool.pairKey)) {
        poolsByPair.set(pool.pairKey, { pair: pool.pair, pools: [] });
      }
      poolsByPair.get(pool.pairKey).pools.push(pool);
    }

    // Step 4: Batch TVL lookups per pair
    const result = new Map();
    const tvlPromises = [];

    for (const [key, { pair, pools }] of poolsByPair) {
      const poolAddrs = pools.map((p) => p.address);
      tvlPromises.push(
        getPoolTvl(poolAddrs, pair.token0, pair.token1, provider, tokenPrices)
          .then((tvlMap) => {
            const dexPools = pools.map((p) => {
              const tvl = tvlMap.get(p.address);
              const tvlUsd = tvl?.tvlUsd ?? 0;
              const feeBps = feeMap.get(p.address) ?? DEFAULT_FEE_BPS;
              return {
                dex: 'curve',
                address: p.address,
                fee: feeBps,
                feePercent: bpsToPercent(feeBps),
                tvlUsd,
                token0Reserve: tvl?.token0Reserve ?? '0',
                token1Reserve: tvl?.token1Reserve ?? '0',
                isActive: tvlUsd > 0,
              };
            });

            if (!result.has(key)) {
              result.set(key, []);
            }
            result.get(key).push(...dexPools);
          }),
      );
    }

    await Promise.all(tvlPromises);

    return result;
  }

  /**
   * Look up pools via the MetaRegistry's find_pools_for_coins (returns address[]).
   * Used on chains with a deployed MetaRegistry (mainnet, arbitrum).
   * @private
   */
  async _lookupViaMetaRegistry(pairs, registryAddress, provider, foundPools, allPoolAddresses) {
    const lookupCalls = [];
    for (const pair of pairs) {
      const key = pairKey(pair);
      lookupCalls.push({
        name: key,
        target: registryAddress,
        abi: META_REGISTRY_ABI,
        method: 'find_pools_for_coins',
        args: [pair.token0.address, pair.token1.address],
        _meta: { pairKey: key, pair },
      });
    }

    const { values: lookupResults } = await multicall(provider, lookupCalls, {
      allowFailure: true,
      context: 'Curve-PoolLookup',
      logErrors: false,
    });

    for (const call of lookupCalls) {
      const poolAddresses = lookupResults[call.name];
      if (!poolAddresses || !Array.isArray(poolAddresses)) continue;

      for (const addr of poolAddresses) {
        if (addr && addr !== ethers.ZeroAddress) {
          foundPools.push({
            pairKey: call._meta.pairKey,
            address: addr,
            pair: call._meta.pair,
          });
          allPoolAddresses.add(addr);
        }
      }
    }
  }

  /**
   * Look up pools via individual factory contracts using index-based iteration.
   * Each factory supports `find_pool_for_coins(from, to, i)` which returns
   * one pool address at a time; ZeroAddress signals end of list.
   * Used on chains without a MetaRegistry (e.g. Base).
   * @private
   */
  async _lookupViaFactories(pairs, factoryAddresses, provider, foundPools, allPoolAddresses) {
    // For each pair, query each factory by iterating find_pool_for_coins(from, to, i)
    // starting at i=0. We batch the i=0 calls via multicall, then follow up for
    // any that returned a non-zero result.
    for (const pair of pairs) {
      const key = pairKey(pair);
      const pairPools = new Set(); // deduplicate across factories

      for (const factoryAddr of factoryAddresses) {
        const factory = new ethers.Contract(factoryAddr, FACTORY_ABI, provider);
        for (let i = 0; i < MAX_FACTORY_POOL_ITER; i++) {
          try {
            const poolAddr = await factory['find_pool_for_coins(address,address,uint256)'](
              pair.token0.address, pair.token1.address, i,
            );
            if (!poolAddr || poolAddr === ethers.ZeroAddress) break;
            pairPools.add(poolAddr);
          } catch {
            // End of list or factory doesn't hold this pair
            break;
          }
        }
      }

      for (const addr of pairPools) {
        foundPools.push({ pairKey: key, address: addr, pair });
        allPoolAddresses.add(addr);
      }
    }
  }
}
