/**
 * Block-based aggregation strategy using last price per block.
 *
 * Groups swaps by block number and uses the last swap's midPrice as the block's price.
 * Implements soft finalization (100ms after first swap) and hard finalization (on next block header).
 *
 * Key characteristics:
 * - Uses blockNumber as the aggregation unit
 * - Takes lastMidPrice from the swap with highest logIndex in each block
 * - Soft finalization: 100ms after first swap of block (for trading)
 * - Hard finalization: when next block header arrives (for data reconciliation)
 * - Carries forward price for blocks without swaps
 * - Emits 'dataReady' events on finalization
 */

import EventEmitter from 'events';
import { AggregationStrategy } from './AggregationStrategy.js';
import { avgBlockTimeMs } from '../../../config/chains.js';

// Maximum debounce window in milliseconds
const MAX_DEBOUNCE_MS = 100;

export class BlockLastPriceStrategy extends AggregationStrategy {
  /**
   * @param {Object} config
   * @param {number} config.windowBlocks - Number of blocks to look back
   * @param {number} config.chainId - Chain ID for block time configuration
   * @param {boolean} [config.requireLido] - Whether Lido data is required
   * @param {import('../../NdjsonLogger.js').NdjsonLogger} [config.structuredLogger] - Structured logger (injected, since setTimeout loses ALS)
   */
  constructor(config) {
    super(config);
    if (!config.windowBlocks || config.windowBlocks <= 0) {
      throw new Error('BlockLastPriceStrategy requires a positive windowBlocks');
    }
    if (!config.chainId || !avgBlockTimeMs[config.chainId]) {
      throw new Error(`BlockLastPriceStrategy requires a valid chainId with configured block time (got ${config.chainId})`);
    }
    this.windowBlocks = config.windowBlocks;
    this.chainId = config.chainId;
    this._structuredLogger = config.structuredLogger ?? null;

    // Calculate chain-aware timing
    const blockTimeMs = avgBlockTimeMs[this.chainId];

    // Soft finalization: 50% of block time, capped at MAX_DEBOUNCE_MS
    this.softFinalizationDelayMs = Math.min(
      MAX_DEBOUNCE_MS,
      Math.floor(blockTimeMs * 0.5)
    );

    // Recommended debounce for serial queue: same as soft finalization delay
    // Converted to seconds for serialQueue compatibility
    this.recommendedDebounceSecs = this.softFinalizationDelayMs / 1000;

    console.log(
      `[BlockLastPrice] Chain ${this.chainId}: blockTime=${blockTimeMs}ms, ` +
      `softDelay=${this.softFinalizationDelayMs}ms, debounce=${this.recommendedDebounceSecs}s`
    );

    // Block data buffers
    this.blockBuffer = new Map();      // blockNum → { swaps: [], timer: null }
    this.softFinalized = new Map();    // blockNum → { timestamp, lastMidPrice, ... }
    this.hardFinalized = new Map();    // blockNum → { timestamp, lastMidPrice, ... }

    // Track latest block for finalization
    this.latestBlockNumber = null;

    // EventEmitter for 'dataReady' events
    this._emitter = new EventEmitter();

    // Bind event methods
    this.on = this._emitter.on.bind(this._emitter);
    this.off = this._emitter.off.bind(this._emitter);
    this.emit = this._emitter.emit.bind(this._emitter);
  }

  /**
   * Best-effort structured log (never throws).
   * Uses injected logger since setTimeout/emitter callbacks lose ALS context.
   * @param {string} event - Event name
   * @param {Object} data - Event data
   */
  _logEvent(event, data) {
    if (!this._structuredLogger) return;
    try { this._structuredLogger.log({ t: Date.now(), event, ...data }); } catch (_) {}
  }

  /**
   * Get the block number for a swap.
   * @param {Object} swap - Swap with blockNumber field
   * @returns {number} - Block number
   */
  getUnitKey(swap) {
    return swap.blockNumber;
  }

  /**
   * Get the block number from an aggregated record.
   * @param {Object} record - Aggregated clean data record
   * @returns {number} - Block number
   */
  getRecordKey(record) {
    if (record.blockNumber === undefined) {
      throw new Error('[BlockLastPriceStrategy] Record missing blockNumber');
    }
    return record.blockNumber;
  }

