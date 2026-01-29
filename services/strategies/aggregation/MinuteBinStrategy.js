/**
 * Minute-bin based aggregation strategy.
 *
 * Groups swaps into fixed-duration time bins (e.g., 2-minute bins).
 * This is the original aggregation strategy used by the executor.
 *
 * Key characteristics:
 * - Uses timestamp-based binning: Math.floor(timestamp / binSize) * binSize
 * - Takes lastMidPrice from the last swap in arrival order
 * - Carries forward price when no swaps in a bin
 * - Aggregates volumes (amount0, amount1, amountUSD)
 * - Emits 'dataReady' events on swap arrival and bin ticks
 */

import EventEmitter from 'events';
import { AggregationStrategy } from './AggregationStrategy.js';

export class MinuteBinStrategy extends AggregationStrategy {
  /**
   * @param {Object} config
   * @param {number} config.binSize - Bin size in seconds (e.g., 120 for 2 minutes)
   * @param {boolean} [config.requireLido] - Whether Lido data is required
   * @param {number} [config.binOffsetSec] - Bin offset in seconds for staggered execution
   */
  constructor(config) {
    super(config);
    if (!config.binSize || config.binSize <= 0) {
      throw new Error('MinuteBinStrategy requires a positive binSize in seconds');
    }
    this.binSize = config.binSize;
    this.binOffsetSec = Number(config.binOffsetSec ?? 0) % this.binSize;

    // Recommended debounce for serial queue: use the bin size
    // Running signal more frequently than once per bin is wasteful
    this.recommendedDebounceSecs = this.binSize;

    console.log(
      `[MinuteBinStrategy] binSize=${this.binSize}s, debounce=${this.recommendedDebounceSecs}s`
    );

    // EventEmitter for 'dataReady' events
    this._emitter = new EventEmitter();

    // Bind event methods
    this.on = this._emitter.on.bind(this._emitter);
    this.off = this._emitter.off.bind(this._emitter);
    this.emit = this._emitter.emit.bind(this._emitter);
  }

  /**
   * Start the bin tick interval.
   * Should be called after construction to begin emitting periodic 'dataReady' events.
   */
  startBinTick() {
    const binSizeMs = this.binSize * 1000;
    const offsetMs = this.binOffsetSec * 1000;
    const now = Date.now();
    const alignedNow = (now + offsetMs) % binSizeMs;
    const delay = binSizeMs - alignedNow;

    console.log(`[MinuteBinStrategy] Scheduling binTick in ${delay}ms (offset=${this.binOffsetSec}s)`);

    this._binTickTimeout = setTimeout(() => {
      this.handleBinTick();
      this._binTickInterval = setInterval(() => this.handleBinTick(), binSizeMs);
    }, delay);
  }

  /**
   * Stop the bin tick interval.
   */
  stopBinTick() {
    if (this._binTickTimeout) clearTimeout(this._binTickTimeout);
    if (this._binTickInterval) clearInterval(this._binTickInterval);
  }

  /**
   * Handle bin tick - emit dataReady event.
   */
  handleBinTick() {
    const timestamp = Math.floor(Date.now() / 1000);
    this.emit('dataReady', { trigger: 'binTick', timestamp });
  }

  /**
   * Handle new swap arrival - emit dataReady event.
   * @param {Object} swap - The new swap
   */
  onSwap(swap) {
    this.emit('dataReady', { trigger: 'swap', timestamp: swap.timestamp });
  }

  /**
   * Get the bin timestamp for a swap.
   * @param {Object} swap - Swap with timestamp field
   * @returns {number} - Aligned bin timestamp
   */
  getUnitKey(swap) {
    return Math.floor(swap.timestamp / this.binSize) * this.binSize;
  }

  /**
   * Get the timestamp from an aggregated record.
   * @param {Object} record - Aggregated clean data record
   * @returns {number} - Bin timestamp
   */
  getRecordKey(record) {
    if (record.timestamp === undefined) {
      throw new Error('[MinuteBinStrategy] Record missing timestamp');
    }
    return record.timestamp;
  }

  /**
   * Aggregate swaps within a bin.
   * @param {number} binTs - Bin timestamp
   * @param {Array<Object>} swaps - Swaps in this bin
   * @param {Object|null} prevRecord - Previous record for carry-forward
   * @returns {Object} - Aggregated record
   */
  aggregate(binTs, swaps, prevRecord) {
    if (!swaps || swaps.length === 0) {
      // Carry forward from previous record
      return {
        timestamp: binTs,
        amount0: 0,
        amount1: 0,
        amountUSD: 0,
        lastMidPrice: prevRecord?.lastMidPrice || 0,
        price: prevRecord?.price || 0,
      };
    }

    // Aggregate volumes - validate numeric values
    const sum0 = swaps.reduce((acc, s) => {
      const val = Number(s.amount0);
      if (!Number.isFinite(val)) {
        console.warn(`[MinuteBinStrategy] Invalid amount0: ${s.amount0}`);
        return acc;
      }
      return acc + Math.abs(val);
    }, 0);
    const sum1 = swaps.reduce((acc, s) => {
      const val = Number(s.amount1);
      if (!Number.isFinite(val)) {
        console.warn(`[MinuteBinStrategy] Invalid amount1: ${s.amount1}`);
        return acc;
      }
      return acc + Math.abs(val);
    }, 0);
    const sumUSD = swaps.reduce((acc, s) => {
      const val = Number(s.amountUSD);
      if (!Number.isFinite(val)) {
        return acc; // amountUSD often missing from live events, don't warn
      }
      return acc + Math.abs(val);
    }, 0);

    // Calculate volume-weighted price (check denominator)
    const price = sum0 > 0 ? sum1 / sum0 : 0;

    // Use last swap's midPrice (arrival order - matches current behavior)
    const lastSwap = swaps[swaps.length - 1];
    const lastMidPrice = lastSwap.midPrice;
    if (lastMidPrice === undefined || lastMidPrice === null || !Number.isFinite(lastMidPrice)) {
      throw new Error(`[MinuteBinStrategy] Invalid midPrice in last swap: ${JSON.stringify(lastSwap)}`);
    }

    return {
      timestamp: binTs,
      amount0: sum0,
      amount1: sum1,
      amountUSD: sumUSD,
      price,
      lastMidPrice,
    };
  }

