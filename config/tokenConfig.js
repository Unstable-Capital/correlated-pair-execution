import { ethers } from 'ethers';
import { erc20Abi } from './rpcConfig.js';
import { retry } from '../services/retry.js';

/**
 * Initialize token contracts for given token addresses
 * @param {string} token0Address - First token contract address
 * @param {string} token1Address - Second token contract address
 * @param {Object} provider - Ethers provider instance
 * @returns {Promise<Object>} Object containing token contract instances and metadata
 */
export async function initializeTokenContracts(token0Address, token1Address, provider) {
  try {
    // Create token contract instances
    const token0Contract = new ethers.Contract(token0Address, erc20Abi, provider);
    const token1Contract = new ethers.Contract(token1Address, erc20Abi, provider);
    
    // Fetch token metadata with retry per call, sequentially to avoid burst
    const token0Decimals = await retry(() => token0Contract.decimals(), {
      onRetry: (err, attempt) => console.error(`[Token Init] token0.decimals retry ${attempt}:`, err?.message || err)
    });

    const token1Decimals = await retry(() => token1Contract.decimals(), {
      onRetry: (err, attempt) => console.error(`[Token Init] token1.decimals retry ${attempt}:`, err?.message || err)
    });

    const token0Symbol = await retry(() => token0Contract.symbol(), {
      onRetry: (err, attempt) => console.error(`[Token Init] token0.symbol retry ${attempt}:`, err?.message || err)
    });

    const token1Symbol = await retry(() => token1Contract.symbol(), {
      onRetry: (err, attempt) => console.error(`[Token Init] token1.symbol retry ${attempt}:`, err?.message || err)
    });
    
    return {
      token0: token0Contract,
      token1: token1Contract,
      token0Decimals: Number(token0Decimals),
      token1Decimals: Number(token1Decimals),
      token0Symbol,
      token1Symbol,
      addresses: {
        token0: token0Address,
        token1: token1Address
      }
    };
  } catch (error) {
    console.error('[Token Init] Failed to initialize token contracts');
    throw error;
  }
} 