import { ethers } from 'ethers';
import { erc20Abi } from '../config/abis/index.js';
import { retry } from './retry.js';
import { PositionCache } from './PositionCache.js';

// Minimal ABI for multicall balance fetching
const BALANCE_OF_ABI = ['function balanceOf(address owner) view returns (uint256)'];

/**
 * TokenService - Unified service for token metadata, contract access, and wallet position caching.
 *
 * Static metadata (address, symbol, decimals) is immutable.
 * Wallet position is cached and refreshed on-demand.
 * Protocol position data (collateral, debt) lives in LendingProviderManager.
 *
 * Position API (consistent with provider pattern):
 *   - getPosition(userAddress) → returns cached position, fetches if not cached (only exposed method)
 *   - _fetchPosition(userAddress) → internal: invalidates, fetches, caches
 *   - hasPosition() → checks if position is cached
 */
export class TokenService {
  /**
   * @param {Object} params
   * @param {Object} params.token0 - {address, symbol, decimals}
   * @param {Object} params.token1 - {address, symbol, decimals}
   * @param {Object} params.contracts - {token0: Contract, token1: Contract}
   */
  constructor({ token0, token1, contracts }) {
    if (!token0?.address || !token0?.symbol || token0?.decimals == null) {
      throw new Error('TokenService: token0 requires address, symbol, and decimals');
    }
    if (!token1?.address || !token1?.symbol || token1?.decimals == null) {
      throw new Error('TokenService: token1 requires address, symbol, and decimals');
    }
    if (!contracts?.token0 || !contracts?.token1) {
      throw new Error('TokenService: contracts.token0 and contracts.token1 are required');
    }

    this.token0 = Object.freeze({
      address: token0.address,
      symbol: token0.symbol,
      decimals: Number(token0.decimals),
    });

    this.token1 = Object.freeze({
      address: token1.address,
      symbol: token1.symbol,
      decimals: Number(token1.decimals),
    });

    this.contracts = Object.freeze({
      token0: contracts.token0,
      token1: contracts.token1,
    });

    // Granular cache for wallet balances
    this.cache = new PositionCache();

    // Track the last user address for cache key generation
    this._lastUserAddress = null;
  }

  // ========== Cache Key Helpers ==========

  /**
   * Get cache keys.
   * No userAddress needed since this is a single-user system (signing wallet only).
   * @returns {Object} Cache key map
   * @private
   */
  _cacheKeys() {
    return {
      balance0: `wallet:balance:token0`,
      balance1: `wallet:balance:token1`,
    };
  }


  /**
   * Create TokenService by fetching metadata from chain
   * @param {string} token0Address - First token contract address
   * @param {string} token1Address - Second token contract address
   * @param {Object} provider - Ethers provider or signer instance
   * @returns {Promise<TokenService>}
   */
  static async create(token0Address, token1Address, provider) {
    try {
      // Create token contract instances
      const token0Contract = new ethers.Contract(token0Address, erc20Abi, provider);
      const token1Contract = new ethers.Contract(token1Address, erc20Abi, provider);

      // Fetch token metadata with retry per call, sequentially to avoid burst
      const token0Decimals = await retry(() => token0Contract.decimals(), {
        label: '[TokenService] token0.decimals'
      });

      const token1Decimals = await retry(() => token1Contract.decimals(), {
        label: '[TokenService] token1.decimals'
      });

      const token0Symbol = await retry(() => token0Contract.symbol(), {
        label: '[TokenService] token0.symbol'
      });

      const token1Symbol = await retry(() => token1Contract.symbol(), {
        label: '[TokenService] token1.symbol'
      });

      return new TokenService({
        token0: {
          address: token0Address,
          symbol: token0Symbol,
          decimals: Number(token0Decimals),
        },
        token1: {
          address: token1Address,
          symbol: token1Symbol,
          decimals: Number(token1Decimals),
        },
        contracts: {
          token0: token0Contract,
          token1: token1Contract,
        },
      });
    } catch (error) {
      console.error('[TokenService] Failed to initialize token service');
      throw error;
    }
  }

  // ========== Metadata Access ==========

  /**
   * Get token metadata by slot
   * @param {'token0' | 'token1'} slot
   * @returns {{address: string, symbol: string, decimals: number}}
   */
  get(slot) {
    if (slot !== 'token0' && slot !== 'token1') {
      throw new Error(`TokenService.get: invalid slot '${slot}', must be 'token0' or 'token1'`);
    }
    return slot === 'token0' ? this.token0 : this.token1;
  }

  /**
   * Get the opposite token's metadata
   * @param {'token0' | 'token1'} slot
   * @returns {{address: string, symbol: string, decimals: number}}
   */
  getOpposite(slot) {
    if (slot !== 'token0' && slot !== 'token1') {
      throw new Error(`TokenService.getOpposite: invalid slot '${slot}', must be 'token0' or 'token1'`);
    }
    return slot === 'token0' ? this.token1 : this.token0;
  }

  /**
   * Get the opposite slot name
   * @param {'token0' | 'token1'} slot
   * @returns {'token0' | 'token1'}
   */
  getOppositeSlot(slot) {
    if (slot !== 'token0' && slot !== 'token1') {
      throw new Error(`TokenService.getOppositeSlot: invalid slot '${slot}', must be 'token0' or 'token1'`);
    }
    return slot === 'token0' ? 'token1' : 'token0';
  }

  /**
   * Get token decimals by slot
   * @param {'token0' | 'token1'} slot
   * @returns {number}
   */
  getDecimals(slot) {
    return this.get(slot).decimals;
  }

  /**
   * Get token symbol by slot
   * @param {'token0' | 'token1'} slot
   * @returns {string}
   */
  getSymbol(slot) {
    return this.get(slot).symbol;
  }

