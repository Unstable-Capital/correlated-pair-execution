/**
 * Interface for DEX pool discovery adapters.
 *
 * Each adapter finds pools for correlated token pairs on a specific DEX
 * (or family of DEXes with compatible interfaces, e.g. Uniswap V2 + SushiSwap).
 *
 * @typedef {Object} DexPool
 * @property {string} dex - DEX name (e.g., 'uniswap-v3', 'aerodrome', 'sushiswap')
 * @property {string} address - Pool contract address
 * @property {number} fee - Fee in bps (e.g., 30 = 0.3%)
 * @property {string} feePercent - Human readable (e.g., '0.3%')
 * @property {number} tvlUsd - Total value locked in USD
 * @property {string} token0Reserve - Token0 reserve amount (human readable)
 * @property {string} token1Reserve - Token1 reserve amount (human readable)
 * @property {boolean} isActive - Has liquidity and price
 */

export class IDexAdapter {
  /** @returns {string} DEX name */
  get name() { throw new Error('Subclass must implement name'); }

  /** @returns {string[]} Chain names this adapter supports */
  get supportedChains() { throw new Error('Subclass must implement supportedChains'); }

  /**
   * Find pools for given correlated pairs.
   * @param {import('../correlation.js').CorrelatedPair[]} pairs
   * @param {string} chain - Chain name
   * @param {import('ethers').Provider} provider
   * @param {Map<string,number>} tokenPrices - Map from lowercase address to USD price
   * @returns {Promise<Map<string, DexPool[]>>} Map from pairKey to pool array
   */
  async findPools(pairs, chain, provider, tokenPrices) {
    throw new Error('Subclass must implement findPools');
  }
}
