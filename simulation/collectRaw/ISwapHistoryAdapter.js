/**
 * Interface for per-DEX swap history adapters.
 *
 * Each adapter normalizes swap data from its DEX-specific source
 * (subgraph or eth_getLogs) into a common NormalizedSwap format.
 *
 * @typedef {Object} NormalizedSwap
 * @property {string} id - Unique identifier
 * @property {number} blockNumber
 * @property {number} logIndex
 * @property {number} timestamp - Unix seconds
 * @property {string} token0Amount - Signed decimal string (negative = sold)
 * @property {string} token1Amount - Signed decimal string (negative = sold)
 * @property {string} midPrice - token1/token0 instantaneous price
 * @property {string} dex - Adapter name
 * @property {string} poolAddress - Lowercase pool address
 *
 * @typedef {Object} TokenInfo
 * @property {{address: string, decimals: number, symbol: string}} token0
 * @property {{address: string, decimals: number, symbol: string}} token1
 */

export class ISwapHistoryAdapter {
  /** @returns {string} Adapter name (e.g. 'uniswap-v3', 'curve', 'fluid-dex') */
  get name() { throw new Error('not implemented'); }

  /** @returns {string[]} Supported chain names (e.g. ['mainnet', 'base', 'arbitrum']) */
  get supportedChains() { throw new Error('not implemented'); }

  /** @returns {boolean} True if adapter requires an ethers Provider (eth_getLogs-based) */
  get needsProvider() { return false; }

  /**
   * Fetch swaps for a block range.
   * @param {string} chain
   * @param {string} poolAddress
   * @param {number} blockFrom - Inclusive
   * @param {number} blockTo - Inclusive
   * @param {Object} opts
   * @param {import('ethers').Provider} [opts.provider] - Required if needsProvider=true
   * @param {TokenInfo} opts.tokenInfo - Token metadata for decimal normalization
   * @returns {Promise<NormalizedSwap[]>}
   */
  async fetchSwaps(chain, poolAddress, blockFrom, blockTo, opts) {
    throw new Error('not implemented');
  }
}
