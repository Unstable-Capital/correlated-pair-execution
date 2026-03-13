/**
 * QuoteCoordinator
 *
 * Deduplicates aggregator quote fetches for data collection mode.
 * Multiple BPS configs triggering the same swap direction on the same block
 * should only fire one aggregator fetch per (chain, fromToken, toToken, amount, block).
 *
 * Uses two layers of caching:
 * 1. Inflight map: deduplicates concurrent requests (same key in-flight)
 * 2. Block cache: persists results for the current block so sequential combo
 *    sweeps within a single runDCPipeline() cycle reuse the same result.
 *
 * Uses the production getComparedQuotes() with userAddress=zeroAddress so
 * adapters skip the BUILD (assemble) phase and return price-only quotes.
 */

import { zeroAddress } from 'viem';
import { getComparedQuotes } from '../../aggregator/swapUtils.js';

export class QuoteCoordinator {
  constructor() {
    /** @type {Map<string, Promise>} In-flight dedup for concurrent requests */
    this.inflight = new Map();
    /** @type {Map<string, Object>} Resolved results cached per block */
    this.blockCache = new Map();
    /** @type {number|null} Block number of cached results */
    this.cachedBlock = null;
  }

  /**
   * Fetch quotes with deduplication per (chain, fromToken, toToken, amount, blockNumber).
   * Returns cached result if the same key was already fetched this block.
   *
   * @param {Object} params
   * @param {string} params.chain - Chain name (e.g., 'base')
   * @param {string} params.fromToken - From token address
   * @param {string} params.toToken - To token address
   * @param {string} params.amount - Quote amount in wei string
   * @param {number} params.blockNumber - Block number for dedup key
   * @param {string} [params.quoteLabel] - Optional label for cycle event annotation
   * @returns {Promise<Object>} - getComparedQuotes result
   */
  getQuotes({ chain, fromToken, toToken, amount, blockNumber, quoteLabel, pairIndex = null }) {
    const key = `${chain}|${fromToken}|${toToken}|${amount}|${blockNumber}`;

    // Clear block cache on new block
    if (blockNumber !== this.cachedBlock) {
      this.blockCache.clear();
      this.cachedBlock = blockNumber;
    }

    // Return from block cache if already resolved this cycle
    if (this.blockCache.has(key)) {
      return Promise.resolve(this.blockCache.get(key));
    }

    // Return inflight promise if concurrent request in progress
    const existing = this.inflight.get(key);
    if (existing) return existing;

    const promise = getComparedQuotes({
      chain,
      fromToken,
      toToken,
      amount,
      userAddress: zeroAddress,
      provider: null,
      logComparison: false,
      minQuotes: Infinity,
      meta: quoteLabel ? { quoteLabel } : {},
      pairIndex,
    })
      .then(result => {
        this.blockCache.set(key, result);
        return result;
      })
      .finally(() => {
        this.inflight.delete(key);
      });

    this.inflight.set(key, promise);
    return promise;
  }

  /**
   * Number of in-flight requests (for diagnostics).
   * @returns {number}
   */
  get pendingCount() {
    return this.inflight.size;
  }
}
