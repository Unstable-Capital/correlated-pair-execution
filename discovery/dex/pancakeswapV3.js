/**
 * PancakeSwap V3 DEX adapter for pool discovery.
 *
 * PancakeSwap V3 is a Uniswap V3 fork with the same factory.getPool interface.
 * Scans PancakeSwap V3 factory for pools across all fee tiers,
 * checks activity via slot0/liquidity, and calculates TVL.
 */

import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { IDexAdapter } from './IDexAdapter.js';
import { pairKey, getPoolTvl } from './common.js';

const PANCAKESWAP_V3_FACTORIES = {
  mainnet: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
  ethereum: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
  base: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
  arbitrum: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
};

const FEE_TIERS = [100, 500, 2500, 10000]; // 0.01%, 0.05%, 0.25%, 1%

const FACTORY_ABI = [
  'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)',
];

const POOL_ABI = [
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function liquidity() view returns (uint128)',
];

/**
 * Convert fee tier (hundredths of bps) to human-readable percent string.
 * @param {number} fee
 * @returns {string}
 */
function feeToPercent(fee) {
  if (fee === 100) return '0.01%';
  if (fee === 500) return '0.05%';
  if (fee === 2500) return '0.25%';
  if (fee === 10000) return '1%';
  return `${fee / 10000}%`;
}

/**
 * Convert fee tier to bps (e.g., 2500 → 25 bps).
 * PancakeSwap V3 fee tiers are in hundredths of bps.
 * @param {number} fee
 * @returns {number}
 */
function feeToBps(fee) {
  return fee / 100;
}

export class PancakeSwapV3Adapter extends IDexAdapter {
  get name() { return 'pancakeswap-v3'; }
  get supportedChains() { return ['mainnet', 'base', 'arbitrum']; }

  /**
   * @param {import('../correlation.js').CorrelatedPair[]} pairs
   * @param {string} chain
   * @param {import('ethers').Provider} provider
   * @param {Map<string,number>} tokenPrices
   * @returns {Promise<Map<string, import('./IDexAdapter.js').DexPool[]>>}
   */
  async findPools(pairs, chain, provider, tokenPrices) {
    if (pairs.length === 0) return new Map();

    const factoryAddress = PANCAKESWAP_V3_FACTORIES[chain];
    if (!factoryAddress) {
      console.warn(`[pancakeswap-v3] No factory address configured for chain "${chain}"`);
      return new Map();
    }

    // Step 1: Batch getPool calls for all pairs x all fee tiers
    const poolCalls = [];
    for (const pair of pairs) {
      for (const fee of FEE_TIERS) {
        const key = pairKey(pair);
        poolCalls.push({
          name: `${key}_${fee}`,
          target: factoryAddress,
          abi: FACTORY_ABI,
          method: 'getPool',
          args: [pair.token0.address, pair.token1.address, fee],
        });
      }
    }

    const { values: poolAddresses } = await multicall(provider, poolCalls, {
      allowFailure: true,
      context: 'PancakeSwapV3-PoolLookup',
      logErrors: false,
    });

    // Collect non-zero pool addresses with metadata
    const activePools = []; // { pairKey, fee, address, pair }
    for (const pair of pairs) {
      const key = pairKey(pair);
      for (const fee of FEE_TIERS) {
        const addr = poolAddresses[`${key}_${fee}`];
        if (addr && addr !== ethers.ZeroAddress) {
          activePools.push({ pairKey: key, fee, address: addr, pair });
        }
      }
    }

    if (activePools.length === 0) return new Map();

    // Step 2: Batch slot0 + liquidity calls for existing pools
    const activityCalls = [];
    for (const pool of activePools) {
      activityCalls.push({
        name: `${pool.address}_slot0`,
        target: pool.address,
        abi: POOL_ABI,
        method: 'slot0',
        args: [],
      });
      activityCalls.push({
        name: `${pool.address}_liquidity`,
        target: pool.address,
        abi: POOL_ABI,
        method: 'liquidity',
        args: [],
      });
    }

    const { values: activityData } = await multicall(provider, activityCalls, {
      allowFailure: true,
      context: 'PancakeSwapV3-Activity',
      logErrors: false,
    });

    // Step 3: Gather TVL for all active pools, grouped by pair
    const poolsByPair = new Map(); // pairKey → [{ ...pool metadata }]
    for (const pool of activePools) {
      const slot0 = activityData[`${pool.address}_slot0`];
      const liquidity = activityData[`${pool.address}_liquidity`];
      const sqrtPriceX96 = slot0?.[0] ?? 0n;
      const poolLiquidity = liquidity ?? 0n;
      const isActive = sqrtPriceX96 > 0n && poolLiquidity > 0n;

      if (!poolsByPair.has(pool.pairKey)) {
        poolsByPair.set(pool.pairKey, { pair: pool.pair, pools: [] });
      }
      poolsByPair.get(pool.pairKey).pools.push({
        address: pool.address,
        fee: pool.fee,
        isActive,
        sqrtPriceX96,
        liquidity: poolLiquidity,
      });
    }

    // Step 4: Batch TVL lookups per pair (all pools for a pair share the same tokens)
    const result = new Map();
    const tvlPromises = [];

    for (const [key, { pair, pools }] of poolsByPair) {
      const poolAddrs = pools.map((p) => p.address);
      tvlPromises.push(
        getPoolTvl(poolAddrs, pair.token0, pair.token1, provider, tokenPrices)
          .then((tvlMap) => {
            const dexPools = pools.map((p) => {
              const tvl = tvlMap.get(p.address);
              return {
                dex: 'pancakeswap-v3',
                address: p.address,
                fee: feeToBps(p.fee),
                feePercent: feeToPercent(p.fee),
                tvlUsd: tvl?.tvlUsd ?? 0,
                token0Reserve: tvl?.token0Reserve ?? '0',
                token1Reserve: tvl?.token1Reserve ?? '0',
                isActive: p.isActive,
              };
            });
            result.set(key, dexPools);
          }),
      );
    }

    await Promise.all(tvlPromises);

    return result;
  }
}
