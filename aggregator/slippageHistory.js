import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeSlippageKey } from './slippageConfig.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HISTORY_FILE = path.join(__dirname, 'data/slippage-history.json');

/**
 * Amount range buckets for USD values
 * Each bucket captures different liquidity/slippage characteristics
 */
const AMOUNT_RANGES = [
  { min: 0, max: 1, label: '0-1' },
  { min: 1, max: 10, label: '1-10' },
  { min: 10, max: 100, label: '10-100' },
  { min: 100, max: 1000, label: '100-1k' },
  { min: 1000, max: 10000, label: '1k-10k' },
  { min: 10000, max: 100000, label: '10k-100k' },
  { min: 100000, max: Infinity, label: '100k+' }
];

/**
 * Get the amount range bucket label for a USD value
 * @param {number} amountUsd - Amount in USD
 * @returns {string} Bucket label like "1-10" or "100-1k"
 */
function getAmountBucket(amountUsd) {
  for (const range of AMOUNT_RANGES) {
    if (amountUsd >= range.min && amountUsd < range.max) {
      return range.label;
    }
  }
  return '100k+'; // Fallback for very large amounts
}

/**
 * Create a bucket key from components
 * @param {string} chain - Chain name
 * @param {string} fromToken - From token address
 * @param {string} toToken - To token address
 * @param {string} amountBucket - Amount bucket label
 * @returns {string} Bucket key
 */
function makeBucketKey(chain, fromToken, toToken, amountBucket) {
  return `${chain}:${fromToken.toLowerCase()}:${toToken.toLowerCase()}:${amountBucket}`;
}

/**
 * Slippage History Manager
 * Tracks historical slippage performance per adapter with granular buckets
 * Buckets are defined by: token pair + direction + amount range
 * Uses EWMA (Exponentially Weighted Moving Average) for smooth adaptation
 */
export class SlippageHistoryManager {
  constructor(alpha = 0.1, historyFile = null) {
    this.alpha = alpha; // EWMA smoothing factor
    this.historyFile = historyFile || HISTORY_FILE;
    this.history = this.loadHistory();
  }

  /**
   * Load historical data from disk
   */
  loadHistory() {
    try {
      if (fs.existsSync(this.historyFile)) {
        const content = fs.readFileSync(this.historyFile, 'utf-8');
        const data = JSON.parse(content);

        // Migration: if old format (version 1.0.0), migrate to new format
        if (data.meta.version === '1.0.0') {
          console.log('[SlippageHistory] Migrating from v1.0.0 to v2.0.0...');
          return this.migrateFromV1(data);
        }

        const bucketCount = this.countBuckets(data);
        console.log(`[SlippageHistory] Loaded history: ${data.meta.totalSwaps} swaps, ${data.swaps.length} records, ${bucketCount} buckets`);
        return data;
      }
    } catch (error) {
      console.warn('[SlippageHistory] Failed to load history:', error.message);
    }

    // Initialize empty history with new structure
    return this.createEmptyHistory();
  }

  /**
   * Create empty history structure
   */
  createEmptyHistory() {
    return {
      meta: {
        version: '2.0.0',
        created: new Date().toISOString(),
        lastUpdated: new Date().toISOString(),
        totalSwaps: 0
      },
      // Store ALL historical swaps
      swaps: [],
      // Per-adapter statistics with buckets
      adapters: {}
    };
  }

  /**
   * Migrate from v1.0.0 format to v2.0.0
   * @param {Object} oldData - Old format data
   * @returns {Object} New format data
   */
  migrateFromV1(oldData) {
    const newData = this.createEmptyHistory();
    newData.meta.created = oldData.meta.created;
    newData.meta.totalSwaps = oldData.meta.totalSwaps;

    // Collect all swaps from old "recent" arrays
    for (const [protocol, adapterData] of Object.entries(oldData.adapters || {})) {
      if (adapterData.recent && Array.isArray(adapterData.recent)) {
        for (const swap of adapterData.recent) {
          newData.swaps.push({
            ...swap,
            protocol,
            // Add amountInUsd if not present (will be null for old data)
            amountInUsd: swap.amountInUsd || null
          });
        }
      }
    }

    // Sort swaps by timestamp
    newData.swaps.sort((a, b) => a.timestamp - b.timestamp);

    // Rebuild adapter stats and buckets from swaps
    for (const swap of newData.swaps) {
      this.history = newData; // Temporarily set for updateBucketStats
      this.initializeAdapter(swap.protocol);

      const adapterData = newData.adapters[swap.protocol];
      adapterData.totalSwaps++;
      if (swap.success) {
        adapterData.successfulSwaps++;
      } else {
        adapterData.failedSwaps++;
      }

      // Update global EWMA
      this.updateEwma(adapterData.ewma, swap);

      // Update bucket if we have USD amount
      if (swap.amountInUsd) {
        const bucketKey = makeBucketKey(swap.chain, swap.fromToken, swap.toToken, getAmountBucket(swap.amountInUsd));
        this.initializeBucket(swap.protocol, bucketKey);
        const bucket = adapterData.buckets[bucketKey];
        bucket.swaps++;
        if (swap.success) bucket.successes++;
        this.updateEwma(bucket.ewma, swap);
      }
    }

    console.log(`[SlippageHistory] Migration complete: ${newData.swaps.length} swaps migrated`);
    return newData;
  }

