/**
 * Aerodrome Slipstream (concentrated liquidity) DEX adapter for pool discovery (Base only).
 *
 * Slipstream is Aerodrome's CL implementation, using a Uniswap V3-style
 * tick-based architecture with a separate factory from the standard
 * stable/volatile pools.
 *
 * Factory: 0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A
 * Uses tick spacings instead of fee tiers: getPool(tokenA, tokenB, tickSpacing).
 * Common tick spacings: 1 (stables), 50, 100, 200 (volatile).
 * Fees are read from each pool via pool.fee().
 *
 * Note: Slipstream slot0() differs from Uniswap V3 — no feeProtocol field:
 *   (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex,
 *    uint16 observationCardinality, uint16 observationCardinalityNext, bool unlocked)
 */

import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { IDexAdapter } from './IDexAdapter.js';
import { pairKey, getPoolTvl } from './common.js';

const SLIPSTREAM_FACTORIES = {
  base: '0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A',
};

/** Common Slipstream tick spacings with fallback fee estimates (bps). */
const TICK_SPACINGS = [
  { tickSpacing: 1, fallbackFeeBps: 1, label: 'CL1' },
  { tickSpacing: 50, fallbackFeeBps: 5, label: 'CL50' },
  { tickSpacing: 100, fallbackFeeBps: 30, label: 'CL100' },
  { tickSpacing: 200, fallbackFeeBps: 100, label: 'CL200' },
];

const FACTORY_ABI = [
  'function getPool(address tokenA, address tokenB, int24 tickSpacing) view returns (address pool)',
];

/**
 * Slipstream slot0 omits feeProtocol compared to Uniswap V3.
 */
const POOL_ABI = [
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, bool unlocked)',
  'function liquidity() view returns (uint128)',
  'function fee() view returns (uint24)',
];

/**
 * Convert on-chain fee (hundredths of bps) to bps.
 * Slipstream fee() returns values in the same units as Uniswap V3
 * (e.g., 500 = 0.05%, i.e., 5 bps).
 * @param {number} fee
 * @returns {number}
 */
function feeToBps(fee) {
  return fee / 100;
}

/**
 * Convert on-chain fee (hundredths of bps) to human-readable percent string.
 * @param {number} fee
 * @returns {string}
 */
function feeToPercent(fee) {
  const pct = fee / 10000;
  if (pct < 0.01) return `${pct}%`;
  if (Number.isInteger(pct)) return `${pct}%`;
  // Remove trailing zeros
  return `${parseFloat(pct.toFixed(4))}%`;
}

export class AerodromeSlipstreamAdapter extends IDexAdapter {
  get name() { return 'aerodrome-slipstream'; }
  get supportedChains() { return Object.keys(SLIPSTREAM_FACTORIES); }

  /**
   * @param {import('../correlation.js').CorrelatedPair[]} pairs
   * @param {string} chain
   * @param {import('ethers').Provider} provider
   * @param {Map<string,number>} tokenPrices
   * @returns {Promise<Map<string, import('./IDexAdapter.js').DexPool[]>>}
   */
  async findPools(pairs, chain, provider, tokenPrices) {
    if (pairs.length === 0) return new Map();

    const factoryAddress = SLIPSTREAM_FACTORIES[chain];
    if (!factoryAddress) {
      return new Map();
    }

    // Step 1: Batch getPool calls for all pairs x all tick spacings
    const poolCalls = [];
    for (const pair of pairs) {
      for (const ts of TICK_SPACINGS) {
        const key = pairKey(pair);
        poolCalls.push({
          name: `${key}_${ts.tickSpacing}`,
          target: factoryAddress,
          abi: FACTORY_ABI,
          method: 'getPool',
          args: [pair.token0.address, pair.token1.address, ts.tickSpacing],
        });
      }
    }

    const { values: poolAddresses } = await multicall(provider, poolCalls, {
      allowFailure: true,
      context: 'AeroSlipstream-PoolLookup',
      logErrors: false,
    });

    // Collect non-zero pool addresses with metadata
    const activePools = []; // { pairKey, tickSpacing, fallbackFeeBps, address, pair }
    for (const pair of pairs) {
      const key = pairKey(pair);
      for (const ts of TICK_SPACINGS) {
        const addr = poolAddresses[`${key}_${ts.tickSpacing}`];
        if (addr && addr !== ethers.ZeroAddress) {
          activePools.push({
            pairKey: key,
            tickSpacing: ts.tickSpacing,
            fallbackFeeBps: ts.fallbackFeeBps,
            address: addr,
            pair,
          });
        }
      }
    }

    if (activePools.length === 0) return new Map();

    // Step 2: Batch slot0 + liquidity + fee calls for existing pools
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
      activityCalls.push({
        name: `${pool.address}_fee`,
        target: pool.address,
        abi: POOL_ABI,
        method: 'fee',
        args: [],
      });
    }

    const { values: activityData } = await multicall(provider, activityCalls, {
      allowFailure: true,
      context: 'AeroSlipstream-Activity',
      logErrors: false,
    });

    // Step 3: Gather TVL for all active pools, grouped by pair
    const poolsByPair = new Map(); // pairKey → { pair, pools[] }
    for (const pool of activePools) {
      const slot0 = activityData[`${pool.address}_slot0`];
      const liquidity = activityData[`${pool.address}_liquidity`];
      const onChainFee = activityData[`${pool.address}_fee`];
      const sqrtPriceX96 = slot0?.[0] ?? 0n;
      const poolLiquidity = liquidity ?? 0n;
      const isActive = sqrtPriceX96 > 0n && poolLiquidity > 0n;

      // Use on-chain fee if available, otherwise fall back to tick spacing estimate
      const fee = onChainFee != null ? Number(onChainFee) : pool.fallbackFeeBps * 100;

      if (!poolsByPair.has(pool.pairKey)) {
        poolsByPair.set(pool.pairKey, { pair: pool.pair, pools: [] });
      }
      poolsByPair.get(pool.pairKey).pools.push({
        address: pool.address,
        tickSpacing: pool.tickSpacing,
        fee,
        isActive,
        sqrtPriceX96,
        liquidity: poolLiquidity,
      });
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
              return {
                dex: 'aerodrome-slipstream',
                address: p.address,
                fee: feeToBps(p.fee),
                feePercent: feeToPercent(p.fee),
                tickSpacing: p.tickSpacing,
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
