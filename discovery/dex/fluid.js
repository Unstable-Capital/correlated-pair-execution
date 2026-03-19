/**
 * Fluid DEX adapter for pool discovery.
 *
 * Fluid (by Instadapp) is a DEX built on top of a central Liquidity layer.
 * Pools are enumerated via the FluidDexResolver contract, which provides
 * view functions for pool addresses/tokens and staticCall-based functions
 * for reserves. Liquidity is held in the central Liquidity contract, not
 * in the pool contracts themselves, so ERC20.balanceOf cannot be used for TVL.
 *
 * The resolver's getDexTokens() and getDexConfigs() are view functions
 * (multicall-compatible). Reserve data requires staticCall on the resolver.
 */

import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { IDexAdapter } from './IDexAdapter.js';
import { pairKey } from './common.js';

const NATIVE_ETH = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const WETH_BY_CHAIN = {
  mainnet: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  ethereum: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  base: '0x4200000000000000000000000000000000000006',
  arbitrum: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
};

/**
 * FluidDexResolver addresses per chain.
 * The resolver enumerates all Fluid DEX pools and exposes their state.
 */
const FLUID_DEX_RESOLVERS = {
  mainnet: '0x11D80CfF056Cef4F9E6d23da8672fE9873e5cC07',
  ethereum: '0x11D80CfF056Cef4F9E6d23da8672fE9873e5cC07',
  arbitrum: '0x11D80CfF056Cef4F9E6d23da8672fE9873e5cC07',
  base: '0x11D80CfF056Cef4F9E6d23da8672fE9873e5cC07',
};

const RESOLVER_ABI = [
  'function getAllDexAddresses() view returns (address[] memory)',
  'function getDexTokens(address dex) view returns (address token0, address token1)',
  'function getDexConfigs(address dex) view returns (tuple(bool isSmartCollateralEnabled, bool isSmartDebtEnabled, uint256 fee, uint256 revenueCut, uint256 upperRange, uint256 lowerRange, uint256 upperShiftThreshold, uint256 lowerShiftThreshold, uint256 shiftingTime, address centerPriceAddress, address hookAddress, uint256 maxCenterPrice, uint256 minCenterPrice, uint256 utilizationLimitToken0, uint256 utilizationLimitToken1, uint256 maxSupplyShares, uint256 maxBorrowShares))',
  'function getDexCollateralReserves(address dex) returns (tuple(uint256 token0RealReserves, uint256 token1RealReserves, uint256 token0ImaginaryReserves, uint256 token1ImaginaryReserves))',
  'function getDexDebtReserves(address dex) returns (tuple(uint256 token0Debt, uint256 token1Debt, uint256 token0RealReserves, uint256 token1RealReserves, uint256 token0ImaginaryReserves, uint256 token1ImaginaryReserves))',
];

export class FluidAdapter extends IDexAdapter {
  get name() { return 'fluid-dex'; }
  get supportedChains() { return Object.keys(FLUID_DEX_RESOLVERS); }

