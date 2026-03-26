/**
 * CleanDataManager - Transforms raw data into clean aggregated data.
 *
 * Responsibilities:
 * - Builds clean data from raw swaps using a strategy
 * - Performs incremental updates when new data arrives
 * - Persists clean data to file
 *
 * Does NOT handle:
 * - Raw data storage (that's DataStore)
 * - Signal calculation (that's PositionStateMachine)
 * - Triggering logic (that's Orchestrator)
 */

import fs from 'fs';
import os from 'os';

export class CleanDataManager {
  /**
   * @param {Object} config
   * @param {Object} config.strategy - Aggregation strategy (e.g., MinuteBinStrategy)
   * @param {Object} config.dataStore - DataStore instance
   * @param {string} config.cleanFilePath - Path to clean data file
   * @param {Object} [config.detrendSymbols] - { token0: symbolOrNull, token1: symbolOrNull }
   */
  constructor(config) {
    if (!config.strategy) {
      throw new Error('[CleanDataManager] config.strategy is required');
    }
    if (!config.dataStore) {
      throw new Error('[CleanDataManager] config.dataStore is required');
    }
    if (!config.cleanFilePath) {
      throw new Error('[CleanDataManager] config.cleanFilePath is required');
    }

    this.strategy = config.strategy;
    this.dataStore = config.dataStore;
    this.cleanFilePath = config.cleanFilePath;
    this.detrendSymbols = config.detrendSymbols ?? { token0: null, token1: null };
    this.requireDetrend = !!(this.detrendSymbols.token0 || this.detrendSymbols.token1);

    this.cleanData = [];
    // Map from unitKey to array index for O(1) lookups
    this.blockIndex = new Map();
    // Track in-flight async write so shutdown/tests can await it
    this._pendingWrite = null;
  }

  /**
   * Build clean data from scratch using all available raw data.
   * @returns {Array<Object>} - Clean data records
   */
  buildClean() {
    const swaps = this.dataStore.getSwaps();
    const rates = this.requireDetrend ? this.dataStore.getRates() : {};

    this.cleanData = this.strategy.buildCleanData(swaps, rates);

    // Build the blockIndex Map for O(1) lookups
    this.blockIndex.clear();
    for (let i = 0; i < this.cleanData.length; i++) {
      const key = this.strategy.getRecordKey(this.cleanData[i]);
      this.blockIndex.set(key, i);
    }

    console.log(
      `[CleanDataManager] Built clean data: ${this.cleanData.length} records from ` +
      `${swaps.length} swaps`
    );

    // Skip persisting initial build — raw data is cached in raw_data/ and clean data
    // is rebuilt each run. Only incremental updates from updateClean() are persisted.
    // Truncate file so incremental appends start fresh.
    fs.writeFileSync(this.cleanFilePath, '', 'utf8');

    return this.cleanData;
  }

