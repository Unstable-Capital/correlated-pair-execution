/**
 * Uniswap V2 / SushiSwap DEX adapter for pool discovery.
 *
 * Both DEXes use the same factory + pair interface (UniswapV2 fork).
 * This adapter iterates over all configured factories for the given chain,
 * queries getPair(), then uses ERC20.balanceOf for reserves to avoid
 * token0/token1 ordering ambiguity from getReserves().
 */

import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { IDexAdapter } from './IDexAdapter.js';
import { pairKey, getPoolTvl } from './common.js';

/**
 * Factory definitions per chain.
 * Each entry has a label, address, and fee in bps.
 */
const FACTORIES = {
  mainnet: [
    { dex: 'uniswap-v2', address: '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f', feeBps: 30 },
    { dex: 'sushiswap', address: '0xC0AEe478e3658e2610c5F7A4A2E1777cE9e4f2Ac', feeBps: 30 },
  ],
  ethereum: [
    { dex: 'uniswap-v2', address: '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f', feeBps: 30 },
    { dex: 'sushiswap', address: '0xC0AEe478e3658e2610c5F7A4A2E1777cE9e4f2Ac', feeBps: 30 },
  ],
  arbitrum: [
    { dex: 'sushiswap', address: '0xc35DADB65012eC5796536bD9864eD8773aBc74C4', feeBps: 30 },
  ],
};

const FACTORY_ABI = [
  'function getPair(address tokenA, address tokenB) view returns (address pair)',
];

export class UniswapV2Adapter extends IDexAdapter {
  get name() { return 'uniswap-v2-family'; }
  get supportedChains() { return Object.keys(FACTORIES); }

  /**
   * @param {import('../correlation.js').CorrelatedPair[]} pairs
   * @param {string} chain
   * @param {import('ethers').Provider} provider
   * @param {Map<string,number>} tokenPrices
   * @returns {Promise<Map<string, import('./IDexAdapter.js').DexPool[]>>}
   */
  async findPools(pairs, chain, provider, tokenPrices) {
    if (pairs.length === 0) return new Map();

    const factories = FACTORIES[chain];
    if (!factories || factories.length === 0) {
      return new Map();
    }

    // Step 1: Batch getPair calls for all pairs x all factories
    const pairCalls = [];
    for (const pair of pairs) {
      for (const factory of factories) {
        const key = pairKey(pair);
        pairCalls.push({
          name: `${factory.dex}_${key}`,
          target: factory.address,
          abi: FACTORY_ABI,
          method: 'getPair',
          args: [pair.token0.address, pair.token1.address],
          _meta: { dex: factory.dex, feeBps: factory.feeBps, pairKey: key, pair },
        });
      }
    }

    const { values: pairAddresses } = await multicall(provider, pairCalls, {
      allowFailure: true,
      context: 'UniswapV2-PairLookup',
      logErrors: false,
    });

    // Collect non-zero pair addresses
    const foundPools = []; // { dex, feeBps, pairKey, address, pair }
    for (const call of pairCalls) {
      const addr = pairAddresses[call.name];
      if (addr && addr !== ethers.ZeroAddress) {
        foundPools.push({
          dex: call._meta.dex,
          feeBps: call._meta.feeBps,
          pairKey: call._meta.pairKey,
          address: addr,
          pair: call._meta.pair,
        });
      }
    }

    if (foundPools.length === 0) return new Map();

    // Step 2: Get TVL for each pool grouped by pair tokens
    // Group pools by pairKey so we batch TVL calls per token pair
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
                dex: p.dex,
                address: p.address,
                fee: p.feeBps,
                feePercent: `${p.feeBps / 100}%`,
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