  /**
   * @param {import('../correlation.js').CorrelatedPair[]} pairs
   * @param {string} chain
   * @param {import('ethers').Provider} provider
   * @param {Map<string,number>} tokenPrices
   * @returns {Promise<Map<string, import('./IDexAdapter.js').DexPool[]>>}
   */
  async findPools(pairs, chain, provider, tokenPrices) {
    if (pairs.length === 0) return new Map();

    const resolverAddress = FLUID_DEX_RESOLVERS[chain];
    if (!resolverAddress) {
      return new Map();
    }

    const resolver = new ethers.Contract(resolverAddress, RESOLVER_ABI, provider);

    // Step 1: Get all Fluid DEX pool addresses
    let allDexAddresses;
    try {
      allDexAddresses = await resolver.getAllDexAddresses();
    } catch (err) {
      console.warn(`[fluid-dex] Failed to fetch pool addresses on ${chain}: ${err.message}`);
      return new Map();
    }

    if (allDexAddresses.length === 0) return new Map();

    // Step 2: Batch getDexTokens() for all pools via multicall
    const tokenCalls = allDexAddresses.map((addr) => ({
      name: addr,
      target: resolverAddress,
      abi: RESOLVER_ABI,
      method: 'getDexTokens',
      args: [addr],
    }));

    const { values: tokenResults } = await multicall(provider, tokenCalls, {
      allowFailure: true,
      context: 'Fluid-DexTokens',
      logErrors: false,
    });

    // Build a lookup: lowercase "token0-token1" → pair object
    const pairLookup = new Map();
    for (const pair of pairs) {
      pairLookup.set(pairKey(pair), pair);
    }

    // Step 3: Match Fluid pools against correlated pairs
    const matchedPools = []; // { dexAddress, pairKey, pair }
    for (const dexAddr of allDexAddresses) {
      const tokens = tokenResults[dexAddr];
      if (!tokens) continue;

      // getDexTokens returns [token0, token1] — normalize to sorted lowercase
      // Fluid uses 0xEeee...EEeE for native ETH; map to WETH for pair matching
      const weth = WETH_BY_CHAIN[chain] ?? WETH_BY_CHAIN.mainnet;
      const t0 = (tokens[0]?.toLowerCase() === NATIVE_ETH ? weth : tokens[0]?.toLowerCase());
      const t1 = (tokens[1]?.toLowerCase() === NATIVE_ETH ? weth : tokens[1]?.toLowerCase());
      if (!t0 || !t1) continue;

      // pairKey is always sorted: lower address first
      const sortedKey = t0 < t1 ? `${t0}-${t1}` : `${t1}-${t0}`;
      const pair = pairLookup.get(sortedKey);
      if (pair) {
        matchedPools.push({ dexAddress: dexAddr, pairKey: sortedKey, pair, token0: t0, token1: t1 });
      }
    }

    if (matchedPools.length === 0) return new Map();

    // Step 4: Batch getDexConfigs() for matched pools via multicall (view function)
    const configCalls = matchedPools.map((p) => ({
      name: `${p.dexAddress}_config`,
      target: resolverAddress,
      abi: RESOLVER_ABI,
      method: 'getDexConfigs',
      args: [p.dexAddress],
    }));

    const { values: configResults } = await multicall(provider, configCalls, {
      allowFailure: true,
      context: 'Fluid-DexConfigs',
      logErrors: false,
    });

    // Step 5: Fetch reserves via staticCall (non-view functions)
    // getDexCollateralReserves and getDexDebtReserves are state-modifying in signature
    // but can be called via staticCall to read reserves without mutation.
    const reservePromises = matchedPools.map(async (p) => {
      try {
        const colReserves = await resolver.getDexCollateralReserves.staticCall(p.dexAddress);
        return {
          dexAddress: p.dexAddress,
          token0Reserves: colReserves.token0RealReserves,
          token1Reserves: colReserves.token1RealReserves,
        };
      } catch {
        return { dexAddress: p.dexAddress, token0Reserves: 0n, token1Reserves: 0n };
      }
    });

    const reserveResults = await Promise.all(reservePromises);
    const reserveMap = new Map();
    for (const r of reserveResults) {
      reserveMap.set(r.dexAddress, r);
    }

    // Step 6: Build result map
    const result = new Map();

    for (const pool of matchedPools) {
      const config = configResults[`${pool.dexAddress}_config`];
      const reserves = reserveMap.get(pool.dexAddress);

      // Fluid fee uses 4 decimal precision: 10000 = 1%, 100 = 0.01%, 1 = 0.0001%
      // Source: NatSpec on updateFeeAndRevenueCut — "fee_ in 4 decimals, 10000 = 1%"
      const feeRaw = config?.fee != null ? Number(config.fee) : 0;
      const feeBps = feeRaw / 100; // convert to basis points (100 bps = 1%)
      const feePercent = `${feeRaw / 10000}%`;

      // Calculate TVL from reserves
      const token0Decimals = pool.pair.token0.decimals;
      const token1Decimals = pool.pair.token1.decimals;
      const reserve0 = ethers.formatUnits(reserves?.token0Reserves ?? 0n, token0Decimals);
      const reserve1 = ethers.formatUnits(reserves?.token1Reserves ?? 0n, token1Decimals);

      const price0 = tokenPrices.get(pool.pair.token0.address.toLowerCase()) ?? 0;
      const price1 = tokenPrices.get(pool.pair.token1.address.toLowerCase()) ?? 0;
      const tvlUsd = Number(reserve0) * price0 + Number(reserve1) * price1;

      const dexPool = {
        dex: 'fluid-dex',
        address: pool.dexAddress,
        fee: feeBps,
        feePercent,
        tvlUsd,
        token0Reserve: reserve0,
        token1Reserve: reserve1,
        isActive: tvlUsd > 0,
      };

      if (!result.has(pool.pairKey)) {
        result.set(pool.pairKey, []);
      }
      result.get(pool.pairKey).push(dexPool);
    }

    return result;
  }
}
