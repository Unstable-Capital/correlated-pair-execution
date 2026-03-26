import "dotenv/config";

// RPC URLs by chain
export const rpcUrl = {
  base: process.env.RPC_URL_BASE,
  mainnet: process.env.RPC_URL_MAINNET,
  arbitrum: process.env.RPC_URL_ARBITRUM,
};

// Optional send-only RPC URLs (MEV-protected endpoints for eth_sendRawTransaction)
// Falls back to the read RPC if not set.
export const sendRpcUrl = {
  base: process.env.RPC_URL_BASE_SEND || null,
  mainnet: process.env.RPC_URL_MAINNET_SEND || null,
  arbitrum: process.env.RPC_URL_ARBITRUM_SEND || null,
};

// WebSocket URLs by chain
export const wsUrl = {
  base: process.env.WS_RPC_URL_BASE,
  mainnet: process.env.WS_RPC_URL_MAINNET,
  arbitrum: process.env.WS_RPC_URL_ARBITRUM
};

// Subgraph URLs
export const uniswapSubgraphUrl = {
  base: process.env.UNISWAP_SUBGRAPH_URL_BASE,
  mainnet: process.env.UNISWAP_SUBGRAPH_URL_MAINNET,
  arbitrum: process.env.UNISWAP_SUBGRAPH_URL_ARBITRUM,
};

// Uniswap V4 subgraph URLs (per-pool TVL — The Graph decentralized network)
export const uniswapV4SubgraphUrl = {
  mainnet: process.env.UNISWAP_V4_SUBGRAPH_URL_MAINNET,
  ethereum: process.env.UNISWAP_V4_SUBGRAPH_URL_MAINNET,
  base: process.env.UNISWAP_V4_SUBGRAPH_URL_BASE,
  arbitrum: process.env.UNISWAP_V4_SUBGRAPH_URL_ARBITRUM,
};

// Curve subgraph URLs (The Graph decentralized network)
export const curveSubgraphUrl = {
  mainnet: process.env.CURVE_SUBGRAPH_URL_MAINNET,
  base: process.env.CURVE_SUBGRAPH_URL_BASE,
  arbitrum: process.env.CURVE_SUBGRAPH_URL_ARBITRUM,
};

// Balancer subgraph URLs (The Graph decentralized network)
export const balancerSubgraphUrl = {
  mainnet: process.env.BALANCER_SUBGRAPH_URL_MAINNET,
};

// Blocks subgraph URLs (for block timestamp lookups — used by Fluid adapter)
export const blocksSubgraphUrl = {
  mainnet: process.env.BLOCKS_SUBGRAPH_URL_MAINNET,
  base: process.env.BLOCKS_SUBGRAPH_URL_BASE,
  arbitrum: process.env.BLOCKS_SUBGRAPH_URL_ARBITRUM,
};

// FlashLoanExecutor addresses by chain
export const flashLoanExecutorAddress = {
  base: process.env.FLASH_LOAN_EXECUTOR_ADDRESS_BASE,
  mainnet: process.env.FLASH_LOAN_EXECUTOR_ADDRESS_MAINNET,
  arbitrum: process.env.FLASH_LOAN_EXECUTOR_ADDRESS_ARBITRUM,
};

/**
 * Get FlashLoanExecutor address for a given chain and wallet index.
 * Resolution order:
 *   1. FLASH_LOAN_EXECUTOR_ADDRESS_<CHAIN>_WALLET<INDEX> (per-wallet)
 *   2. FLASH_LOAN_EXECUTOR_ADDRESS_<CHAIN> (per-chain, legacy)
 *   3. FLASH_LOAN_EXECUTOR_ADDRESS (global legacy fallback)
 * @param {string} chain - Chain name (base, mainnet, arbitrum)
 * @param {number} [walletIndex] - Wallet index for per-wallet lookup
 * @returns {string|null} Executor address or null if not configured
 */
export function getFlashLoanExecutorAddress(chain, walletIndex) {
  const chainKey = chain.toUpperCase();
  if (walletIndex != null) {
    const perWallet = process.env[`FLASH_LOAN_EXECUTOR_ADDRESS_${chainKey}_WALLET${walletIndex}`];
    if (perWallet) return perWallet;
  }
  return flashLoanExecutorAddress[chain]
    || process.env.FLASH_LOAN_EXECUTOR_ADDRESS
    || null;
}

// API URLs
export const BLUE_API_URL = process.env.BLUE_API_URL || "https://blue-api.morpho.org/graphql";

/**
 * Validate that required URLs are configured for a given chain.
 * Call this at startup before using URLs.
 * @param {string} chain - Chain name (base, mainnet, arbitrum)
 * @param {Object} options - Which URLs are required
 * @param {boolean} [options.rpc=true] - Require RPC URL
 * @param {boolean} [options.ws=true] - Require WebSocket URL
 * @param {boolean} [options.subgraph=false] - Require Uniswap subgraph URL
 * @throws {Error} If required URLs are missing
 */
export function validateUrlsForChain(chain, options = {}) {
  const { rpc = true, ws = true, subgraph = false } = options;
  const missing = [];

  if (rpc && !rpcUrl[chain]) {
    missing.push(`RPC_URL_${chain.toUpperCase()}`);
  }
  if (ws && !wsUrl[chain]) {
    missing.push(`WS_RPC_URL_${chain.toUpperCase()}`);
  }
  if (subgraph && !uniswapSubgraphUrl[chain]) {
    missing.push(`UNISWAP_SUBGRAPH_URL_${chain.toUpperCase()}`);
  }

  if (missing.length > 0) {
    throw new Error(
      `[Config] Missing required environment variables for chain "${chain}": ${missing.join(', ')}`
    );
  }
}
