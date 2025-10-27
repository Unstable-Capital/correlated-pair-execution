import { ethers } from 'ethers';
import { erc20Abi } from './rpcConfig.js';
import { retry } from '../services/retry.js';

/**
 * Initialize token contracts for given token addresses
 * @param {string} token1Address - First token contract address
 * @param {string} token2Address - Second token contract address
 * @param {Object} provider - Ethers provider instance
 * @returns {Promise<Object>} Object containing token contract instances and metadata
 */
export async function initializeTokenContracts(token1Address, token2Address, provider) {
  try {
    // Create token contract instances
    const token1Contract = new ethers.Contract(token1Address, erc20Abi, provider);
    const token2Contract = new ethers.Contract(token2Address, erc20Abi, provider);
    
    // Fetch token metadata with retry per call, sequentially to avoid burst
    const token1Decimals = await retry(() => token1Contract.decimals(), {
      onRetry: (err, attempt) => console.error(`[Token Init] token1.decimals retry ${attempt}:`, err?.message || err)
    });

    const token2Decimals = await retry(() => token2Contract.decimals(), {
      onRetry: (err, attempt) => console.error(`[Token Init] token2.decimals retry ${attempt}:`, err?.message || err)
    });

    const token1Symbol = await retry(() => token1Contract.symbol(), {
      onRetry: (err, attempt) => console.error(`[Token Init] token1.symbol retry ${attempt}:`, err?.message || err)
    });

    const token2Symbol = await retry(() => token2Contract.symbol(), {
      onRetry: (err, attempt) => console.error(`[Token Init] token2.symbol retry ${attempt}:`, err?.message || err)
    });
    
    return {
      token1: token1Contract,
      token2: token2Contract,
      token1Decimals: Number(token1Decimals),
      token2Decimals: Number(token2Decimals),
      token1Symbol,
      token2Symbol,
      addresses: {
        token1: token1Address,
        token2: token2Address
      }
    };
  } catch (error) {
    console.error('[Token Init] Failed to initialize token contracts');
    throw error;
  }
} 