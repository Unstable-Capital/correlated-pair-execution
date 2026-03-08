/**
 * Aerodrome DEX adapter for pool discovery (Base only).
 *
 * Aerodrome is a Velodrome V2 fork and the #1 DEX on Base by TVL.
 * It has two pool types per pair:
 *   - stable (optimized for correlated assets, 0.01% fee)
 *   - volatile (standard AMM, 0.3% fee)
 *
 * Both types are queried for each pair.
 */

import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { IDexAdapter } from './IDexAdapter.js';
import { pairKey, getPoolTvl } from './common.js';

const AERODROME_FACTORIES = {
  base: '0x420DD381b31aEf6683db6B902084cB0FFECe40Da',
};

const FACTORY_ABI = [
  'function getPool(address tokenA, address tokenB, bool stable) view returns (address pool)',
];

/** Pool type configurations: [stable flag, fee in bps, label] */
const POOL_TYPES = [
  { stable: true, feeBps: 1, feePercent: '0.01%', label: 'stable' },
  { stable: false, feeBps: 30, feePercent: '0.3%', label: 'volatile' },
];

export class AerodromeAdapter extends IDexAdapter {
  get name() { return 'aerodrome'; }
  get supportedChains() { return Object.keys(AERODROME_FACTORIES); }

  /**
   * @param {import('../correlation.js').CorrelatedPair[]} pairs
   * @param {string} chain
   * @param {import('ethers').Provider} provider
   * @param {Map<string,number>} tokenPrices
   * @returns {Promise<Map<string, import('./IDexAdapter.js').DexPool[]>>}
   */
  async findPools(pairs, chain, provider, tokenPrices) {
    if (pairs.length === 0) return new Map();

    const factoryAddress = AERODROME_FACTORIES[chain];
    if (!factoryAddress) {
      return new Map();
    }

    // Step 1: Batch getPool calls for all pairs x both pool types
    const poolCalls = [];
    for (const pair of pairs) {
      for (const poolType of POOL_TYPES) {
        const key = pairKey(pair);
        poolCalls.push({
          name: `${key}_${poolType.label}`,
          target: factoryAddress,
          abi: FACTORY_ABI,
          method: 'getPool',
          args: [pair.token0.address, pair.token1.address, poolType.stable],
          _meta: { pairKey: key, pair, poolType },
        });
      }
    }

    const { values: poolAddresses } = await multicall(provider, poolCalls, {
      allowFailure: true,
      context: 'Aerodrome-PoolLookup',
      logErrors: false,
    });

    // Collect non-zero pool addresses
    const foundPools = [];
    for (const call of poolCalls) {
      const addr = poolAddresses[call.name];
      if (addr && addr !== ethers.ZeroAddress) {
        foundPools.push({
          pairKey: call._meta.pairKey,
          address: addr,
          pair: call._meta.pair,
          poolType: call._meta.poolType,
        });
      }
    }

    if (foundPools.length === 0) return new Map();

    // Step 2: Get TVL for each pool grouped by pair tokens
    const poolsByPair = new Map();
    for (const pool of foundPools) {
      if (!poolsByPair.has(pool.pairKey)) {
        poolsByPair.set(pool.pairKey, { pair: pool.pair, pools: [] });
      }
      poolsByPair.get(pool.pairKey).pools.push(pool);
    }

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
              const isActive = tvlUsd > 0;
              return {
                dex: `aerodrome-${p.poolType.label}`,
                address: p.address,
                fee: p.poolType.feeBps,
                feePercent: p.poolType.feePercent,
                tvlUsd,
                token0Reserve: tvl?.token0Reserve ?? '0',
                token1Reserve: tvl?.token1Reserve ?? '0',
                isActive,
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
}
