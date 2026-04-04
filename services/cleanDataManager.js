/**
 * CleanDataManager - Transforms raw data into clean aggregated data.
 *
 * Responsibilities:
 * - Builds clean data from raw swaps using a strategy
 * - Performs incremental updates when new data arrives
 * - Persists clean data to file
 *
 * Uses CleanDataArray (struct-of-arrays TypedArrays) for memory efficiency.
 * blockIndex Map removed — binary search on sorted blockNumbers is O(log n).
 */

import fs from 'fs';
import os from 'os';
import { CleanDataArray } from './CleanDataArray.js';

export class CleanDataManager {
  /**
   * @param {Object} config
   * @param {Object} config.strategy - Aggregation strategy (e.g., BlockLastPriceStrategy)
   * @param {Object} config.dataStore - DataStore instance
   * @param {string} config.cleanFilePath - Path to clean data file
   * @param {Object} [config.detrendSymbols] - { token0: symbolOrNull, token1: symbolOrNull }
   */
  constructor(config) {
    if (!config.strategy) throw new Error('[CleanDataManager] config.strategy is required');
    if (!config.dataStore) throw new Error('[CleanDataManager] config.dataStore is required');
    if (!config.cleanFilePath) throw new Error('[CleanDataManager] config.cleanFilePath is required');

    this.strategy = config.strategy;
    this.dataStore = config.dataStore;
    this.cleanFilePath = config.cleanFilePath;
    this.detrendSymbols = config.detrendSymbols ?? { token0: null, token1: null };
    this.requireDetrend = !!(this.detrendSymbols.token0 || this.detrendSymbols.token1);

    /** @type {CleanDataArray} */
    this.cleanData = new CleanDataArray(64);
    this._pendingWrite = null;
  }

  /**
   * Build clean data from scratch using all available raw data.
   * @returns {CleanDataArray}
   */
  buildClean() {
    const swaps = this.dataStore.getSwaps();
    const rates = this.requireDetrend ? this.dataStore.getRates() : {};

    const built = this.strategy.buildCleanData(swaps, rates);
    // Support both CleanDataArray (BlockLastPriceStrategy) and plain Array (MinuteBinStrategy/legacy)
    this.cleanData = built instanceof CleanDataArray ? built : CleanDataArray.from(built);

    console.log(
      `[CleanDataManager] Built clean data: ${this.cleanData.length} records from ` +
      `${swaps.length} swaps`
    );

    // Truncate file so incremental appends start fresh.
    fs.writeFileSync(this.cleanFilePath, '', 'utf8');

    return this.cleanData;
  }

  /**
   * Incrementally update clean data from the last unsettled bin.
   * @returns {CleanDataArray}
   */
  updateClean() {
    const swaps = this.dataStore.getSwaps();
    const cleanData = this.cleanData;

    if (!cleanData.length) {
      throw new Error('[CleanDataManager] updateClean requires non-empty cleanData. Call buildClean first.');
    }
    if (!swaps.length) {
      throw new Error('[CleanDataManager] updateClean requires non-empty swaps');
    }

    const strategy = this.strategy;

    // Determine the range to update
    const lastCleanKey = cleanData.blockNumbers[cleanData.length - 1];
    const lastSwap = swaps[swaps.length - 1];
    const lastSwapKey = strategy.getUnitKey(lastSwap);
    const prevLastCleanKey = strategy.getPreviousUnitKey(lastCleanKey);
    const startKey = Math.min(prevLastCleanKey, lastSwapKey);
    const nowKey = strategy.getCurrentUnitKey();

    // Seed prior records for carry-forward via binary search
    const prevKey = strategy.getPreviousUnitKey(startKey);
    let prevIdx = cleanData.binarySearchBlock(prevKey);
    // binarySearchBlock finds first >= prevKey; check for exact match
    if (prevIdx < cleanData.length && cleanData.blockNumbers[prevIdx] === prevKey) {
      // exact match
    } else if (prevIdx > 0) {
      prevIdx = prevIdx - 1; // closest record before startKey
    } else {
      prevIdx = 0; // fallback to first record
    }

    let lastMidPrice = cleanData.midPrices[prevIdx];
    let lastTimestamp = cleanData.timestamps[prevIdx];
    let lastRate0 = cleanData.rate0[prevIdx];
    let lastRate1 = cleanData.rate1[prevIdx];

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
      const swapRec = strategy.aggregateBlock(unitKey, swapsInUnit);

      // Apply carry-forward if no swaps
      let midPrice = swapRec.lastMidPrice;
      let ts = swapRec.timestamp;
      if (midPrice === null) {
        midPrice = lastMidPrice;
        ts = lastTimestamp;
      } else {
        lastMidPrice = midPrice;
        lastTimestamp = ts;
      }

      // Walk rate pointers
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

      // Update in-memory clean data via binary search
      const existingIdx = cleanData.binarySearchBlock(unitKey);
      if (existingIdx < cleanData.length && cleanData.blockNumbers[existingIdx] === unitKey) {
        cleanData.set(existingIdx, unitKey, ts ?? 0, midPrice ?? 0, lastRate0, lastRate1);
      } else {
        cleanData.push(unitKey, ts ?? 0, midPrice ?? 0, lastRate0, lastRate1);
      }

      linesToAppend.push(JSON.stringify({
        blockNumber: unitKey, timestamp: ts, lastMidPrice: midPrice,
        rate0: lastRate0, rate1: lastRate1,
      }) + os.EOL);
    }

    // Trim old data
    this.trimOld();

    // Append updated records to file (async, non-blocking)
    if (linesToAppend.length) {
      this._pendingWrite = fs.promises.appendFile(this.cleanFilePath, linesToAppend.join(''), 'utf8')
        .catch(err => console.error('[CleanDataManager] Async file append failed:', err))
        .finally(() => { this._pendingWrite = null; });
    }

    console.log(`[CleanDataManager] Updated clean data, last unit @${nowKey}, n=${cleanData.length}`);

    return this.cleanData;
  }

  /**
   * Trim clean data older than configured window.
   */
  trimOld() {
    const windowBlocks = this.dataStore.windowBlocks;
    const windowDays = this.dataStore.timeWindowDays;

    if (windowBlocks) {
      const latestBlock = this.strategy.getCurrentUnitKey?.();
      if (!latestBlock) return;
      const cutoffBlock = latestBlock - windowBlocks;
      this.cleanData.trimBefore(cutoffBlock);
    } else if (windowDays) {
      const cutoff = Math.floor(Date.now() / 1000) - windowDays * 86400;
      this.cleanData.trimBeforeTimestamp(cutoff);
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
   * @returns {CleanDataArray}
   */
  getCleanData() {
    return this.cleanData;
  }

  /**
   * Get the latest clean record as a plain object.
   * @returns {Object|null}
   */
  getLatestClean() {
    return this.cleanData.length > 0 ? this.cleanData.get(this.cleanData.length - 1) : null;
  }
}
