/**
 * Uniswap V3 Direct Quote Adapter
 *
 * Quote-only adapter that calls QuoterV2.quoteExactInputSingle as a staticCall.
 * Used for informational comparison against aggregator quotes — NOT for execution.
 * Requires meta.poolAddress to be set; silently skipped otherwise.
 */

import { ethers } from 'ethers';
import { uniswapPoolAbi } from '../../config/abis/index.js';

export const name = 'UniswapDirect';

// Uniswap V3 QuoterV2 deployed addresses (CREATE2 canonical deployments)
const quoterV2Addresses = {
  ethereum: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
  mainnet:  '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
  base: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a',
  arbitrum: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
};

// Minimal ABI for QuoterV2.quoteExactInputSingle (not a view function — must use staticCall)
const QUOTER_V2_ABI = [
  'function quoteExactInputSingle(tuple(address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) external returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
];

// Cache pool fee to avoid repeated RPC calls (pool fee is immutable)
const poolFeeCache = new Map();

export async function getUniswapDirectPoolFee(poolAddress, provider) {
  const key = poolAddress.toLowerCase();
  if (poolFeeCache.has(key)) return poolFeeCache.get(key);

  const pool = new ethers.Contract(poolAddress, uniswapPoolAbi, provider);
  const fee = Number(await pool.fee());
  poolFeeCache.set(key, fee);
  return fee;
}

/**
 * Get a quote from the Uniswap V3 pool via QuoterV2.
 *
 * @param {string} chain - Chain name
 * @param {string} from - Input token address
 * @param {string} to - Output token address
 * @param {string} amount - Input amount in wei
 * @param {Object} extra
 * @param {import('ethers').Provider} extra.provider - RPC provider
 * @param {string} extra.poolAddress - Uniswap V3 pool address (for fee lookup)
 * @returns {Promise<{amountReturned: string, estimatedGas: string, tokenApprovalAddress: null, rawQuote: null}>}
 */
export async function getQuote(chain, from, to, amount, extra = {}) {
  const { provider, poolAddress } = extra;
  if (!provider || !poolAddress) {
    throw new Error('UniswapDirect requires provider and poolAddress');
  }

  const quoterAddr = quoterV2Addresses[chain];
  if (!quoterAddr) {
    throw new Error(`No QuoterV2 address configured for chain: ${chain}`);
  }

  const fee = await getUniswapDirectPoolFee(poolAddress, provider);

  const quoter = new ethers.Contract(quoterAddr, QUOTER_V2_ABI, provider);
  const result = await quoter.quoteExactInputSingle.staticCall({
    tokenIn: from,
    tokenOut: to,
    amountIn: amount,
    fee,
    sqrtPriceLimitX96: 0,
  });

  return {
    amountReturned: result[0].toString(),
    estimatedGas: result[3].toString(),
    tokenApprovalAddress: null,
    rawQuote: null,
  };
}
