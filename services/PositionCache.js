/**
 * Granular cache for position data points.
 *
 * Each key represents a specific piece of data (e.g., 'balance-token0', 'aave-reserve-token0').
 * Cache entries are valid until explicitly invalidated (no TTL by default).
 *
 * Usage:
 *   const cache = new PositionCache();
 *   cache.set('balance-token0', 1000n);
 *   const { valid, value } = cache.get('balance-token0');
 *   cache.invalidateAll();  // After successful transaction
 */
export class PositionCache {
  constructor() {
    this.data = new Map(); // key -> { value, valid: boolean }
  }

  /**
   * Get a cached value.
   * @param {string} key - Cache key
   * @returns {{ valid: boolean, value: * }} Cache entry status and value
   */
  get(key) {
    const entry = this.data.get(key);
    if (!entry || !entry.valid) {
      return { valid: false, value: undefined };
    }
    return { valid: true, value: entry.value };
  }

  /**
   * Set a cache value.
   * @param {string} key - Cache key
   * @param {*} value - Value to cache
   */
  set(key, value) {
    this.data.set(key, { value, valid: true });
  }

  /**
   * Check if a key has a valid cached value.
   * @param {string} key - Cache key
   * @returns {boolean}
   */
  isValid(key) {
    const entry = this.data.get(key);
    return entry?.valid === true;
  }

  /**
   * Invalidate a specific key.
   * @param {string} key - Cache key
   */
  invalidate(key) {
    const entry = this.data.get(key);
    if (entry) {
      entry.valid = false;
    }
  }

  /**
   * Invalidate all cached data.
   * Called after successful transactions to ensure fresh data on next read.
   */
  invalidateAll() {
    for (const entry of this.data.values()) {
      entry.valid = false;
    }
  }

  /**
   * Check if any data is cached and valid.
   * @returns {boolean}
   */
  hasValidData() {
    for (const entry of this.data.values()) {
      if (entry.valid) return true;
    }
    return false;
  }

  /**
   * Get all valid keys (for debugging).
   * @returns {string[]}
   */
  getValidKeys() {
    return [...this.data.entries()]
      .filter(([_, entry]) => entry.valid)
      .map(([key, _]) => key);
  }

  /**
   * Clear all data (both valid and invalid).
   */
  clear() {
    this.data.clear();
  }
}