  /**
   * Handle new swap arrival.
   * Buffers the swap and starts soft finalization timer if first in block.
   * @param {Object} swap - The new swap with blockNumber and logIndex
   */
  onSwap(swap) {
    const blockNum = swap.blockNumber;

    if (!this.blockBuffer.has(blockNum)) {
      // First swap of this block - create buffer and start soft finalization timer
      this.blockBuffer.set(blockNum, { swaps: [], timer: null });

      const timer = setTimeout(() => {
        this.softFinalize(blockNum);
      }, this.softFinalizationDelayMs);

      this.blockBuffer.get(blockNum).timer = timer;
      console.log(`[BlockLastPrice] First swap of block ${blockNum}, starting ${this.softFinalizationDelayMs}ms timer`);
    }

    // Buffer the swap (maintain logIndex order)
    const buffer = this.blockBuffer.get(blockNum);
    buffer.swaps.push(swap);
    // Sort by logIndex to ensure last swap has highest logIndex
    buffer.swaps.sort((a, b) => a.logIndex - b.logIndex);
  }

  /**
   * Handle new block header arrival.
   * Hard-finalizes the previous block.
   * @param {number} blockNum - New block number
   */
  onNewBlock(blockNum) {
    this.latestBlockNumber = blockNum;

    // Hard-finalize previous block
    const prevBlock = blockNum - 1;
    if (this.blockBuffer.has(prevBlock)) {
      this.hardFinalize(prevBlock);
    }
  }

  /**
   * Soft-finalize a block (1s after first swap).
   * Used for trading decisions.
   * @param {number} blockNum - Block number to finalize
   */
  softFinalize(blockNum) {
    const buffer = this.blockBuffer.get(blockNum);
    if (!buffer) return;

    const record = this.aggregateBlock(blockNum, buffer.swaps);
    this.softFinalized.set(blockNum, record);

    console.log(`[BlockLastPrice] Soft-finalized block ${blockNum}: price=${record.lastMidPrice?.toFixed(6)}`);

    this._logEvent('SOFT_FINALIZE', {
      blockNumber: blockNum,
      midPrice: record.lastMidPrice,
      swapCount: buffer?.swaps?.length ?? 0,
    });

    this.emit('dataReady', {
      trigger: 'softFinalized',
      blockNum,
      record,
    });
  }

  /**
   * Hard-finalize a block (when next block header arrives).
   * Used for data reconciliation.
   * @param {number} blockNum - Block number to finalize
   */
  hardFinalize(blockNum) {
    const buffer = this.blockBuffer.get(blockNum);

    // Cancel soft timer if still pending
    if (buffer?.timer) {
      clearTimeout(buffer.timer);
    }

    const swaps = buffer?.swaps || [];
    const record = this.aggregateBlock(blockNum, swaps);
    this.hardFinalized.set(blockNum, record);

    // Check if different from soft finalized
    const soft = this.softFinalized.get(blockNum);
    const needsCorrection = soft && soft.lastMidPrice !== record.lastMidPrice;

    if (needsCorrection) {
      console.log(`[BlockLastPrice] Hard-finalized block ${blockNum} with correction: soft=${soft.lastMidPrice?.toFixed(6)}, hard=${record.lastMidPrice?.toFixed(6)}`);
    } else if (!soft) {
      // Block was hard-finalized before soft (e.g., no swaps or very fast block)
      console.log(`[BlockLastPrice] Hard-finalized block ${blockNum}: price=${record.lastMidPrice?.toFixed(6)}`);
    } else {
      console.log(`[BlockLastPrice] Hard-finalized block ${blockNum}: confirmed soft price`);
    }

    this._logEvent('HARD_FINALIZE', {
      blockNumber: blockNum,
      midPrice: record.lastMidPrice,
      softMidPrice: soft?.lastMidPrice ?? null,
      correction: needsCorrection,
      swapCount: swaps.length,
    });

    // Clean up buffer
    this.blockBuffer.delete(blockNum);

    // Emit only if correction needed or no soft finalization happened
    if (needsCorrection || !soft) {
      this.emit('dataReady', {
        trigger: 'hardFinalized',
        blockNum,
        record,
        correction: needsCorrection,
      });
    }
  }

