/**
 * Promise-based cache for block timestamps extracted from WebSocket newHeads.
 *
 * Eliminates the ~395ms event.getBlock() RPC call by caching timestamps
 * from raw newHeads messages intercepted in subscribeBlocks.
 *
 * Handles the race condition where a Swap event may arrive before the
 * corresponding newHeads message for the same block:
 *   - newHeads first (common): get() returns timestamp instantly
 *   - Swap first (rare): get() awaits a promise resolved when set() is called
 *   - Timeout (safety): get() returns null so caller can fall back to getBlock RPC
 */

const DEFAULT_TIMEOUT_MS = 2000;
const MAX_CACHE_SIZE = 50;

export class BlockTimestampCache {
  /** @type {Map<number, {timestamp: number|null, resolve: Function|null}>} */
  #entries = new Map();

  /**
   * Store a block timestamp (called when newHeads arrives).
   * If a pending promise exists for this block (swap arrived first),
   * resolves it immediately.
   * @param {number} blockNumber
   * @param {number} timestamp - Unix timestamp in seconds
   */
  set(blockNumber, timestamp) {
    if (!Number.isFinite(blockNumber) || !Number.isFinite(timestamp)) {
      return;
    }
    const existing = this.#entries.get(blockNumber);
    if (existing) {
      existing.timestamp = timestamp;
      if (existing.resolve) {
        existing.resolve(timestamp);
        existing.resolve = null;
      }
    } else {
      this.#entries.set(blockNumber, { timestamp, resolve: null });
    }
    this.#trim();
  }

  /**
   * Get a block timestamp. Returns immediately if cached,
   * otherwise waits up to timeoutMs for the newHeads message.
   * Returns null on timeout so the caller can fall back to getBlock RPC.
   * @param {number} blockNumber
   * @param {number} [timeoutMs=2000]
   * @returns {Promise<number|null>} Unix timestamp in seconds, or null on timeout
   */
  async get(blockNumber, timeoutMs = DEFAULT_TIMEOUT_MS) {
    const existing = this.#entries.get(blockNumber);
    if (existing && existing.timestamp != null) {
      return existing.timestamp;
    }

    return new Promise((resolve) => {
      // Check again in case set() was called between our check and here
      const entry = this.#entries.get(blockNumber);
      if (entry && entry.timestamp != null) {
        resolve(entry.timestamp);
        return;
      }

      if (entry) {
        entry.resolve = resolve;
      } else {
        this.#entries.set(blockNumber, { timestamp: null, resolve });
      }

      setTimeout(() => {
        const e = this.#entries.get(blockNumber);
        if (e && e.timestamp == null) {
          console.warn(`[BlockTimestampCache] Timeout waiting for block ${blockNumber} timestamp`);
          if (e.resolve) {
            e.resolve(null);
            e.resolve = null;
          }
        }
      }, timeoutMs);
    });
  }

  /**
   * Remove old entries to prevent unbounded growth.
   * Keeps the most recent MAX_CACHE_SIZE entries.
   */
  #trim() {
    if (this.#entries.size <= MAX_CACHE_SIZE) return;
    const keys = [...this.#entries.keys()].sort((a, b) => a - b);
    const toRemove = keys.length - MAX_CACHE_SIZE;
    for (let i = 0; i < toRemove; i++) {
      this.#entries.delete(keys[i]);
    }
  }

  /** @returns {number} Number of cached entries */
  get size() {
    return this.#entries.size;
  }
}