  /**
   * Incrementally update clean data from the last unsettled bin.
   * This is more efficient than rebuilding from scratch.
   * @returns {Array<Object>} - Updated clean data records
   */
  updateClean() {
    const swaps = this.dataStore.getSwaps();

    // Preconditions
    if (!this.cleanData.length) {
      throw new Error('[CleanDataManager] updateClean requires non-empty cleanData. Call buildClean first.');
    }
    if (!swaps.length) {
      throw new Error('[CleanDataManager] updateClean requires non-empty swaps');
    }

    const strategy = this.strategy;

    // Determine the range to update
    // Use strategy-agnostic unit key extraction
    const lastCleanRecord = this.cleanData[this.cleanData.length - 1];
    const lastCleanKey = strategy.getRecordKey(lastCleanRecord);
    const lastSwap = swaps[swaps.length - 1];
    const lastSwapKey = strategy.getUnitKey(lastSwap);
    // Start from one unit before lastCleanKey (may still be unsettled).
    const prevLastCleanKey = strategy.getPreviousUnitKey(lastCleanKey);
    const candidates = [prevLastCleanKey, lastSwapKey];

    const startKey = Math.min(...candidates);
    const nowKey = strategy.getCurrentUnitKey();

    // Seed prior records for carry-forward
    // Try to find the exact previous record using O(1) Map lookup, or fall back to linear search
    const prevKey = strategy.getPreviousUnitKey(startKey);
    const prevKeyIdx = this.blockIndex.get(prevKey);
    let prevClean = prevKeyIdx !== undefined ? this.cleanData[prevKeyIdx] : null;
    if (!prevClean) {
      // Fall back to the closest clean record before startKey
      prevClean = this.cleanData.filter(c => strategy.getRecordKey(c) < startKey).pop();
    }
    if (!prevClean) {
      // No clean data available before startKey - use the first clean record
      prevClean = this.cleanData[0];
      if (!prevClean) {
        throw new Error(`[CleanDataManager] updateClean requires at least one clean record for carry-forward`);
      }
      console.log(`[CleanDataManager] No previous clean record before ${startKey}, using first record from ${strategy.getRecordKey(prevClean)}`);
    }
    let lastSwapRec = prevClean;
    // Carry-forward rate values from previous clean record
    let lastRate0 = prevClean?.rate0 ?? null;
    let lastRate1 = prevClean?.rate1 ?? null;

    // Bucket swaps into units
    const swapBuckets = new Map();
    for (const s of swaps) {
      const key = strategy.getUnitKey(s);
      if (key < startKey || key > nowKey) continue;
      const arr = swapBuckets.get(key) || [];
      arr.push(s);
      swapBuckets.set(key, arr);
    }

    // Rate pointer initialization for generic detrending
    const sym0 = this.detrendSymbols.token0;
    const sym1 = this.detrendSymbols.token1;
    const rates = this.requireDetrend ? this.dataStore.getRates() : {};
    const sortedRates0 = (sym0 && rates[sym0]?.length) ? [...rates[sym0]].sort((a, b) => a.blockNumber - b.blockNumber) : [];
    const sortedRates1 = (sym1 && rates[sym1]?.length) ? [...rates[sym1]].sort((a, b) => a.blockNumber - b.blockNumber) : [];
    let rateIdx0 = 0;
    let rateIdx1 = 0;

    // Binary search to skip past the starting point for rates
    // Use blockNumber for comparison (rate records are block-keyed)
    if (startKey) {
      if (sortedRates0.length) {
        let lo = 0, hi = sortedRates0.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (sortedRates0[mid].blockNumber <= startKey) lo = mid + 1;
          else hi = mid;
        }
        rateIdx0 = lo;
        if (lo > 0) lastRate0 = sortedRates0[lo - 1].rate;
      }
      if (sortedRates1.length) {
        let lo = 0, hi = sortedRates1.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (sortedRates1[mid].blockNumber <= startKey) lo = mid + 1;
          else hi = mid;
        }
        rateIdx1 = lo;
        if (lo > 0) lastRate1 = sortedRates1[lo - 1].rate;
      }
    }

    // Generate all units in range
    const allKeys = strategy.generateUnitRange(startKey, nowKey);

    const linesToAppend = [];
    for (const unitKey of allKeys) {
      // Aggregate swaps
      const swapsInUnit = swapBuckets.get(unitKey) || [];
      const swapRec = strategy.aggregate(unitKey, swapsInUnit, lastSwapRec);
      if (swapsInUnit.length) {
        lastSwapRec = swapRec;
      }

      // Walk rate pointers by block number (rate records are block-keyed)
      if (this.requireDetrend) {
        while (rateIdx0 < sortedRates0.length && sortedRates0[rateIdx0].blockNumber <= unitKey) {
          lastRate0 = sortedRates0[rateIdx0].rate;
          rateIdx0++;
        }
        while (rateIdx1 < sortedRates1.length && sortedRates1[rateIdx1].blockNumber <= unitKey) {
          lastRate1 = sortedRates1[rateIdx1].rate;
          rateIdx1++;
        }
      }

      const rec = { ...swapRec, rate0: lastRate0, rate1: lastRate1 };

      // Update in-memory clean data using O(1) Map lookup
      const existingIdx = this.blockIndex.get(unitKey);
      if (existingIdx !== undefined) {
        this.cleanData[existingIdx] = rec;
      } else {
        const newIdx = this.cleanData.length;
        this.cleanData.push(rec);
        this.blockIndex.set(unitKey, newIdx);
      }

      linesToAppend.push(JSON.stringify(rec) + os.EOL);
    }

    // Trim old data
    this.trimOld();

    // Append updated records to file (async, non-blocking — in-memory data is already current)
    if (linesToAppend.length) {
      this._pendingWrite = fs.promises.appendFile(this.cleanFilePath, linesToAppend.join(''), 'utf8')
        .catch(err => console.error('[CleanDataManager] Async file append failed:', err))
        .finally(() => { this._pendingWrite = null; });
    }

    console.log(`[CleanDataManager] Updated clean data, last unit @${nowKey}, n=${this.cleanData.length}`);

    return this.cleanData;
  }

  /**
   * Trim clean data older than configured window.
   * Uses block-based trimming if windowBlocks is set, otherwise time-based.
   * No fallback: if windowBlocks is set but no block info yet, skip trimming.
   */
  trimOld() {
    const windowBlocks = this.dataStore.windowBlocks;
    const windowDays = this.dataStore.timeWindowDays;

    let trimCount = 0;

    if (windowBlocks) {
      // Block-based trimming only — no fallback to time-based
      const latestBlock = this.strategy.getCurrentUnitKey?.();
      if (!latestBlock) {
        // No block info yet, skip trimming (don't fall back to time-based)
        return;
      }
      const cutoffBlock = latestBlock - windowBlocks;
      const firstInRange = this.cleanData.findIndex(r => r.blockNumber >= cutoffBlock);
      if (firstInRange > 0) {
        trimCount = firstInRange;
        this.cleanData.splice(0, firstInRange);
      }
    } else if (windowDays) {
      // Time-based trimming (only if windowBlocks not configured)
      const windowSecs = windowDays * 24 * 3600;
      const cutoff = Math.floor(Date.now() / 1000) - windowSecs;
      const firstInRange = this.cleanData.findIndex(r => r.timestamp >= cutoff);
      if (firstInRange > 0) {
        trimCount = firstInRange;
        this.cleanData.splice(0, firstInRange);
      }
    }

    // Rebuild blockIndex after trimming (splice invalidates indices)
    if (trimCount > 0) {
      this.blockIndex.clear();
      for (let i = 0; i < this.cleanData.length; i++) {
        const key = this.strategy.getRecordKey(this.cleanData[i]);
        this.blockIndex.set(key, i);
      }
    }
  }

  /**
   * Persist clean data to file.
   * @param {boolean} append - If true, append; if false, overwrite
   */
  persistCleanData(append = true) {
    if (!append) {
      fs.writeFileSync(this.cleanFilePath, '', 'utf8');
    }
    for (const entry of this.cleanData) {
      fs.appendFileSync(this.cleanFilePath, JSON.stringify(entry) + os.EOL, 'utf8');
    }
    console.log(`[CleanDataManager] Persisted clean data to ${this.cleanFilePath}`);
  }

  /**
   * Get clean data.
   * @returns {Array<Object>}
   */
  getCleanData() {
    return this.cleanData;
  }

  /**
   * Get the latest clean record.
   * @returns {Object|null}
   */
  getLatestClean() {
    return this.cleanData.length > 0 ? this.cleanData[this.cleanData.length - 1] : null;
  }
}
