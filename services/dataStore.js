/**
 * DataStore - Manages raw data storage for swaps and generic exchange rates.
 *
 * Responsibilities:
 * - Stores raw swap and exchange rate arrays in memory
 * - Handles data normalization (timestamp, midPrice calculation)
 * - Persists data to files
 * - Trims old data beyond the configured window
 *
 * Does NOT handle:
 * - Data fetching (that's done by subscribers/pollers)
 * - Data aggregation (that's done by Aggregator)
 * - Signal calculation (that's done by PositionStateMachine)
 */

import fs from 'fs';
import os from 'os';

export class DataStore {
  /**
   * @param {Object} config
   * @param {string} config.swapFilePath - Path to swap history file
   * @param {number} [config.timeWindowDays] - Days of data to retain (time-based mode)
   * @param {number} [config.windowBlocks] - Number of blocks to retain (block-based mode)
   */
  constructor(config) {
    if (!config.swapFilePath) {
      throw new Error('[DataStore] config.swapFilePath is required');
    }
    if (!config.timeWindowDays && !config.windowBlocks) {
      throw new Error('[DataStore] Either config.timeWindowDays or config.windowBlocks is required');
    }

    this.swapFilePath = config.swapFilePath;
    this.timeWindowDays = config.timeWindowDays;
    this.windowBlocks = config.windowBlocks;

    this.swaps = [];
    this.rates = {};                    // Generic exchange rates keyed by symbol
    this.latestBlockNumber = null;      // For swap block-based trimming
  }

  /**
   * Initialize with historical data.
   * @param {Array<Object>} swaps - Historical swaps
   * @param {Object} [opts] - Options object: { rates?: { [symbol]: Array<{ blockNumber, rate, timestamp }> } }
   */
  initialize(swaps, opts) {
    this.swaps = swaps.map(s => this.normalizeSwap(s));

    if (opts && typeof opts === 'object' && !Array.isArray(opts)) {
      if (opts.rates) {
        this.rates = { ...opts.rates };
      }
    }

    // Track latest block for block-based trimming (swaps only)
    if (this.windowBlocks) {
      if (this.swaps.length > 0) {
        this.latestBlockNumber = Math.max(...this.swaps.map(s => s.blockNumber).filter(Boolean));
      }
    }

    this.trimSwaps();

    console.log(`[DataStore] Initialized with ${this.swaps.length} swaps`);
  }

  /**
   * Normalize a swap record.
   * @param {Object} swap - Raw swap
   * @returns {Object} - Normalized swap with timestamp, midPrice, and blockNumber
   */
  normalizeSwap(swap) {
    const normalized = { ...swap };
    normalized.timestamp = Number(swap.timestamp);

    // Normalize blockNumber (live swaps have it directly, historical has transaction.blockNumber)
    if (normalized.blockNumber === undefined) {
      if (swap.transaction?.blockNumber !== undefined) {
        normalized.blockNumber = Number(swap.transaction.blockNumber);
      }
    } else {
      normalized.blockNumber = Number(normalized.blockNumber);
    }

    // Use pre-computed midPrice if present (non-Uniswap adapters), else derive from sqrtPriceX96
    if (normalized.midPrice != null) {
      normalized.midPrice = Number(normalized.midPrice);
    } else if (swap.sqrtPriceX96) {
      const sqrtPrice = Number(swap.sqrtPriceX96);
      const sqrtRatio = sqrtPrice / Math.pow(2, 96);
      normalized.midPrice = Math.pow(sqrtRatio, 2);
    }

    // Validate calculated/provided midPrice
    if (normalized.midPrice != null && !Number.isFinite(normalized.midPrice)) {
      throw new Error(`[DataStore] Invalid midPrice: ${normalized.midPrice} (sqrtPriceX96=${swap.sqrtPriceX96})`);
    }

    return normalized;
  }

  /**
   * Append a new swap to memory and persist to file.
   * Dummy swaps (swap.dummy === true) are added to memory but not persisted.
   * @param {Object} swap - New swap
   * @returns {Object} - Normalized swap
   */
  async appendSwap(swap) {
    const normalized = this.normalizeSwap(swap);
    this.swaps.push(normalized);

    // Update latest block for block-based trimming
    if (this.windowBlocks && normalized.blockNumber) {
      this.latestBlockNumber = Math.max(this.latestBlockNumber ?? 0, normalized.blockNumber);
    }

    this.trimSwaps();

    // Skip file persistence for dummy swaps (used in manual signal mode)
    if (!swap.dummy) {
      await fs.promises.appendFile(
        this.swapFilePath,
        JSON.stringify(normalized) + os.EOL,
        { encoding: 'utf8' }
      );
    }

    const label = swap.dummy ? 'dummy swap' : 'swap';
    console.log(`[DataStore] Appended ${label} @${normalized.timestamp}, n=${this.swaps.length}`);

    return normalized;
  }