  /**
   * Count total buckets across all adapters
   */
  countBuckets(data) {
    let count = 0;
    for (const adapterData of Object.values(data.adapters || {})) {
      count += Object.keys(adapterData.buckets || {}).length;
    }
    return count;
  }

  /**
   * Save history to disk
   */
  saveHistory() {
    try {
      this.history.meta.lastUpdated = new Date().toISOString();
      const dir = path.dirname(this.historyFile);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(this.historyFile, JSON.stringify(this.history, null, 2));
    } catch (error) {
      console.error('[SlippageHistory] Failed to save history:', error.message);
    }
  }

  /**
   * Initialize adapter if it doesn't exist
   */
  initializeAdapter(protocol) {
    if (!this.history.adapters[protocol]) {
      this.history.adapters[protocol] = {
        totalSwaps: 0,
        successfulSwaps: 0,
        failedSwaps: 0,
        // Global EWMA for this adapter (fallback when no bucket match)
        ewma: {
          quotedSlippage: null,
          actualSlippage: null,
          successRate: null,
          gasUsedGwei: null
        },
        // Buckets keyed by "chain:fromToken:toToken:amountRange"
        buckets: {}
      };
    }
  }

  /**
   * Initialize a bucket if it doesn't exist
   * @param {string} protocol - Adapter name
   * @param {string} bucketKey - Bucket key
   */
  initializeBucket(protocol, bucketKey) {
    const adapterData = this.history.adapters[protocol];
    if (!adapterData.buckets[bucketKey]) {
      adapterData.buckets[bucketKey] = {
        swaps: 0,
        successes: 0,
        ewma: {
          quotedSlippage: null,
          actualSlippage: null,
          successRate: null,
          gasUsedGwei: null
        }
      };
    }
  }

  /**
   * Update EWMA values for a bucket or adapter
   * @param {Object} ewma - EWMA object to update
   * @param {Object} swap - Swap data
   */
  updateEwma(ewma, swap) {
    const quotedSlippageNum = parseFloat(swap.quotedSlippage) || 0;
    const actualSlippageNum = swap.actualSlippage !== null ? Number(swap.actualSlippage) : null;
    const successValue = swap.success ? 1 : 0;

    // Calculate gas used in gwei
    const toBigInt = (val) => {
      if (val === null || val === undefined) return null;
      return typeof val === 'bigint' ? val : BigInt(val);
    };
    const gasUsedBigInt = toBigInt(swap.gasUsed);
    const gasPriceBigInt = toBigInt(swap.gasPrice);
    const gasUsedGwei = gasUsedBigInt && gasPriceBigInt
      ? Number(gasUsedBigInt * gasPriceBigInt) / 1e9
      : null;

    if (ewma.quotedSlippage === null) {
      // First swap for this bucket
      ewma.quotedSlippage = quotedSlippageNum;
      ewma.actualSlippage = actualSlippageNum;
      ewma.successRate = successValue;
      ewma.gasUsedGwei = gasUsedGwei;
    } else {
      // Update EWMA
      ewma.quotedSlippage = this.alpha * quotedSlippageNum + (1 - this.alpha) * ewma.quotedSlippage;

      if (actualSlippageNum !== null) {
        ewma.actualSlippage = ewma.actualSlippage === null
          ? actualSlippageNum
          : this.alpha * actualSlippageNum + (1 - this.alpha) * ewma.actualSlippage;
      }

      ewma.successRate = this.alpha * successValue + (1 - this.alpha) * ewma.successRate;

      if (gasUsedGwei !== null) {
        ewma.gasUsedGwei = ewma.gasUsedGwei === null
          ? gasUsedGwei
          : this.alpha * gasUsedGwei + (1 - this.alpha) * ewma.gasUsedGwei;
      }
    }
  }

