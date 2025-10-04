import { ethers } from 'ethers';
import { erc20Abi } from './rpcConfig.js';
import { scheduleRpc } from '../services/rateLimiter.js';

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
    
    // Get token metadata in parallel with rate limiting
    const [token1Decimals, token2Decimals, token1Symbol, token2Symbol] = await Promise.all([
      scheduleRpc(() => token1Contract.decimals()),
      scheduleRpc(() => token2Contract.decimals()),
      scheduleRpc(() => token1Contract.symbol()),
      scheduleRpc(() => token2Contract.symbol())
    ]);
    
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
    console.error('[Token Init] Failed to initialize token contracts:', error);
    throw error;
  }
} 