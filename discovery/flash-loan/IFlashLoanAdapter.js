/**
 * Interface for flash loan liquidity discovery adapters.
 *
 * Each adapter checks available flash loan liquidity for a set of tokens
 * from a specific provider (e.g., Morpho Blue, Balancer Vault).
 *
 * @typedef {Object} FlashLoanLiquidity
 * @property {string} provider - Provider name (e.g., 'morpho', 'balancer')
 * @property {string} tokenAddress - Token contract address
 * @property {string} tokenSymbol - Token symbol
 * @property {number} tokenDecimals - Token decimals
 * @property {string} liquidity - Human-readable liquidity amount
 * @property {bigint} liquidityWei - Raw liquidity in wei
 */

export class IFlashLoanAdapter {
  /** @returns {string} Provider name */
  get name() { throw new Error('Subclass must implement name'); }

  /** @returns {string[]} Chain names this adapter supports */
  get supportedChains() { throw new Error('Subclass must implement supportedChains'); }

  /**
   * Fetch flash loan liquidity for a set of tokens.
   * @param {string} chain - Chain name
   * @param {Array<{address: string, symbol: string, decimals: number}>} tokens
   * @param {import('ethers').Provider} provider - Ethers provider
   * @returns {Promise<FlashLoanLiquidity[]>}
   */
  async fetchLiquidity(chain, tokens, provider) {
    throw new Error('Subclass must implement fetchLiquidity');
  }
}