  /**
   * Record a swap execution
   * @param {Object} swap - Swap execution data
   */
  recordSwap(swap) {
    const {
      protocol,
      chain,
      fromToken,
      toToken,
      amountIn,
      amountInUsd, // NEW: USD value of input amount
      quotedOutput,
      actualOutput,
      quotedSlippage,
      success,
      gasUsed,
      gasPrice,
      timestamp = Date.now(),
      txHash,
      error = null
    } = swap;

    // Calculate actual slippage (handle BigInt, string, or number inputs)
    const toBigInt = (val) => typeof val === 'bigint' ? val : BigInt(val);
    const actualSlippage = success && actualOutput && quotedOutput
      ? Number((toBigInt(quotedOutput) - toBigInt(actualOutput)) * 10000n / toBigInt(quotedOutput)) / 100
      : null;

    // Initialize adapter if needed
    this.initializeAdapter(protocol);
    const adapterData = this.history.adapters[protocol];

    // Update adapter global stats
    adapterData.totalSwaps++;
    if (success) {
      adapterData.successfulSwaps++;
    } else {
      adapterData.failedSwaps++;
    }

    // Create swap record
    const swapRecord = {
      timestamp,
      protocol,
      chain,
      fromToken: fromToken.toLowerCase(),
      toToken: toToken.toLowerCase(),
      amountIn: amountIn.toString(),
      amountInUsd: amountInUsd || null,
      quotedOutput: quotedOutput?.toString(),
      actualOutput: actualOutput?.toString(),
      quotedSlippage: parseFloat(quotedSlippage) || 0,
      actualSlippage,
      success,
      gasUsed: gasUsed?.toString(),
      gasPrice: gasPrice?.toString(),
      txHash,
      error
    };

    // Store in full history
    this.history.swaps.push(swapRecord);

    // Update global adapter EWMA
    this.updateEwma(adapterData.ewma, swapRecord);

    // Update bucket-specific stats if we have USD amount
    if (amountInUsd !== null && amountInUsd !== undefined) {
      const amountBucket = getAmountBucket(amountInUsd);
      const bucketKey = makeBucketKey(chain, fromToken, toToken, amountBucket);

      this.initializeBucket(protocol, bucketKey);
      const bucket = adapterData.buckets[bucketKey];

      bucket.swaps++;
      if (success) bucket.successes++;

      this.updateEwma(bucket.ewma, swapRecord);

      console.log(`[SlippageHistory] Recorded ${success ? 'successful' : 'failed'} swap via ${protocol} | Bucket: ${amountBucket} USD (Total: ${this.history.meta.totalSwaps + 1})`);
    } else {
      console.log(`[SlippageHistory] Recorded ${success ? 'successful' : 'failed'} swap via ${protocol} | No USD amount (Total: ${this.history.meta.totalSwaps + 1})`);
    }

    // Update meta
    this.history.meta.totalSwaps++;

    // Save to disk
    this.saveHistory();
  }

  /**
   * Get historical slippage adjustment for an adapter, token pair, and amount
   * Uses bucket-specific data when available, falls back to broader data
   *
   * @param {string} protocol - Adapter name
   * @param {string} chain - Chain
   * @param {string} fromToken - From token
   * @param {string} toToken - To token
   * @param {number} amountUsd - Amount in USD (optional, for bucket lookup)
   * @returns {number|null} Historical actual slippage percentage
   */
  getHistoricalSlippage(protocol, chain, fromToken, toToken, amountUsd = null) {
    const adapterData = this.history.adapters[protocol];
    if (!adapterData) return null;

    // Try exact bucket match first
    if (amountUsd !== null) {
      const amountBucket = getAmountBucket(amountUsd);
      const bucketKey = makeBucketKey(chain, fromToken, toToken, amountBucket);
      const bucket = adapterData.buckets[bucketKey];

      if (bucket && bucket.swaps >= 3 && bucket.ewma.actualSlippage !== null) {
        return bucket.ewma.actualSlippage;
      }

      // Try adjacent buckets (one size up or down) as fallback
      const bucketIndex = AMOUNT_RANGES.findIndex(r => r.label === amountBucket);
      const adjacentBuckets = [];
      if (bucketIndex > 0) adjacentBuckets.push(AMOUNT_RANGES[bucketIndex - 1].label);
      if (bucketIndex < AMOUNT_RANGES.length - 1) adjacentBuckets.push(AMOUNT_RANGES[bucketIndex + 1].label);

      for (const adjBucket of adjacentBuckets) {
        const adjKey = makeBucketKey(chain, fromToken, toToken, adjBucket);
        const adjData = adapterData.buckets[adjKey];
        if (adjData && adjData.swaps >= 3 && adjData.ewma.actualSlippage !== null) {
          return adjData.ewma.actualSlippage;
        }
      }
    }

    // Try any bucket for this token pair (regardless of amount)
    const pairPrefix = `${chain}:${fromToken.toLowerCase()}:${toToken.toLowerCase()}:`;
    for (const [key, bucket] of Object.entries(adapterData.buckets)) {
      if (key.startsWith(pairPrefix) && bucket.swaps >= 3 && bucket.ewma.actualSlippage !== null) {
        return bucket.ewma.actualSlippage;
      }
    }

    // Fall back to adapter-wide average
    if (adapterData.totalSwaps >= 5 && adapterData.ewma.actualSlippage !== null) {
      return adapterData.ewma.actualSlippage;
    }

    return null;
  }

