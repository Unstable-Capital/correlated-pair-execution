/**
 * CleanDataManager - Transforms raw data into clean aggregated data.
 *
 * Responsibilities:
 * - Builds clean data from raw swaps and Lido using a strategy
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
   * @param {boolean} config.requireLido - Whether Lido data is required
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
    this.requireLido = config.requireLido ?? false;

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
    const lido = this.requireLido ? this.dataStore.getLido() : [];

    this.cleanData = this.strategy.buildCleanData(swaps, lido);

    // Build the blockIndex Map for O(1) lookups
    this.blockIndex.clear();
    for (let i = 0; i < this.cleanData.length; i++) {
      const key = this.strategy.getRecordKey(this.cleanData[i]);
      this.blockIndex.set(key, i);
    }

    console.log(
      `[CleanDataManager] Built clean data: ${this.cleanData.length} records from ` +
      `${swaps.length} swaps & ${this.requireLido ? lido.length : 0} Lido records`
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
    const lido = this.requireLido ? this.dataStore.getLido() : [];

    // Preconditions
    if (!this.cleanData.length) {
      throw new Error('[CleanDataManager] updateClean requires non-empty cleanData. Call buildClean first.');
    }
    if (!swaps.length) {
      throw new Error('[CleanDataManager] updateClean requires non-empty swaps');
    }
    if (this.requireLido && !lido.length) {
      throw new Error('[CleanDataManager] updateClean requires non-empty lido when requireLido is true');
    }

    const strategy = this.strategy;

    // Determine the range to update
    // Use strategy-agnostic unit key extraction
    const lastCleanRecord = this.cleanData[this.cleanData.length - 1];
    const lastCleanKey = strategy.getRecordKey(lastCleanRecord);
    const lastSwap = swaps[swaps.length - 1];
    const lastSwapKey = strategy.getUnitKey(lastSwap);
    // Start from one unit before lastCleanKey (may still be unsettled).
    // NOTE: Lido keys are NOT included in range candidates because Lido records
    // may use a different chain's block numbers (e.g. Ethereum mainnet vs Base),
    // which would create a massive range and OOM. Lido is matched by timestamp
    // via pointer (see below), not by block-number bucketing.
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
    let lastLidoRec = prevClean;

    // Bucket swaps and lido into units
    const swapBuckets = new Map();
    for (const s of swaps) {
      const key = strategy.getUnitKey(s);
      if (key < startKey || key > nowKey) continue;
      const arr = swapBuckets.get(key) || [];
      arr.push(s);
      swapBuckets.set(key, arr);
    }

    // Lido records are matched by timestamp via pointer (not by block number bucketing),
    // because Lido block numbers are from Ethereum mainnet, not the swap chain.
    // DataStore guarantees Lido is sorted by timestamp, so no sort needed here.
    const sortedLido = (this.requireLido && lido.length) ? lido : [];
    let lidoIdx = 0;

    // Binary search for first Lido record past prevTimestamp (O(log n) vs O(n) linear scan).
    // Sorted order guaranteed by DataStore.
    const prevTimestamp = lastSwapRec?.timestamp;
    if (prevTimestamp && sortedLido.length) {
      let lo = 0, hi = sortedLido.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (sortedLido[mid].timestamp <= prevTimestamp) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      lidoIdx = lo;
    }

    // Generate all units in range
    const allKeys = strategy.generateUnitRange(startKey, nowKey);

    const linesToAppend = [];
    let currentUnitTimestamp = prevTimestamp || null;
    for (const unitKey of allKeys) {
      // Aggregate swaps
      const swapsInUnit = swapBuckets.get(unitKey) || [];
      const swapRec = strategy.aggregate(unitKey, swapsInUnit, lastSwapRec);
      if (swapsInUnit.length) {
        lastSwapRec = swapRec;
        currentUnitTimestamp = swapsInUnit[swapsInUnit.length - 1].timestamp;
      }

      // Match Lido records by timestamp (advance pointer)
      let lidoRec = {};
      if (this.requireLido) {
        const lidosInUnit = [];
        if (currentUnitTimestamp !== null) {
          while (lidoIdx < sortedLido.length && sortedLido[lidoIdx].timestamp <= currentUnitTimestamp) {
            lidosInUnit.push(sortedLido[lidoIdx]);
            lidoIdx++;
          }
        }
        lidoRec = strategy.aggregateLido(unitKey, lidosInUnit, lastLidoRec);
        if (lidosInUnit.length) lastLidoRec = lidoRec;
      }

      const rec = { ...swapRec, ...lidoRec };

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