  /**
   * Aggregate swaps for a single block.
   * @param {number} blockNum - Block number
   * @param {Array<Object>} swaps - Swaps in this block (sorted by logIndex)
   * @returns {Object} - Aggregated record
   */
  aggregateBlock(blockNum, swaps) {
    if (!swaps || swaps.length === 0) {
      // No swaps - carry forward will be handled by buildCleanData
      return {
        blockNumber: blockNum,
        timestamp: null,
        lastMidPrice: null,
        amount0: 0,
        amount1: 0,
        amountUSD: 0,
      };
    }

    // Last swap has highest logIndex (already sorted)
    const lastSwap = swaps[swaps.length - 1];

    // Aggregate volumes - validate numeric values
    const sum0 = swaps.reduce((acc, s) => {
      const val = Number(s.amount0);
      if (!Number.isFinite(val)) {
        console.warn(`[BlockLastPrice] Invalid amount0: ${s.amount0}`);
        return acc;
      }
      return acc + Math.abs(val);
    }, 0);
    const sum1 = swaps.reduce((acc, s) => {
      const val = Number(s.amount1);
      if (!Number.isFinite(val)) {
        console.warn(`[BlockLastPrice] Invalid amount1: ${s.amount1}`);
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

    // Validate midPrice
    const lastMidPrice = lastSwap.midPrice;
    if (lastMidPrice === undefined || lastMidPrice === null || !Number.isFinite(lastMidPrice)) {
      throw new Error(`[BlockLastPrice] Invalid midPrice in last swap: ${JSON.stringify(lastSwap)}`);
    }

    return {
      blockNumber: blockNum,
      timestamp: lastSwap.timestamp,
      lastMidPrice,
      amount0: sum0,
      amount1: sum1,
      amountUSD: sumUSD,
    };
  }

  /**
   * Aggregate swaps within a block (AggregationStrategy interface).
   * Wraps aggregateBlock() and adds carry-forward logic for empty blocks.
   * @param {number} blockNum - Block number
   * @param {Array<Object>} swaps - Swaps in this block
   * @param {Object|null} prevRecord - Previous record for carry-forward
   * @returns {Object} - Aggregated record
   */
  aggregate(blockNum, swaps, prevRecord) {
    const record = this.aggregateBlock(blockNum, swaps);

    // Apply carry-forward if no swaps
    if (record.lastMidPrice === null && prevRecord) {
      record.lastMidPrice = prevRecord.lastMidPrice;
      record.timestamp = prevRecord.timestamp;
    }

    return record;
  }

  /**
   * Aggregate Lido records for a block.
   * @param {number} blockNum - Block number
   * @param {Array<Object>} records - Lido records
   * @param {Object|null} prevRecord - Previous record for carry-forward
   * @returns {Object} - Aggregated Lido record
   */
  aggregateLido(blockNum, records, prevRecord) {
    if (!records || records.length === 0) {
      return {
        blockNumber: blockNum,
        totalPooledEther: prevRecord?.totalPooledEther || 0,
        totalShares: prevRecord?.totalShares || 0,
        lidoPrice: prevRecord?.lidoPrice || 0,
      };
    }

    // Use the latest record in the block
    const lastRecord = records[records.length - 1];
    return {
      blockNumber: blockNum,
      totalPooledEther: Number(lastRecord.totalPooledEther) || 0,
      totalShares: Number(lastRecord.totalShares) || 0,
      lidoPrice: lastRecord.lidoPrice || (lastRecord.totalPooledEther ? Number(lastRecord.totalShares) / Number(lastRecord.totalPooledEther) : 0),
    };
  }

  /**
   * Generate all block numbers between start and end.
   * @param {number} startBlock - First block number
   * @param {number} endBlock - Last block number
   * @returns {Array<number>} - All block numbers
   */
  generateUnitRange(startBlock, endBlock) {
    const blocks = [];
    for (let b = startBlock; b <= endBlock; b++) {
      blocks.push(b);
    }
    return blocks;
  }

  /**
   * Get the previous unit key (for incremental updates).
   * For block-based strategies, this is simply blockNum - 1.
   * @param {number} key - Current unit key (block number)
   * @returns {number} - Previous unit key
   */
  getPreviousUnitKey(key) {
    return key - 1;
  }

  /**
   * Check if a block is finalized.
   * @param {number} blockNum - Block number to check
   * @returns {boolean} - True if block is hard-finalized
   */
  isFinalized(blockNum) {
    return this.hardFinalized.has(blockNum);
  }

  /**
   * Check if a block is soft-finalized.
   * @param {number} blockNum - Block number to check
   * @returns {boolean} - True if block is soft-finalized
   */
  isSoftFinalized(blockNum) {
    return this.softFinalized.has(blockNum);
  }

  /**
   * Get the current block number (latest known).
   * @returns {number|null} - Latest block number
   */
  getCurrentUnitKey() {
    return this.latestBlockNumber;
  }

  /**
   * Build clean data from historical swaps and Lido records.
   * Groups data by block with carry-forward for blocks without swaps.
   * @param {Array<Object>} swaps - Raw swap history (must have blockNumber and logIndex)
   * @param {Array<Object>} lido - Lido price history (can be empty if not required)
   * @returns {Array<Object>} - Aggregated clean data records
   */
  buildCleanData(swaps, lido) {
    // Group swaps by block
    const swapBuckets = {};
    swaps.forEach(s => {
      const key = s.blockNumber;
      if (key === undefined) {
        console.warn('[BlockLastPrice] Swap missing blockNumber, skipping');
        return;
      }
      (swapBuckets[key] = swapBuckets[key] || []).push(s);
    });

    // Sort swaps within each block by logIndex
    Object.values(swapBuckets).forEach(bucket => {
      bucket.sort((a, b) => (a.logIndex || 0) - (b.logIndex || 0));
    });

    // Determine block range from SWAPS ONLY.
    // Lido records come from Ethereum mainnet and have a completely different block
    // number space than the swap chain (e.g. Base). Mixing both ranges would create
    // ~20M iterations and OOM. Instead, we match Lido to swap blocks by timestamp.
    const swapBlockKeys = Object.keys(swapBuckets).map(Number);
    if (!swapBlockKeys.length) return [];

    const startBlock = Math.min(...swapBlockKeys);
    const endBlock = Math.max(...swapBlockKeys);

    // Lido records matched by timestamp via pointer (not block number — different chain).
    // DataStore guarantees Lido is sorted by timestamp, so no sort needed here.
    const sortedLido = (this.requireLido && lido && lido.length) ? lido : [];
    let lidoIdx = 0;

    // Verify Lido data covers the start of the swap window
    if (this.requireLido) {
      const firstSwapTimestamp = swapBuckets[startBlock]?.[0]?.timestamp;
      if (!sortedLido.length) {
        throw new Error('[BlockLastPrice] requireLido=true but no Lido records provided');
      }
      if (firstSwapTimestamp && sortedLido[0].timestamp > firstSwapTimestamp) {
        throw new Error(
          `[BlockLastPrice] Lido data does not cover swap window start. ` +
          `First swap timestamp: ${firstSwapTimestamp}, earliest Lido: ${sortedLido[0].timestamp}. ` +
          `Increase Lido fetch window.`
        );
      }
    }

    // Build clean records
    const clean = [];
    let lastSwapRec = null;
    let lastLidoRec = null;
    let currentBlockTimestamp = null;

    for (let blockNum = startBlock; blockNum <= endBlock; blockNum++) {
      // Aggregate swaps for this block
      const blockSwaps = swapBuckets[blockNum] || [];
      const swapRec = this.aggregate(blockNum, blockSwaps, lastSwapRec);

      // Track effective block timestamp from swaps
      if (blockSwaps.length > 0) {
        currentBlockTimestamp = blockSwaps[blockSwaps.length - 1].timestamp;
      }

      // Match Lido records by timestamp — advance pointer to consume all records
      // with timestamp <= this block's effective timestamp
      let lidoRec = {};
      if (this.requireLido) {
        const blockLido = [];
        if (currentBlockTimestamp !== null) {
          while (lidoIdx < sortedLido.length && sortedLido[lidoIdx].timestamp <= currentBlockTimestamp) {
            blockLido.push(sortedLido[lidoIdx]);
            lidoIdx++;
          }
        }
        lidoRec = this.aggregateLido(blockNum, blockLido, lastLidoRec);
        if (blockLido.length) lastLidoRec = lidoRec;
      }

      const rec = { ...swapRec, ...lidoRec };
      clean.push(rec);
      lastSwapRec = rec;
    }

    return clean;
  }

  /**
   * Stop all timers (cleanup).
   */
  stop() {
    for (const [blockNum, buffer] of this.blockBuffer) {
      if (buffer.timer) clearTimeout(buffer.timer);
    }
    this.blockBuffer.clear();
  }
}
