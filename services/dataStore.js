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
 * - Signal calculation (that's done by PositionStateMachine)
 */

import fs from 'fs';
import os from 'os';

export class DataStore {
  /**
   * @param {Object} config
   * @param {string} config.swapFilePath - Path to swap history file
   * @param {string} config.lidoFilePath - Path to Lido history file
   * @param {number} [config.timeWindowDays] - Days of data to retain (time-based mode)
   * @param {number} [config.windowBlocks] - Number of blocks to retain (block-based mode)
   */
  constructor(config) {
    if (!config.swapFilePath) {
      throw new Error('[DataStore] config.swapFilePath is required');
    }
    if (!config.lidoFilePath) {
      throw new Error('[DataStore] config.lidoFilePath is required');
    }
    if (!config.timeWindowDays && !config.windowBlocks) {
      throw new Error('[DataStore] Either config.timeWindowDays or config.windowBlocks is required');
    }

    this.swapFilePath = config.swapFilePath;
    this.lidoFilePath = config.lidoFilePath;
    this.timeWindowDays = config.timeWindowDays;
    this.windowBlocks = config.windowBlocks;

    this.swaps = [];
    this.lido = [];
    this.latestBlockNumber = null;      // For swap block-based trimming
    this.latestLidoBlockNumber = null;  // For Lido block-based trimming
  }

  /**
   * Initialize with historical data.
   * @param {Array<Object>} swaps - Historical swaps
   * @param {Array<Object>} lido - Historical Lido records
   */
  initialize(swaps, lido) {
    this.swaps = swaps.map(s => this.normalizeSwap(s));
    this.lido = lido.map(r => this.normalizeLido(r));

    // Ensure Lido records are sorted by timestamp (required for pointer-based matching)
    this.lido.sort((a, b) => a.timestamp - b.timestamp);

    // Track latest block for block-based trimming
    if (this.windowBlocks) {
      if (this.swaps.length > 0) {
        this.latestBlockNumber = Math.max(...this.swaps.map(s => s.blockNumber).filter(Boolean));
      }
      if (this.lido.length > 0) {
        this.latestLidoBlockNumber = Math.max(...this.lido.map(r => r.blockNumber).filter(Boolean));
      }
    }

    this.trimSwaps();
    this.trimLido();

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

      // Validate calculated midPrice
      if (!Number.isFinite(normalized.midPrice)) {
        throw new Error(`[DataStore] Invalid midPrice calculated from sqrtPriceX96=${swap.sqrtPriceX96}`);
      }
    }

    return normalized;
  }

  /**
   * Normalize a Lido record.
   * @param {Object} record - Raw Lido record
   * @returns {Object} - Normalized Lido record with timestamp, blockNumber, and lidoPrice
   */
  normalizeLido(record) {
    // GraphQL returns blockTime, but we also support timestamp for compatibility
    const timestamp = Number(record.blockTime || record.timestamp);

    // GraphQL returns block, normalize to blockNumber
    const blockNumber = record.block !== undefined
      ? Number(record.block)
      : (record.blockNumber !== undefined ? Number(record.blockNumber) : undefined);

    const totalPooledEther = Number(record.totalPooledEther);
    const totalShares = Number(record.totalShares);

    // Calculate or use provided lidoPrice
    let lidoPrice;
    if (record.lidoPrice !== undefined) {
      lidoPrice = Number(record.lidoPrice);
    } else {
      // Validate denominator before division
      if (!totalPooledEther || totalPooledEther === 0) {
        throw new Error(`[DataStore] Cannot normalize Lido record: totalPooledEther is ${totalPooledEther}`);
      }
      lidoPrice = totalShares / totalPooledEther;
    }

    // Validate numeric results
    if (!Number.isFinite(lidoPrice)) {
      throw new Error(`[DataStore] Invalid lidoPrice calculated: ${lidoPrice}`);
    }

    return {
      timestamp,
      blockNumber,
      totalPooledEther,
      totalShares,
      lidoPrice,
    };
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
      this.latestBlockNumber = Math.max(this.latestBlockNumber || 0, normalized.blockNumber);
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
   * Append a new Lido record to memory and persist to file.
   * @param {Object} record - New Lido record
   */
  async appendLido(record) {
    const normalized = this.normalizeLido(record);
    this.lido.push(normalized);

    // Update latest block for block-based trimming
    if (this.windowBlocks && normalized.blockNumber) {
      this.latestLidoBlockNumber = Math.max(this.latestLidoBlockNumber || 0, normalized.blockNumber);
    }

    this.trimLido();

    await fs.promises.appendFile(
      this.lidoFilePath,
      JSON.stringify(normalized) + os.EOL,
      { encoding: 'utf8' }
    );

    console.log(`[DataStore] Appended Lido @${normalized.timestamp}, n=${this.lido.length}`);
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
   * Trim Lido records based on configured window (block-based or time-based).
   * No fallback: if windowBlocks is set but no block info yet, skip trimming.
   */
  trimLido() {
    if (this.windowBlocks) {
      // Block-based trimming only — no fallback to time-based
      if (!this.latestLidoBlockNumber) {
        return; // No block info yet, skip trimming
      }
      const cutoffBlock = this.latestLidoBlockNumber - this.windowBlocks;
      const firstInRange = this.lido.findIndex(r => r.blockNumber >= cutoffBlock);
      if (firstInRange > 0) {
        this.lido.splice(0, firstInRange);
      }
      return;
    }

    // Time-based trimming (only if windowBlocks not configured)
    if (this.timeWindowDays) {
      this.trimByTime(this.lido);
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