  /**
   * Get token address by slot
   * @param {'token0' | 'token1'} slot
   * @returns {string}
   */
  getAddress(slot) {
    return this.get(slot).address;
  }

  // ========== Contract Access ==========

  /**
   * Get token contract instance by slot
   * @param {'token0' | 'token1'} slot
   * @returns {import('ethers').Contract}
   */
  getContract(slot) {
    if (slot !== 'token0' && slot !== 'token1') {
      throw new Error(`TokenService.getContract: invalid slot '${slot}', must be 'token0' or 'token1'`);
    }
    return slot === 'token0' ? this.contracts.token0 : this.contracts.token1;
  }

  // ========== Utility ==========

  /**
   * Get a display string for logging
   * @returns {string}
   */
  toString() {
    return `${this.token0.symbol}/${this.token1.symbol}`;
  }

  // ========== Wallet Position ==========

  /**
   * Get wallet position, fetching if not cached.
   * Returns the position directly (no separate .position field).
   *
   * @param {string} userAddress - User address (required for fetch if cache miss)
   * @returns {Promise<Object>} Wallet position
   */
  async getPosition(userAddress) {
    this._lastUserAddress = userAddress;
    const keys = this._cacheKeys();

    // Check if cache is valid
    if (this.cache.isValid(keys.balance0) && this.cache.isValid(keys.balance1)) {
      return this.readPosition({ userAddress });
    }

    // Fetch from chain
    return this._fetchPosition(userAddress);
  }

  /**
   * Check if wallet position is cached.
   * @returns {boolean}
   */
  hasPosition() {
    const keys = this._cacheKeys();
    return this.cache.isValid(keys.balance0) && this.cache.isValid(keys.balance1);
  }

  /**
   * Internal: Fetch wallet position from chain and cache it.
   * Always makes network calls. Invalidates cache first for safety.
   *
   * @param {string} userAddress - User address to check
   * @returns {Promise<Object>} Wallet position with token metadata and balances
   * @private
   */
  async _fetchPosition(userAddress) {
    const keys = this._cacheKeys();

    // Invalidate first - if fetch fails, cache stays invalid
    this.cache.invalidate(keys.balance0);
    this.cache.invalidate(keys.balance1);

    const [balance0, balance1] = await Promise.all([
      retry(
        () => this.contracts.token0.balanceOf(userAddress),
        { label: '[TokenService] token0.balanceOf' }
      ),
      retry(
        () => this.contracts.token1.balanceOf(userAddress),
        { label: '[TokenService] token1.balanceOf' }
      ),
    ]);

    // Populate cache
    this.cache.set(keys.balance0, balance0);
    this.cache.set(keys.balance1, balance1);

    return this.readPosition({ userAddress });
  }

  // ========== Multicall Support ==========

  /**
   * Get multicall specs for wallet balances.
   * Only returns specs for data that isn't cached.
   *
   * @param {Object} context
   * @param {string} context.userAddress - User address to check balances for
   * @returns {Array<Object>} Multicall specs for uncached data
   */
  getMulticallSpecs({ userAddress }) {
    const specs = [];
    const keys = this._cacheKeys();

    if (!this.cache.isValid(keys.balance0)) {
      specs.push({
        name: keys.balance0,
        target: this.token0.address,
        abi: BALANCE_OF_ABI,
        method: 'balanceOf',
        args: [userAddress],
      });
    }

    if (!this.cache.isValid(keys.balance1)) {
      specs.push({
        name: keys.balance1,
        target: this.token1.address,
        abi: BALANCE_OF_ABI,
        method: 'balanceOf',
        args: [userAddress],
      });
    }

    return specs;
  }

  /**
   * Parse multicall results and populate cache.
   *
   * @param {Object} values - Map of spec name -> decoded value from multicall
   * @param {Object} context
   * @param {string} context.userAddress - User address (stored for reference)
   */
  parseAndCacheResults(values, { userAddress }) {
    const keys = this._cacheKeys();
    this._lastUserAddress = userAddress;

    if (values[keys.balance0] !== undefined) {
      this.cache.set(keys.balance0, values[keys.balance0]);
    }

    if (values[keys.balance1] !== undefined) {
      this.cache.set(keys.balance1, values[keys.balance1]);
    }
  }

  /**
   * Build position object from cached data.
   *
   * @param {Object} [context] - Context (userAddress no longer needed for cache keys)
   * @returns {Object} Wallet position
   */
  readPosition(context) {
    const keys = this._cacheKeys();

    const balance0Entry = this.cache.get(keys.balance0);
    const balance1Entry = this.cache.get(keys.balance1);

    if (!balance0Entry.valid || !balance1Entry.valid) {
      throw new Error('[TokenService] Cannot build position: cache incomplete');
    }

    return {
      token0: {
        symbol: this.token0.symbol,
        decimals: this.token0.decimals,
        address: this.token0.address,
        wallet: Number(ethers.formatUnits(balance0Entry.value, this.token0.decimals)),
        walletWei: balance0Entry.value.toString(), // Raw wei for contract calls
      },
      token1: {
        symbol: this.token1.symbol,
        decimals: this.token1.decimals,
        address: this.token1.address,
        wallet: Number(ethers.formatUnits(balance1Entry.value, this.token1.decimals)),
        walletWei: balance1Entry.value.toString(), // Raw wei for contract calls
      },
    };
  }

  /**
   * Invalidate all cached data.
   * Called after successful transactions.
   */
  invalidateCache() {
    this.cache.invalidateAll();
  }

  /**
   * Invalidate specific cache keys.
   * Called when multicall specs fail, so they can be retried.
   * @param {string[]} keys - Cache keys to invalidate
   */
  invalidateKeys(keys) {
    for (const key of keys) {
      this.cache.invalidate(key);
    }
  }
}
