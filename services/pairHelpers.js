/**
 * Shared helpers for pair initialization (used by both pairInitializer.js and initializeDCPair.js).
 */

import { getYieldTokenAddress } from '../config/rateTokens.js';
import { retry } from './retry.js';

/**
 * Parse a detrend config string (e.g., "wstETH,rETH") into { token0: symbolOrNull, token1: symbolOrNull }
 * by matching yield token addresses against the pair's token0/token1 addresses.
 *
 * @param {string|null} detrendStr - Comma-separated detrend symbols, or falsy
 * @param {string} token0Addr - Token0 address
 * @param {string} token1Addr - Token1 address
 * @param {string} chain - Chain name
 * @param {string} [logPrefix=''] - Optional log prefix for warnings
 * @returns {{ token0: string|null, token1: string|null }}
 */
export function parseDetrendSymbols(detrendStr, token0Addr, token1Addr, chain, logPrefix = '') {
  const result = { token0: null, token1: null };
  if (!detrendStr) return result;

  const symbols = detrendStr.split(',').map(s => s.trim()).filter(Boolean);
  for (const sym of symbols) {
    const tokenAddr = getYieldTokenAddress(sym, chain);
    if (!tokenAddr) { console.warn(`${logPrefix}Unknown detrend token: ${sym} on chain ${chain}`); continue; }
    const addr = tokenAddr.toLowerCase();
    if (addr === token0Addr.toLowerCase()) result.token0 = sym;
    else if (addr === token1Addr.toLowerCase()) result.token1 = sym;
    else console.warn(`${logPrefix}Detrend token ${sym} (${addr}) doesn't match token0=${token0Addr} or token1=${token1Addr}`);
  }
  return result;
}

/**
 * Resolve Curve pool coin indices to token0/token1 mapping by querying on-chain coins().
 *
 * @param {string} poolAddress - Curve pool address
 * @param {string} token0Addr - Token0 address
 * @param {string} token1Addr - Token1 address
 * @param {import('ethers').Provider} provider - Provider for on-chain calls
 * @param {typeof import('ethers')} ethersLib - ethers library (to avoid top-level import in callers)
 * @returns {Promise<Object>} coinMapping: { coinIndex: 'token0' | 'token1' }
 */
export async function resolveCurveCoinMapping(poolAddress, token0Addr, token1Addr, provider, ethersLib) {
  const curvePool = new ethersLib.Contract(
    poolAddress, ['function coins(uint256) view returns (address)'], provider,
  );
  const coinMapping = {};
  for (let ci = 0; ci < 8; ci++) {
    try {
      const coinAddr = (await curvePool.coins(ci)).toLowerCase();
      if (coinAddr === token0Addr.toLowerCase()) coinMapping[ci] = 'token0';
      else if (coinAddr === token1Addr.toLowerCase()) coinMapping[ci] = 'token1';
    } catch { break; } // No more coins
  }

  // Detect classic vs NG variant by checking which TokenExchange topic the pool emits.
  // NG pools use uint256 coin indices; classic pools use int128.
  let poolVariant = 'classic';
  try {
    const ngTopic = ethersLib.id('TokenExchange(address,uint256,uint256,uint256,uint256)');
    const classicTopic = ethersLib.id('TokenExchange(address,int128,uint256,int128,uint256)');
    const block = await provider.getBlockNumber();
    const fromBlock = block - 10000;
    const ngLogs = await provider.getLogs({
      address: poolAddress, topics: [ngTopic], fromBlock, toBlock: block,
    });
    if (ngLogs.length > 0) {
      poolVariant = 'ng';
    } else {
      const classicLogs = await provider.getLogs({
        address: poolAddress, topics: [classicTopic], fromBlock, toBlock: block,
      });
      if (classicLogs.length > 0) poolVariant = 'classic';
    }
    console.log(`[Curve] Pool ${poolAddress.slice(0, 10)} detected as ${poolVariant} variant`);
  } catch (err) {
    console.warn(`[Curve] Failed to detect pool variant for ${poolAddress.slice(0, 10)}, defaulting to classic: ${err.message}`);
  }

  return { coinMapping, poolVariant };
}

// Curve fee ABI
const CURVE_FEE_ABI = ['function fee() view returns (uint256)'];

// Fluid DexResolver — same address on mainnet, base, arbitrum
const FLUID_DEX_RESOLVER_ADDR = '0x11D80CfF056Cef4F9E6d23da8672fE9873e5cC07';
const FLUID_DEX_RESOLVER_ABI = [
  'function getDexConfigs(address dex) view returns (tuple(bool isSmartCollateralEnabled, bool isSmartDebtEnabled, uint256 fee, uint256 revenueCut, uint256 upperRange, uint256 lowerRange, uint256 upperShiftThreshold, uint256 lowerShiftThreshold, uint256 shiftingTime, address centerPriceAddress, address hookAddress, uint256 maxCenterPrice, uint256 minCenterPrice, uint256 utilizationLimitToken0, uint256 utilizationLimitToken1, uint256 maxSupplyShares, uint256 maxBorrowShares))',
];

/**
 * Fetch the swap fee rate for a pool.
 * @param {string} poolAddress
 * @param {string} dex - 'curve', 'fluid-dex', etc.
 * @param {import('ethers').Provider} provider
 * @param {object} ethersLib - ethers module (for Contract creation)
 * @returns {Promise<number>} Decimal fee rate (e.g., 0.00015 for 1.5 bps). Returns 0 for fee-independent DEXes.
 */
export async function fetchPoolFee(poolAddress, dex, provider, ethersLib) {
  if (dex === 'curve') {
    try {
      const pool = new ethersLib.Contract(poolAddress, CURVE_FEE_ABI, provider);
      const feeRaw = await retry(() => pool.fee(), { label: `[PoolFee] Curve fee ${poolAddress.slice(0, 10)}` });
      const feeRate = Number(feeRaw) / 1e10;
      console.log(`[PoolFee] Curve pool ${poolAddress.slice(0, 10)} fee: ${(feeRate * 10000).toFixed(2)} bps`);
      return feeRate;
    } catch (err) {
      console.error(`[PoolFee] Failed to fetch Curve fee for ${poolAddress.slice(0, 10)} after retries: ${err.message}`);
      return 0;
    }
  }

  if (dex === 'fluid-dex') {
    try {
      const resolver = new ethersLib.Contract(FLUID_DEX_RESOLVER_ADDR, FLUID_DEX_RESOLVER_ABI, provider);
      const config = await retry(() => resolver.getDexConfigs(poolAddress), { label: `[PoolFee] Fluid fee ${poolAddress.slice(0, 10)}` });
      const feeRaw = Number(config.fee ?? config[2]);
      const feeRate = feeRaw / 1_000_000;
      console.log(`[PoolFee] Fluid pool ${poolAddress.slice(0, 10)} fee: ${(feeRate * 10000).toFixed(2)} bps`);
      return feeRate;
    } catch (err) {
      console.error(`[PoolFee] Failed to fetch Fluid fee for ${poolAddress.slice(0, 10)} after retries: ${err.message}`);
      return 0;
    }
  }

  // Uniswap V3, Aerodrome, PancakeSwap: sqrtPriceX96 is fee-independent
  return 0;
}
