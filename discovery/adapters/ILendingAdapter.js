/**
 * Interface for lending protocol discovery adapters.
 *
 * Each adapter discovers all lending markets on a given chain and returns
 * normalized LendingMarket objects. To add a new protocol, create a new file
 * in this directory that exports a class extending ILendingAdapter.
 *
 * @typedef {Object} LendingMarket
 * @property {string} protocol - Protocol name (e.g., 'aave', 'morpho')
 * @property {string} chain - Chain name
 * @property {string} marketId - Protocol-specific unique identifier
 * @property {Object} collateral - { address: string, symbol: string, decimals: number }
 * @property {Object} loan - { address: string, symbol: string, decimals: number }
 * @property {number} ltv - Max LTV as decimal (0-1)
 * @property {number} liquidationThreshold - As decimal (0-1)
 * @property {number} totalSupplyUsd - Total supply in USD
 * @property {number} totalBorrowUsd - Total borrow in USD
 * @property {number} utilization - Utilization ratio (0-1)
 * @property {number} borrowApr - Borrow APR as decimal
 * @property {number} supplyApr - Supply APR as decimal
 * @property {string} poolType - 'isolated' or 'shared'
 * @property {boolean} isActive - Whether market is active (not paused)
 * @property {boolean} isFrozen - Whether market is frozen
 * @property {boolean} borrowingEnabled - Whether borrowing is enabled
 * @property {Object} [raw] - Protocol-specific raw data
 */

export class ILendingAdapter {
  /** @returns {string} Protocol name used for file naming and filtering */
  get name() { throw new Error('Subclass must implement name'); }

  /** @returns {string[]} Chain names this adapter supports */
  get supportedChains() { throw new Error('Subclass must implement supportedChains'); }

  /**
   * Discover all lending markets on a chain.
   * @param {string} chain - Chain name (e.g., 'base', 'mainnet', 'arbitrum')
   * @param {import('ethers').Provider} provider - Ethers JSON-RPC provider
   * @returns {Promise<LendingMarket[]>}
   */
  async discoverMarkets(chain, provider) {
    throw new Error('Subclass must implement discoverMarkets');
  }
}