  /**
   * Aggregate Lido records within a bin.
   * Uses average of pooled ether and shares, then derives price.
   * @param {number} binTs - Bin timestamp
   * @param {Array<Object>} records - Lido records in this bin
   * @param {Object|null} prevRecord - Previous record for carry-forward
   * @returns {Object} - Aggregated Lido record
   */
  aggregateLido(binTs, records, prevRecord) {
    if (!records || records.length === 0) {
      // Carry forward from previous record
      return {
        timestamp: binTs,
        totalPooledEther: prevRecord?.totalPooledEther || 0,
        totalShares: prevRecord?.totalShares || 0,
        lidoPrice: prevRecord?.lidoPrice || 0,
      };
    }

    // Average the values
    const sumPooled = records.reduce((acc, r) => acc + (Number(r.totalPooledEther) || 0), 0);
    const sumShares = records.reduce((acc, r) => acc + (Number(r.totalShares) || 0), 0);
    const count = records.length;

    const avgPooled = count ? sumPooled / count : 0;
    const avgShares = count ? sumShares / count : 0;
    const lidoPrice = avgPooled ? avgShares / avgPooled : 0;

    return {
      timestamp: binTs,
      totalPooledEther: avgPooled,
      totalShares: avgShares,
      lidoPrice,
    };
  }

  /**
   * Generate all bin timestamps between start and end.
   * @param {number} startBin - First bin timestamp
   * @param {number} endBin - Last bin timestamp
   * @returns {Array<number>} - All bin timestamps
   */
  generateUnitRange(startBin, endBin) {
    const bins = [];
    for (let t = startBin; t <= endBin; t += this.binSize) {
      bins.push(t);
    }
    return bins;
  }

  /**
   * Get the previous unit key (for incremental updates).
   * For time-bin strategies, this is the previous bin timestamp.
   * @param {number} key - Current unit key (bin timestamp)
   * @returns {number} - Previous unit key
   */
  getPreviousUnitKey(key) {
    return key - this.binSize;
  }

  /**
   * Check if a bin is finalized.
   * A bin is considered finalized if it's older than (currentBin - binSize).
   * This allows the current bin and previous bin to still receive updates.
   * @param {number} binTs - Bin timestamp to check
   * @param {number} currentBin - Current bin timestamp
   * @returns {boolean} - True if bin is finalized
   */
  isFinalized(binTs, currentBin) {
    return binTs < currentBin - this.binSize;
  }

  /**
   * Get the current bin timestamp.
   * @returns {number} - Current bin timestamp
   */
  getCurrentUnitKey() {
    return Math.floor(Date.now() / 1000 / this.binSize) * this.binSize;
  }

  /**
   * Build clean data from historical swaps and Lido records.
   * Groups data into time bins with carry-forward for empty bins.
   * @param {Array<Object>} swaps - Raw swap history
   * @param {Array<Object>} lido - Lido price history (can be empty if not required)
   * @returns {Array<Object>} - Aggregated clean data records
   */
  buildCleanData(swaps, lido) {
    // Group swaps by bin
    const swapBuckets = {};
    swaps.forEach(s => {
      const key = this.getUnitKey(s);
      (swapBuckets[key] = swapBuckets[key] || []).push(s);
    });

    // Group Lido records by bin (if required)
    const lidoBuckets = {};
    if (this.requireLido && lido) {
      lido.forEach(r => {
        const key = this.getUnitKey({ timestamp: r.timestamp });
        (lidoBuckets[key] = lidoBuckets[key] || []).push(r);
      });
    }

    // Determine range
    const swapKeys = Object.keys(swapBuckets).map(Number);
    const lidoKeys = this.requireLido ? Object.keys(lidoBuckets).map(Number) : [];
    if (!swapKeys.length && !lidoKeys.length) return [];

    const startKey = Math.min(...swapKeys, ...lidoKeys);
    const endKey = this.getCurrentUnitKey();
    const allKeys = this.generateUnitRange(startKey, endKey);

    // Build clean records
    const clean = [];
    let lastSwapRec = null;
    let lastLidoRec = null;

    allKeys.forEach(key => {
      // Aggregate swaps for this bin
      const swapRec = this.aggregate(key, swapBuckets[key] || [], lastSwapRec);

      // Aggregate Lido for this bin (if required)
      let lidoRec = {};
      if (this.requireLido) {
        lidoRec = this.aggregateLido(key, lidoBuckets[key] || [], lastLidoRec);
        lastLidoRec = lidoRec;
      }

      const rec = { ...swapRec, ...lidoRec };
      clean.push(rec);
      lastSwapRec = rec;
    });

    return clean;
  }
}
