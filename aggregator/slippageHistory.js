import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeSlippageKey } from './slippageConfig.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HISTORY_FILE = path.join(__dirname, 'data/slippage-history.json');

/**
 * Slippage History Manager
 * Tracks historical slippage performance per adapter and token pair
 * Uses EWMA (Exponentially Weighted Moving Average) for smooth adaptation
 */
export class SlippageHistoryManager {
  constructor(alpha = 0.1) {
    this.alpha = alpha; // EWMA smoothing factor
    this.history = this.loadHistory();
  }

  /**
   * Load historical data from disk
   */
  loadHistory() {
    try {
      if (fs.existsSync(HISTORY_FILE)) {
        const content = fs.readFileSync(HISTORY_FILE, 'utf-8');
        const data = JSON.parse(content);
        console.log(`[SlippageHistory] Loaded history: ${data.meta.totalSwaps} total swaps across ${Object.keys(data.adapters).length} adapters`);
        return data;
      }
    } catch (error) {
      console.warn('[SlippageHistory] Failed to load history:', error.message);
    }

    // Initialize empty history
    return {
      meta: {
        version: '1.0.0',
        created: new Date().toISOString(),
        lastUpdated: new Date().toISOString(),
        totalSwaps: 0
      },
      adapters: {
        // Each adapter has its own tracking
        // kyberswap: { ... },
        // odos: { ... },
        // paraswap: { ... }
      },
      tokenPairs: {
        // Per token pair across all adapters
        // "base:0x4200...0006:0x8335...2913": { ... }
      }
    };
  }