  /**
   * Trim swaps based on configured window (block-based or time-based).
   * No fallback: if windowBlocks is set but no block info yet, skip trimming.
   */
  trimSwaps() {
    if (this.windowBlocks) {
      // Block-based trimming only — no fallback to time-based
      if (!this.latestBlockNumber) {
        return; // No block info yet, skip trimming
      }
      const cutoffBlock = this.latestBlockNumber - this.windowBlocks;
      const firstInRange = this.swaps.findIndex(r => r.blockNumber >= cutoffBlock);
      if (firstInRange > 0) {
        this.swaps.splice(0, firstInRange);
      }
      return;
    }

    // Time-based trimming (only if windowBlocks not configured)
    if (this.timeWindowDays) {
      this.trimByTime(this.swaps);
    }
  }

  /**
   * Trim records older than the configured time window.
   * @param {Array<Object>} data - Array to trim (modified in place)
   */
  trimByTime(data) {
    const windowSecs = this.timeWindowDays * 24 * 3600;
    const cutoff = Math.floor(Date.now() / 1000) - windowSecs;
    const firstInRange = data.findIndex(r => r.timestamp >= cutoff);
    if (firstInRange > 0) {
      data.splice(0, firstInRange);
    }
  }

  /**
   * Get all swaps.
   * @returns {Array<Object>}
   */
  getSwaps() {
    return this.swaps;
  }

  /**
   * Get the latest swap.
   * @returns {Object|null}
   */
  getLatestSwap() {
    return this.swaps.length > 0 ? this.swaps[this.swaps.length - 1] : null;
  }

  /**
   * Append a generic exchange rate record.
   * @param {string} symbol - Rate symbol (e.g., 'wstETH', 'rETH')
   * @param {Object} record - { blockNumber, rate, timestamp }
   */
  appendRate(symbol, record) {
    if (!this.rates[symbol]) {
      this.rates[symbol] = [];
    }
    this.rates[symbol].push(record);
    this.trimRatesForSymbol(symbol);
  }

  /**
   * Trim a single symbol's rate array using the same window as swaps.
   * @param {string} symbol
   */
  trimRatesForSymbol(symbol) {
    const arr = this.rates[symbol];
    if (!arr || arr.length === 0) return;

    if (this.windowBlocks && this.latestBlockNumber) {
      const cutoffBlock = this.latestBlockNumber - this.windowBlocks;
      const firstInRange = arr.findIndex(r => r.blockNumber >= cutoffBlock);
      if (firstInRange > 0) arr.splice(0, firstInRange);
    } else if (this.timeWindowDays) {
      const cutoff = Math.floor(Date.now() / 1000) - this.timeWindowDays * 86400;
      const firstInRange = arr.findIndex(r => r.timestamp >= cutoff);
      if (firstInRange > 0) arr.splice(0, firstInRange);
    }
  }

  /**
   * Get all exchange rates, keyed by symbol.
   * @returns {Object} - { [symbol]: Array<{ blockNumber, rate, timestamp }> }
   */
  getRates() {
    return this.rates;
  }

  /**
   * Get exchange rates for a specific symbol.
   * @param {string} symbol - Rate symbol (e.g., 'wstETH', 'rETH')
   * @returns {Array<Object>} - Array of { blockNumber, rate, timestamp }
   */
  getRate(symbol) {
    return this.rates[symbol] ?? [];
  }

  /**
   * Trim each symbol's rate array by time window.
   * @param {number} windowSecs - Seconds of data to retain
   */
  trimRates(windowSecs) {
    if (!windowSecs) return;

    const cutoff = Math.floor(Date.now() / 1000) - windowSecs;
    for (const symbol of Object.keys(this.rates)) {
      const arr = this.rates[symbol];
      const firstInRange = arr.findIndex(r => r.timestamp >= cutoff);
      if (firstInRange > 0) {
        arr.splice(0, firstInRange);
      }
    }
  }
}