  /**
   * Get success rate for an adapter, optionally for specific bucket
   * @param {string} protocol - Adapter name
   * @param {string} chain - Chain (optional)
   * @param {string} fromToken - From token (optional)
   * @param {string} toToken - To token (optional)
   * @param {number} amountUsd - Amount in USD (optional)
   * @returns {number|null} Success rate (0-1)
   */
  getSuccessRate(protocol, chain = null, fromToken = null, toToken = null, amountUsd = null) {
    const adapterData = this.history.adapters[protocol];
    if (!adapterData || adapterData.totalSwaps < 3) return null;

    // Try bucket-specific success rate
    if (chain && fromToken && toToken && amountUsd !== null) {
      const amountBucket = getAmountBucket(amountUsd);
      const bucketKey = makeBucketKey(chain, fromToken, toToken, amountBucket);
      const bucket = adapterData.buckets[bucketKey];

      if (bucket && bucket.swaps >= 3 && bucket.ewma.successRate !== null) {
        return bucket.ewma.successRate;
      }
    }

    // Fall back to adapter-wide success rate
    return adapterData.ewma.successRate;
  }

  /**
   * Get statistics summary
   */
  getStats() {
    const stats = {
      total: this.history.meta.totalSwaps,
      totalRecords: this.history.swaps.length,
      adapters: {}
    };

    for (const [protocol, data] of Object.entries(this.history.adapters)) {
      const bucketCount = Object.keys(data.buckets).length;
      stats.adapters[protocol] = {
        swaps: data.totalSwaps,
        successes: data.successfulSwaps,
        failures: data.failedSwaps,
        buckets: bucketCount,
        successRate: data.ewma.successRate !== null
          ? (data.ewma.successRate * 100).toFixed(1) + '%'
          : 'N/A',
        avgActualSlippage: data.ewma.actualSlippage !== null
          ? data.ewma.actualSlippage.toFixed(3) + '%'
          : 'N/A'
      };
    }

    return stats;
  }

  /**
   * Get detailed bucket information for an adapter
   * @param {string} protocol - Adapter name
   * @returns {Object} Bucket details
   */
  getBuckets(protocol) {
    const adapterData = this.history.adapters[protocol];
    if (!adapterData) return {};

    const result = {};
    for (const [key, bucket] of Object.entries(adapterData.buckets)) {
      result[key] = {
        swaps: bucket.swaps,
        successes: bucket.successes,
        successRate: bucket.ewma.successRate !== null
          ? (bucket.ewma.successRate * 100).toFixed(1) + '%'
          : 'N/A',
        actualSlippage: bucket.ewma.actualSlippage !== null
          ? bucket.ewma.actualSlippage.toFixed(3) + '%'
          : 'N/A'
      };
    }
    return result;
  }

  /**
   * Export history for analysis
   */
  exportHistory() {
    return this.history;
  }
}

// Singleton instance
let instance = null;

export function getSlippageHistoryManager() {
  if (!instance) {
    instance = new SlippageHistoryManager(0.1); // alpha = 0.1 for smooth adaptation
  }
  return instance;
}

// Export helper functions for use elsewhere
export { getAmountBucket, makeBucketKey, AMOUNT_RANGES };
