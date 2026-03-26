/**
 * ILendingProviderManager Interface
 *
 * Defines the contract for lending provider management.
 * This interface enables:
 * - Easy mocking for unit tests
 * - Swapping implementations without changing callers
 * - Clear documentation of required methods
 *
 * Implementations: LendingProviderManager
 */

/**
 * @typedef {Object} TokenPosition
 * @property {number} collateral - Collateral amount
 * @property {number} debt - Debt amount
 * @property {number} asset - Asset amount (for earning)
 * @property {number} wallet - Wallet balance
 * @property {number} net - Net balance (collateral + asset - debt)
 * @property {number} usdNet - Net balance in USD
 * @property {number} usdPrice - Token USD price
 * @property {string} [symbol] - Token symbol
 */

/**
 * @typedef {Object} TotalPosition
 * @property {TokenPosition} token0
 * @property {TokenPosition} token1
 */

/**
 * @typedef {Object} TargetLtvs
 * @property {number|null} token0 - Target LTV for token0 leverage
 * @property {number|null} token1 - Target LTV for token1 leverage
 */

/**
 * @typedef {Object} MarketToUnwind
 * @property {string} marketId - Provider market ID
 * @property {string} token - 'token0' or 'token1'
 * @property {string} marketType - 'earning' or 'lending'
 */

/**
 * @typedef {Object} ProviderPositionData
 * @property {Object} position - Provider-specific position data
 * @property {number} tradingLtv - Trading LTV for the market
 * @property {number} targetLtv - Target LTV for the market
 * @property {string} providerId - Provider ID
 */

export class ILendingProviderManager {
  constructor() {
    if (new.target === ILendingProviderManager) {
      throw new Error('ILendingProviderManager is an interface and cannot be instantiated directly');
    }
  }

  // ===========================================================================
  // POSITION QUERIES
  // ===========================================================================

  /**
   * Get providers with non-zero positions.
   * Returns full provider objects for protocol-aware position determination.
   * @returns {import('./base.js').BaseProvider[]}
   */
  getNonZeroProviders() {
    throw new Error('ILendingProviderManager.getNonZeroProviders() must be implemented');
  }

  /**
   * Get aggregated position across all providers with non-zero positions.
   * Computed on-demand (not stored) to avoid stale data.
   * @returns {TotalPosition}
   */
  readAggregatedPosition() {
    throw new Error('ILendingProviderManager.readAggregatedPosition() must be implemented');
  }

  /**
   * Get target LTVs for the active lending markets.
   * @returns {TargetLtvs}
   */
  getActiveMarketTargetLtv() {
    throw new Error('ILendingProviderManager.getActiveMarketTargetLtv() must be implemented');
  }

  /**
   * Get trading LTVs for the active lending markets.
   * @returns {TargetLtvs}
   */
  getActiveMarketTradingLtv() {
    throw new Error('ILendingProviderManager.getActiveMarketTradingLtv() must be implemented');
  }

  /**
   * Get position data for the active lending provider for a specific slot.
   * @param {string} slot - 'token0' or 'token1'
   * @param {Object} [context] - Context with userAddress (optional, falls back to cached)
   * @returns {ProviderPositionData}
   */
  readLendingPosition(slot, context) {
    throw new Error('ILendingProviderManager.readLendingPosition() must be implemented');
  }

  /**
   * Get position data for the active earning provider for a specific slot.
   * @param {string} slot - 'token0' or 'token1'
   * @param {Object} [context] - Context with userAddress (optional, falls back to cached)
   * @returns {ProviderPositionData}
   */
  readEarningPosition(slot, context) {
    throw new Error('ILendingProviderManager.readEarningPosition() must be implemented');
  }

  // ===========================================================================
  // POSITION CHECKING
  // ===========================================================================

  /**
   * Check if protocol position is cached.
   * @returns {boolean}
   */
  hasPosition() {
    throw new Error('ILendingProviderManager.hasPosition() must be implemented');
  }

  // ===========================================================================
  // MULTI-MARKET OPERATIONS
  // ===========================================================================

  /**
   * Select which market to unwind in multi-market error scenarios.
   * @param {Object} walletPosition - Wallet balances {token0: {wallet}, token1: {wallet}}
   * @param {Object} [context] - Context with userAddress (optional, falls back to cached)
   * @returns {MarketToUnwind}
   */
  selectMarketToUnwind(walletPosition, context) {
    throw new Error('ILendingProviderManager.selectMarketToUnwind() must be implemented');
  }

  // ===========================================================================
  // LENDING OPERATIONS (delegated to active provider)
  // ===========================================================================

