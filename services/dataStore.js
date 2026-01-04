/**
 * DataStore - Manages raw data storage for swaps and Lido.
 *
 * Responsibilities:
 * - Stores raw swap and Lido arrays in memory
 * - Handles data normalization (timestamp, midPrice calculation)
 * - Persists data to files
 * - Trims old data beyond the configured window
 *
 * Does NOT handle:
 * - Data fetching (that's done by subscribers/pollers)
 * - Data aggregation (that's done by Aggregator)
 * - Signal calculation (that's done by SignalEngine)
 */

import fs from 'fs';
import os from 'os';

export class DataStore {
  /**
   * @param {Object} config
   * @param {string} config.swapFilePath - Path to swap history file
   * @param {string} config.lidoFilePath - Path to Lido history file
   * @param {number} config.timeWindowDays - Days of data to retain in memory
   */
  constructor(config) {
    if (!config.swapFilePath) {
      throw new Error('[DataStore] config.swapFilePath is required');
    }
    if (!config.lidoFilePath) {
      throw new Error('[DataStore] config.lidoFilePath is required');
    }
    if (!config.timeWindowDays || config.timeWindowDays <= 0) {
      throw new Error('[DataStore] config.timeWindowDays must be positive');
    }

    this.swapFilePath = config.swapFilePath;
    this.lidoFilePath = config.lidoFilePath;
    this.timeWindowDays = config.timeWindowDays;

    this.swaps = [];
    this.lido = [];
  }

  /**
   * Initialize with historical data.
   * @param {Array<Object>} swaps - Historical swaps
   * @param {Array<Object>} lido - Historical Lido records
   */
  initialize(swaps, lido) {
    this.swaps = swaps.map(s => this.normalizeSwap(s));
    this.lido = lido.map(r => this.normalizeLido(r));

    this.trimOld(this.swaps);
    this.trimOld(this.lido);

    console.log(`[DataStore] Initialized with ${this.swaps.length} swaps and ${this.lido.length} Lido records`);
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

    // Calculate midPrice from sqrtPriceX96 if not already present
    if (normalized.midPrice === undefined && swap.sqrtPriceX96) {
      const sqrtPrice = Number(swap.sqrtPriceX96);
      const sqrtRatio = sqrtPrice / Math.pow(2, 96);
      normalized.midPrice = Math.pow(sqrtRatio, 2);
    }

    return normalized;
  }

  /**
   * Normalize a Lido record.
   * @param {Object} record - Raw Lido record
   * @returns {Object} - Normalized Lido record
   */
  normalizeLido(record) {
    return {
      timestamp: Number(record.timestamp),
      totalPooledEther: Number(record.totalPooledEther),
      totalShares: Number(record.totalShares),
      lidoPrice: record.lidoPrice !== undefined
        ? Number(record.lidoPrice)
        : (record.totalPooledEther ? Number(record.totalShares) / Number(record.totalPooledEther) : 0),
    };
  }

  /**
   * Append a new swap to memory and persist to file.
   * @param {Object} swap - New swap
   */
  async appendSwap(swap) {
    const normalized = this.normalizeSwap(swap);
    this.swaps.push(normalized);
    this.trimOld(this.swaps);

    await fs.promises.appendFile(
      this.swapFilePath,
      JSON.stringify(normalized) + os.EOL,
      { encoding: 'utf8' }
    );

    console.log(`[DataStore] Appended swap @${normalized.timestamp}, n=${this.swaps.length}`);
  }

  /**
   * Append a new Lido record to memory and persist to file.
   * @param {Object} record - New Lido record
   */
  async appendLido(record) {
    const normalized = this.normalizeLido(record);
    this.lido.push(normalized);
    this.trimOld(this.lido);

    await fs.promises.appendFile(
      this.lidoFilePath,
      JSON.stringify(normalized) + os.EOL,
      { encoding: 'utf8' }
    );

    console.log(`[DataStore] Appended Lido @${normalized.timestamp}, n=${this.lido.length}`);
  }

  /**
   * Trim records older than the configured window.
   * @param {Array<Object>} data - Array to trim (modified in place)
   */
  trimOld(data) {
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
   * Get all Lido records.
   * @returns {Array<Object>}
   */
  getLido() {
    return this.lido;
  }

  /**
   * Get the latest swap.
   * @returns {Object|null}
   */
  getLatestSwap() {
    return this.swaps.length > 0 ? this.swaps[this.swaps.length - 1] : null;
  }

  /**
   * Get the latest Lido record.
   * @returns {Object|null}
   */
  getLatestLido() {
    return this.lido.length > 0 ? this.lido[this.lido.length - 1] : null;
  }
}