  /**
   * Save history to disk
   */
  saveHistory() {
    try {
      this.history.meta.lastUpdated = new Date().toISOString();
      const dir = path.dirname(HISTORY_FILE);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(HISTORY_FILE, JSON.stringify(this.history, null, 2));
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
        ewma: {
          quotedSlippage: null,
          actualSlippage: null,
          successRate: null,
          gasUsedGwei: null
        },
        recent: [], // Last 10 swaps for reference
        tokenPairs: {} // Per-token-pair stats for this adapter
      };
    }
  }

  /**
   * Initialize token pair if it doesn't exist
   */
  initializeTokenPair(chain, fromToken, toToken) {
    const key = makeSlippageKey(chain, fromToken, toToken);
    if (!this.history.tokenPairs[key]) {
      this.history.tokenPairs[key] = {
        chain,
        fromToken: fromToken.toLowerCase(),
        toToken: toToken.toLowerCase(),
        totalSwaps: 0,
        ewma: {
          quotedSlippage: null,
          actualSlippage: null,
          successRate: null
        },
        adapters: {} // Which adapters were used for this pair
      };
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

    // Initialize if needed
    this.initializeAdapter(protocol);
    this.initializeTokenPair(chain, fromToken, toToken);

    const adapterData = this.history.adapters[protocol];
    const pairKey = makeSlippageKey(chain, fromToken, toToken);
    const pairData = this.history.tokenPairs[pairKey];

    // Update adapter stats
    adapterData.totalSwaps++;
    if (success) {
      adapterData.successfulSwaps++;
    } else {
      adapterData.failedSwaps++;
    }

    // Update EWMA for adapter
    const quotedSlippageNum = parseFloat(quotedSlippage);
    const actualSlippageNum = actualSlippage !== null ? Number(actualSlippage) : null;
    const successValue = success ? 1 : 0;
    // Handle gasUsed and gasPrice which could be BigInt, string, or number
    const gasUsedBigInt = gasUsed ? (typeof gasUsed === 'bigint' ? gasUsed : BigInt(gasUsed)) : null;
    const gasPriceBigInt = gasPrice ? (typeof gasPrice === 'bigint' ? gasPrice : BigInt(gasPrice)) : null;
    const gasUsedGwei = gasUsedBigInt && gasPriceBigInt
      ? Number(gasUsedBigInt * gasPriceBigInt) / 1e9
      : null;

    if (adapterData.ewma.quotedSlippage === null) {
      // First swap
      adapterData.ewma.quotedSlippage = quotedSlippageNum;
      adapterData.ewma.actualSlippage = actualSlippageNum;
      adapterData.ewma.successRate = successValue;
      adapterData.ewma.gasUsedGwei = gasUsedGwei;
    } else {
      // Update EWMA
      adapterData.ewma.quotedSlippage =
        this.alpha * quotedSlippageNum + (1 - this.alpha) * adapterData.ewma.quotedSlippage;

      if (actualSlippageNum !== null) {
        adapterData.ewma.actualSlippage = adapterData.ewma.actualSlippage === null
          ? actualSlippageNum
          : this.alpha * actualSlippageNum + (1 - this.alpha) * adapterData.ewma.actualSlippage;
      }

      adapterData.ewma.successRate =
        this.alpha * successValue + (1 - this.alpha) * adapterData.ewma.successRate;

      if (gasUsedGwei !== null) {
        adapterData.ewma.gasUsedGwei = adapterData.ewma.gasUsedGwei === null
          ? gasUsedGwei
          : this.alpha * gasUsedGwei + (1 - this.alpha) * adapterData.ewma.gasUsedGwei;
      }
    }

    // Update adapter's token pair stats
    if (!adapterData.tokenPairs[pairKey]) {
      adapterData.tokenPairs[pairKey] = {
        swaps: 0,
        successes: 0,
        ewma: {
          actualSlippage: null,
          successRate: null
        }
      };
    }

    const adapterPairData = adapterData.tokenPairs[pairKey];
    adapterPairData.swaps++;
    if (success) adapterPairData.successes++;

    if (adapterPairData.ewma.actualSlippage === null && actualSlippageNum !== null) {
      adapterPairData.ewma.actualSlippage = actualSlippageNum;
      adapterPairData.ewma.successRate = successValue;
    } else if (actualSlippageNum !== null) {
      adapterPairData.ewma.actualSlippage =
        this.alpha * actualSlippageNum + (1 - this.alpha) * adapterPairData.ewma.actualSlippage;
      adapterPairData.ewma.successRate =
        this.alpha * successValue + (1 - this.alpha) * adapterPairData.ewma.successRate;
    }

    // Update token pair global stats
    pairData.totalSwaps++;
    if (actualSlippageNum !== null) {
      if (pairData.ewma.actualSlippage === null) {
        pairData.ewma.actualSlippage = actualSlippageNum;
        pairData.ewma.successRate = successValue;
      } else {
        pairData.ewma.actualSlippage =
          this.alpha * actualSlippageNum + (1 - this.alpha) * pairData.ewma.actualSlippage;
        pairData.ewma.successRate =
          this.alpha * successValue + (1 - this.alpha) * pairData.ewma.successRate;
      }
    }

    // Track which adapters were used for this pair
    if (!pairData.adapters[protocol]) {
      pairData.adapters[protocol] = 0;
    }
    pairData.adapters[protocol]++;

    // Store in recent history (last 10)
    const recentRecord = {
      timestamp,
      protocol,
      chain,
      fromToken: fromToken.toLowerCase(),
      toToken: toToken.toLowerCase(),
      amountIn: amountIn.toString(),
      quotedOutput: quotedOutput?.toString(),
      actualOutput: actualOutput?.toString(),
      quotedSlippage: quotedSlippageNum,
      actualSlippage: actualSlippageNum,
      success,
      gasUsed: gasUsed?.toString(),
      gasPrice: gasPrice?.toString(),
      txHash,
      error
    };

    adapterData.recent.push(recentRecord);
    if (adapterData.recent.length > 10) {
      adapterData.recent.shift();
    }

    // Update meta
    this.history.meta.totalSwaps++;

    // Save to disk
    this.saveHistory();

    console.log(`[SlippageHistory] Recorded ${success ? 'successful' : 'failed'} swap via ${protocol} (Total: ${this.history.meta.totalSwaps})`);
  }

  /**
   * Get historical slippage adjustment for an adapter and token pair
   * @param {string} protocol - Adapter name
   * @param {string} chain - Chain
   * @param {string} fromToken - From token
   * @param {string} toToken - To token
   * @returns {number|null} Historical actual slippage percentage
   */
  getHistoricalSlippage(protocol, chain, fromToken, toToken) {
    const adapterData = this.history.adapters[protocol];
    if (!adapterData) return null;

    const pairKey = makeSlippageKey(chain, fromToken, toToken);
    const pairData = adapterData.tokenPairs[pairKey];

    // Prefer token-pair specific data if available
    if (pairData && pairData.swaps >= 3 && pairData.ewma.actualSlippage !== null) {
      return pairData.ewma.actualSlippage;
    }

    // Fall back to adapter-wide average
    if (adapterData.totalSwaps >= 5 && adapterData.ewma.actualSlippage !== null) {
      return adapterData.ewma.actualSlippage;
    }

    return null;
  }

  /**
   * Get success rate for an adapter
   * @param {string} protocol - Adapter name
   * @returns {number|null} Success rate (0-1)
   */
  getSuccessRate(protocol) {
    const adapterData = this.history.adapters[protocol];
    if (!adapterData || adapterData.totalSwaps < 3) return null;
    return adapterData.ewma.successRate;
  }

  /**
   * Get statistics summary
   */
  getStats() {
    const stats = {
      total: this.history.meta.totalSwaps,
      adapters: {}
    };

    for (const [protocol, data] of Object.entries(this.history.adapters)) {
      stats.adapters[protocol] = {
        swaps: data.totalSwaps,
        successes: data.successfulSwaps,
        failures: data.failedSwaps,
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