  /**
   * Supply collateral to the active lending market.
   * @param {string} slot - 'token0' or 'token1'
   * @param {Object} params - Provider-specific parameters
   * @returns {Promise<string>} - Transaction hash
   */
  async supplyCollateral(slot, params) {
    throw new Error('ILendingProviderManager.supplyCollateral() must be implemented');
  }

  /**
   * Withdraw collateral from the active lending market.
   * @param {string} slot - 'token0' or 'token1'
   * @param {Object} params - Provider-specific parameters
   * @returns {Promise<string>} - Transaction hash
   */
  async withdrawCollateral(slot, params) {
    throw new Error('ILendingProviderManager.withdrawCollateral() must be implemented');
  }

  /**
   * Borrow from the active lending market.
   * @param {string} slot - 'token0' or 'token1'
   * @param {Object} params - Provider-specific parameters
   * @returns {Promise<string>} - Transaction hash
   */
  async borrow(slot, params) {
    throw new Error('ILendingProviderManager.borrow() must be implemented');
  }

  /**
   * Repay debt to the active lending market.
   * @param {string} slot - 'token0' or 'token1'
   * @param {Object} params - Provider-specific parameters
   * @returns {Promise<string>} - Transaction hash
   */
  async repay(slot, params) {
    throw new Error('ILendingProviderManager.repay() must be implemented');
  }

  // ===========================================================================
  // EARNING OPERATIONS (delegated to active provider)
  // ===========================================================================

  /**
   * Supply to the active earning market.
   * @param {string} slot - 'token0' or 'token1'
   * @param {Object} params - Provider-specific parameters
   * @returns {Promise<string>} - Transaction hash
   */
  async supply(slot, params) {
    throw new Error('ILendingProviderManager.supply() must be implemented');
  }

  /**
   * Withdraw from the active earning market.
   * @param {string} slot - 'token0' or 'token1'
   * @param {Object} params - Provider-specific parameters
   * @returns {Promise<string>} - Transaction hash
   */
  async withdraw(slot, params) {
    throw new Error('ILendingProviderManager.withdraw() must be implemented');
  }
}

/**
 * Create a mock ILendingProviderManager for testing.
 * @param {Object} overrides - Override specific methods/properties
 * @returns {ILendingProviderManager}
 */
export function createMockLendingProviderManager(overrides = {}) {
  const defaultPosition = {
    token0: { collateral: 0, debt: 0, asset: 0, wallet: 0, net: 0, usdNet: 0, usdPrice: 1 },
    token1: { collateral: 0, debt: 0, asset: 0, wallet: 0, net: 0, usdNet: 0, usdPrice: 1 },
  };

  const _providers = overrides.providers ?? [];
  const _aggregatedPosition = overrides.aggregatedPosition ?? defaultPosition;

  return {
    getNonZeroProviders: overrides.getNonZeroProviders ?? function(context) { return _providers; },
    readAggregatedPosition: overrides.readAggregatedPosition ?? function(context) { return _aggregatedPosition; },

    getActiveMarketTargetLtv: overrides.getActiveMarketTargetLtv ?? (() => ({ token0: 0.8, token1: 0.8 })),
    getActiveMarketTradingLtv: overrides.getActiveMarketTradingLtv ?? (() => ({ token0: 0.7, token1: 0.7 })),
    readLendingPosition: overrides.readLendingPosition ?? ((slot) => ({
      position: defaultPosition,
      tradingLtv: 0.7,
      targetLtv: 0.8,
      providerId: 'mock-provider',
    })),
    readEarningPosition: overrides.readEarningPosition ?? ((slot) => ({
      position: defaultPosition,
      providerId: 'mock-earning-provider',
    })),

    hasPosition: overrides.hasPosition ?? (() => true),
    totalPosition: _aggregatedPosition,

    selectMarketToUnwind: overrides.selectMarketToUnwind ?? (() => ({
      marketId: 'mock-market',
      token: 'token0',
      marketType: 'earning',
    })),

    supplyCollateral: overrides.supplyCollateral ?? (async () => '0xmockhash'),
    withdrawCollateral: overrides.withdrawCollateral ?? (async () => '0xmockhash'),
    borrow: overrides.borrow ?? (async () => '0xmockhash'),
    repay: overrides.repay ?? (async () => '0xmockhash'),
    supply: overrides.supply ?? (async () => '0xmockhash'),
    withdraw: overrides.withdraw ?? (async () => '0xmockhash'),
    invalidateAllCaches: overrides.invalidateAllCaches ?? (() => {}),
    getBestMarkets: overrides.getBestMarkets ?? (() => []),
  };
}
