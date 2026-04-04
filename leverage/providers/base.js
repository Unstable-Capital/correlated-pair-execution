import { logTrade } from "../../services/logger.js";
import { PositionCache } from "../../services/PositionCache.js";

export class BaseProvider {
  constructor({ id, protocol, chain, marketType, marketRoles = [] }) {
    this.id = id;
    this.protocol = protocol;
    this.chain = chain;
    this.marketType = marketType; // 'earning', 'lending', or 'both' (for Aave)
    this.marketRoles = marketRoles; // MarketRole enum values indicating provider's purpose

    // Granular cache for multicall support - all position data flows through cache
    this.cache = new PositionCache();

    // Track last user address for cache key generation
    this._lastUserAddress = null;

    if (!marketType || !['earning', 'lending', 'both'].includes(marketType)) {
      throw new Error(`[Provider] marketType must be 'earning', 'lending', or 'both', got: ${marketType}`);
    }
  }

  /**
   * Check if provider has a specific market role.
   * @param {string} role - MarketRole enum value
   * @returns {boolean}
   */
  hasRole(role) {
    return this.marketRoles.includes(role);
  }

  /**
   * Determine the position state for this provider.
   * Subclasses must implement this to return the appropriate Position enum value.
   * @returns {string} Position enum value
   */
  determinePosition() {
    throw new Error("determinePosition must be implemented by subclass");
  }

  // ========== Position API ==========

  /**
   * Check if position is cached (convenience wrapper for hasCachedPosition).
   * @param {Object} [context] - Context with userAddress (uses last if not provided)
   * @returns {boolean}
   */
  hasPosition(context) {
    return this.hasCachedPosition(context || { userAddress: this._lastUserAddress });
  }

  // ========== Position Utilities ==========

  /**
   * Check if provider has non-zero position values.
   * Uses cached position data (no parameters needed).
   * @returns {boolean}
   */
  hasNonZeroPosition() {
    let position;
    try {
      position = this.readPosition();
    } catch {
      return false; // Cache incomplete
    }

    // Keys that represent metadata/oracle data, not actual position amounts
    const NON_POSITION_KEYS = new Set([
      'usdPrice',
      'morphoOracle',   // Contains oracle feed data (price, priceScale, etc.)
      'fluidOracle',    // Fluid oracle data (oraclePriceOperate, etc.)
      'eulerOracle',    // Euler oracle data
      'price',          // Oracle price value
      'priceScale',     // Oracle price scale
      'collateralSlot', // Slot metadata
      'loanSlot',       // Slot metadata
    ]);

    const hasNonZero = (value, key = null) => {
      if (key && NON_POSITION_KEYS.has(key)) {
        return false;
      }
      if (value == null) {
        return false;
      }
      if (typeof value === "object") {
        return Object.entries(value).some(([childKey, childValue]) => hasNonZero(childValue, childKey));
      }
      const numeric = Number(value);
      return Number.isFinite(numeric) && numeric !== 0;
    };
    return hasNonZero(position);
  }

  // ========== Multicall Support ==========

  /**
   * Get multicall specs for this provider's data.
   * Only returns specs for data that isn't cached.
   * Subclasses should override this.
   *
   * @param {Object} context - { userAddress, tokenService, ... }
   * @returns {Array<Object>} Multicall specs for uncached data
   */
  getMulticallSpecs(context) {
    // Default: no multicall support
    return [];
  }

  /**
   * Parse multicall results and populate cache.
   * Subclasses should override this.
   *
   * @param {Object} values - Map of spec name -> decoded value from multicall
   * @param {Object} context - { userAddress, tokenService, ... }
   */
  parseAndCacheResults(values, context) {
    // Default: no-op, subclasses implement
  }

  /**
   * Build position object from cached data.
   * Subclasses MUST override this.
   *
   * @param {Object} context - { userAddress, tokenService, ... }
   * @returns {Object} Provider position
   */
  readPosition(context) {
    throw new Error("readPosition must be implemented by subclass");
  }

  /**
   * Invalidate all cached data.
   * Called after successful transactions.
   */
  invalidateCache() {
    this.cache.invalidateAll();
  }

  /**
   * Check if provider has valid cached data for building position.
   * Subclasses should override this.
   * @param {Object} context - { userAddress, ... }
   * @returns {boolean}
   */
  hasCachedPosition(context) {
    // Default: no cached data
    return false;
  }
}

export function logProviderTokenPosition(providerId, tokenSymbol, { wallet = "0", collateral = "0", asset = "0", debt = "0", net, usdNet }) {
  const netNum = Number(net || 0);
  const usdNetNum = Number(usdNet || 0);
  const msg = `[Provider ${providerId}] ${tokenSymbol} NET: ${netNum.toFixed(6)} ($${usdNetNum.toFixed(
    2
  )}) | wallet: ${wallet} | collateral: ${collateral} | asset: ${asset} | debt: ${debt}`;
  console.log(msg);
  logTrade(msg);
}

// Abstract-capability class for lending-style operations. Applied as a mixin to providers.
export class LendingBehavior {
  // Supply collateral
  async supplyCollateral() {
    throw new Error("supplyCollateral must be implemented");
  }

  // Withdraw collateral
  async withdrawCollateral() {
    throw new Error("withdrawCollateral must be implemented");
  }

  // Borrow asset
  async borrow() {
    throw new Error("borrow must be implemented");
  }

  // Repay debt
  async repay() {
    throw new Error("repay must be implemented");
  }

  calculateTotalLiquidity() {
    throw new Error("calculateTotalLiquidity must be implemented");
  }

  getTargetLtv() {
    throw new Error("getTargetLtv must be implemented");
  }

  getTradingLtv() {
    throw new Error("getTradingLtv must be implemented");
  }
}

// Abstract-capability class for earning-style operations. Applied as a mixin to providers.
export class EarningBehavior {
  // Optional generic supply hook (non-collateral)
  async supply() {
    throw new Error("supply must be implemented");
  }

  async withdraw() {
    throw new Error("withdraw must be implemented");
  }
}

// Simple mixin helper to graft capability class prototypes onto provider classes.
// Basically hooks up `LendingBehavior` and `EarningBehavior` base classes to `AaveProvider` and `MorphoProvider` target classes.
export function applyMixins(targetClass, baseClasses) {
  for (const baseClass of baseClasses) {
    Object.getOwnPropertyNames(baseClass.prototype).forEach((name) => {
      if (name === "constructor") return;
      if (Object.prototype.hasOwnProperty.call(targetClass.prototype, name)) {
        return; // keep provider's implementation if it exists
      }
      // If provider implementation doesn't exist, copy from base class, which include methods that throw if not implemented.
      // This essentially helps enforce that the provider implements the required methods at run time.
      Object.defineProperty(
        targetClass.prototype,
        name,
        Object.getOwnPropertyDescriptor(baseClass.prototype, name)
      );
    });
  }
}

export function createProviderId(protocol, parts = []) {
  return [protocol, ...parts].join(":");
}
