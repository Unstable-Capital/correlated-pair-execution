/**
 * Shared utilities for DEX pool discovery adapters.
 */

import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';

const ERC20_ABI = ['function balanceOf(address account) view returns (uint256)'];

/**
 * Generate a stable key for a correlated pair (sorted lowercase addresses).
 * @param {import('../correlation.js').CorrelatedPair} pair
 * @returns {string}
 */
export function pairKey(pair) {
  return `${pair.token0.address.toLowerCase()}-${pair.token1.address.toLowerCase()}`;
}

/**
 * Batch-fetch TVL for a set of pools using ERC20.balanceOf multicall.
 *
 * @param {string[]} poolAddresses - Pool contract addresses
 * @param {{ address: string, decimals: number }} token0 - Token0 info
 * @param {{ address: string, decimals: number }} token1 - Token1 info
 * @param {import('ethers').Provider} provider
 * @param {Map<string,number>} tokenPrices - Lowercase address → USD price
 * @returns {Promise<Map<string, { token0Reserve: string, token1Reserve: string, tvlUsd: number }>>}
 *   Map from pool address → TVL info
 */
export async function getPoolTvl(poolAddresses, token0, token1, provider, tokenPrices) {
  if (poolAddresses.length === 0) return new Map();

  const calls = [];
  for (const pool of poolAddresses) {
    calls.push({
      name: `${pool}_t0`,
      target: token0.address,
      abi: ERC20_ABI,
      method: 'balanceOf',
      args: [pool],
    });
    calls.push({
      name: `${pool}_t1`,
      target: token1.address,
      abi: ERC20_ABI,
      method: 'balanceOf',
      args: [pool],
    });
  }

  const { values } = await multicall(provider, calls, {
    allowFailure: true,
    context: 'PoolTVL',
    logErrors: false,
  });

  const price0 = tokenPrices.get(token0.address.toLowerCase()) ?? 0;
  const price1 = tokenPrices.get(token1.address.toLowerCase()) ?? 0;

  const result = new Map();
  for (const pool of poolAddresses) {
    const raw0 = values[`${pool}_t0`] ?? 0n;
    const raw1 = values[`${pool}_t1`] ?? 0n;
    const reserve0 = ethers.formatUnits(raw0, token0.decimals);
    const reserve1 = ethers.formatUnits(raw1, token1.decimals);
    const tvlUsd = Number(reserve0) * price0 + Number(reserve1) * price1;

    result.set(pool, {
      token0Reserve: reserve0,
      token1Reserve: reserve1,
      tvlUsd,
    });
  }

  return result;
}
