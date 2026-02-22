/**
 * DataCollectionExecutor
 *
 * Orchestrates the data collection pipeline for a single pair:
 * - Listens to strategy 'dataReady' events (same as production Executor)
 * - Sweeps over (windowBlocks, BPS) combinations in two phases:
 *   Phase 1: Signal computation — evaluates all combos, collects triggered records
 *   Phase 2: Quote fetching — groups triggered combos by (swapDirection, amount),
 *            fetches once per group, writes a single quote record per group
 * - Tracks virtual positions to only log on position changes
 * - Writes NDJSON records: legend (once), signal (per trigger), quote (per direction group)
 *
 * Does NOT: execute trades, manage wallets, or interact with lending protocols.
 */

import path from 'path';
import EventEmitter from 'events';
import { initSerialQueue, scheduleSerialDebounced } from '../serialQueue.js';
import { actionToSwapDirection, TradeDirection } from '../swap/swapConstants.js';
import { startCycle, endCycle, logMilestone } from '../logger.js';
import { NdjsonLogger } from './NdjsonLogger.js';

const DEFAULT_DEBOUNCE_SECS = 1;

/**
 * Binary search for the first index where cleanData[i].blockNumber >= cutoffBlock.
 * cleanData must be sorted ascending by blockNumber.
 * @param {Array<Object>} cleanData
 * @param {number} cutoffBlock
 * @returns {number}
 */
function binarySearchBlockCutoff(cleanData, cutoffBlock) {
  let lo = 0;
  let hi = cleanData.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cleanData[mid].blockNumber < cutoffBlock) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Format a combo list for milestone names.
 * @param {Array<{windowBlocks: number, signalBps: number}>} combos
 * @returns {string} e.g. "w=20000 bps=1, w=20000 bps=3"
 */
function formatComboList(combos) {
  return combos.map(c => `w=${c.windowBlocks} bps=${c.signalBps}`).join(', ');
}

export class DataCollectionExecutor extends EventEmitter {
  /**
   * @param {Object} config
   * @param {Object} config.dataStore - DataStore instance
   * @param {Object} config.cleanDataManager - CleanDataManager instance
   * @param {Object} config.signalExecutor - SignalExecutor instance (actionRegistry: null)
   * @param {Object} config.virtualPositionTracker - VirtualPositionTracker instance
   * @param {Object} config.ndjsonLogger - NdjsonLogger instance
   * @param {Object} [config.quoteCoordinator] - QuoteCoordinator instance (null if dcFetchQuotes=false)
   * @param {number[]} config.dcBpsValues - Array of BPS values to sweep
   * @param {number[]} config.dcWindowBlocks - Array of windowBlocks values to sweep
   * @param {boolean} [config.dcFetchQuotes=true] - Whether to fetch aggregator quotes
   * @param {string} [config.dcQuoteAmount='0'] - Quote amount in smallest units
   * @param {string} config.chain - Chain name
   * @param {string} config.poolAddress - Pool address
   * @param {boolean} [config.requireLido=false] - Whether Lido ratio mode is used
   * @param {Object} [config.lidoFetcher] - LidoFetcher instance (if requireLido)
   * @param {string} [config.queueName='dc-runSignal'] - Queue name for serial debouncing
   * @param {string} [config.token0Address] - Token0 address (for quote direction)
   * @param {string} [config.token1Address] - Token1 address (for quote direction)
   * @param {Object} config.pairConfig - Base config object for getThresholdInfo
   */
  constructor(config) {
    super();

    if (!config.dataStore) throw new Error('[DCExecutor] config.dataStore is required');
    if (!config.cleanDataManager) throw new Error('[DCExecutor] config.cleanDataManager is required');
    if (!config.signalExecutor) throw new Error('[DCExecutor] config.signalExecutor is required');
    if (!config.virtualPositionTracker) throw new Error('[DCExecutor] config.virtualPositionTracker is required');
    if (!config.ndjsonLogger) throw new Error('[DCExecutor] config.ndjsonLogger is required');
    if (!config.dcBpsValues?.length) throw new Error('[DCExecutor] config.dcBpsValues is required');
    if (!config.dcWindowBlocks?.length) throw new Error('[DCExecutor] config.dcWindowBlocks is required');

    this.totalRecordsLogged = 0;

    this.dataStore = config.dataStore;
    this.cleanDataManager = config.cleanDataManager;
    this.signalExecutor = config.signalExecutor;
    this.virtualPositionTracker = config.virtualPositionTracker;
    this.ndjsonLogger = config.ndjsonLogger;
    this.quoteCoordinator = config.quoteCoordinator ?? null;
    this.strategy = config.cleanDataManager.strategy;

    this.dcBpsValues = config.dcBpsValues;
    this.dcWindowBlocks = config.dcWindowBlocks;
    this.dcFetchQuotes = config.dcFetchQuotes ?? true;
    this.dcQuoteAmount = config.dcQuoteAmount ?? null;
    this.chain = config.chain;
    this.poolAddress = config.poolAddress;
    this.requireLido = config.requireLido ?? false;
    this.queueName = String(config.queueName ?? 'dc-runSignal');
    this.token0Address = config.token0Address ?? null;
    this.token1Address = config.token1Address ?? null;
    this.pairConfig = config.pairConfig;

    this.paused = true;
    this.cycleCount = 0;
    this.swapSubscription = null;
    this._legendWrittenFor = new Set(); // Track which loggers have had legend written

    // Separate NDJSON logger for inject results: foo.ndjson → foo_inject.ndjson
    const mainPath = this.ndjsonLogger.outputPath;
    const ext = path.extname(mainPath);
    const injectPath = mainPath.slice(0, -ext.length) + '_inject' + ext;
    this.injectLogger = new NdjsonLogger(injectPath);

    // LidoFetcher (optional)
    this.lidoFetcher = config.lidoFetcher ?? null;
    this.ready = null;

    // Initialize serial queue with per-queue debounce (avoids clobbering trade pair's debounce)
    const debounceSecs = this.strategy.recommendedDebounceSecs ?? DEFAULT_DEBOUNCE_SECS;
    initSerialQueue({ minGapSecs: debounceSecs, name: this.queueName });

    console.log(
      `[DCExecutor] Initializing: pool=${this.poolAddress}, ` +
      `windowBlocks=[${this.dcWindowBlocks}], bps=[${this.dcBpsValues}], ` +
      `fetchQuotes=${this.dcFetchQuotes}, debounce=${debounceSecs}s, paused=true (use 'resume' to start)`
    );

    // Initialize Lido if required
    if (this.requireLido && this.lidoFetcher) {
      this.ready = this._initLidoFetching();
    }

    // Build initial clean data
    this.cleanDataManager.buildClean();

    // Listen to strategy's 'dataReady' events
    if (this.strategy.on) {
      this.strategy.on('dataReady', () => {
        if (this.paused) return;
        const nowSecs = Math.floor(Date.now() / 1000);
        scheduleSerialDebounced(this.queueName, nowSecs, () => this.runDCPipeline());
      });
    }

    // Forward newSwap events to data store + strategy
    this.on('newSwap', async (swap) => {
      try {
        const normalizedSwap = await this.dataStore.appendSwap(swap);
        if (this.strategy.onSwap) {
          this.strategy.onSwap(normalizedSwap);
        }
      } catch (error) {
        console.error(`[DCExecutor] newSwap failed:`, error.message);
      }
    });

    // Forward newBlock events to strategy
    this.on('newBlock', (blockNumber) => {
      try {
        if (this.strategy.onNewBlock) {
          this.strategy.onNewBlock(blockNumber);
        }
      } catch (error) {
        console.error(`[DCExecutor] newBlock failed:`, error.message);
      }
    });

    // Start strategy timing
    if (this.strategy.startBinTick) {
      this.strategy.startBinTick();
    }
  }

  /**
   * Write the legend record to a logger (once per logger).
   * Maps combo indices to their (windowBlocks, signalBps) config.
   * @param {NdjsonLogger} logger
   * @private
   */
  _writeLegend(logger) {
    if (this._legendWrittenFor.has(logger)) return;
    const combos = [];
    let idx = 0;
    for (const w of this.dcWindowBlocks) {
      for (const bps of this.dcBpsValues) {
        combos.push({ idx, windowBlocks: w, signalBps: bps });
        idx++;
      }
    }
    logger.log({
      type: 'legend',
      timestamp: Math.floor(Date.now() / 1000),
      pool: this.poolAddress,
      chain: this.chain,
      combos,
    });
    this._legendWrittenFor.add(logger);
  }

  /**
   * Run the DC pipeline: sweep all (windowBlocks, BPS) combos.
   */
  async runDCPipeline() {
    try {
      this.cycleCount++;
      this.cleanDataManager.updateClean();
      const cleanData = this.cleanDataManager.getCleanData();

      if (!cleanData || cleanData.length < 2) {
        return;
      }

      const latestBlock = cleanData[cleanData.length - 1].blockNumber;
      console.log(`[DCExecutor] Cycle ${this.cycleCount} | block=${latestBlock} | ${cleanData.length} clean records`);

      const result = await this._sweepCombos({ logger: this.ndjsonLogger });

      console.log(
        `[DCExecutor] Cycle ${this.cycleCount} complete | ${result.triggeredCombos.length}/${result.totalCombos} positions changed | ` +
        `${result.cycleMs}ms | total records: ${this.totalRecordsLogged}`
      );
    } catch (err) {
      console.error('[DCExecutor] runDCPipeline failed:', err.message);
    }
  }

  /**
   * Sweep all (windowBlocks, BPS) combos in two phases and return structured results.
   *
   * Phase 1: Signal computation — evaluates each combo, collects triggered signal records.
   * Phase 2: Quote fetching — groups triggered combos by (swapDirection, amount),
   *          fetches once per group.
   *
   * @param {Object} [options]
   * @param {NdjsonLogger|null} [options.logger=null] - Logger to write records to (null = skip)
   * @returns {Promise<{ triggeredCombos: Object[], quoteGroups: Object[], totalCombos: number, cycleMs: number }>}
   */
  async _sweepCombos({ logger = null } = {}) {
    const cleanData = this.cleanDataManager.getCleanData();
    if (!cleanData || cleanData.length < 2) {
      return { allCombos: [], triggeredCombos: [], quoteGroups: [], ndjsonRecords: [], totalCombos: 0, cycleMs: 0 };
    }

    const latestBlock = cleanData[cleanData.length - 1].blockNumber;
    const cycleStart = Date.now();
    const allCombos = [];
    const triggeredCombos = [];
    const totalCombos = this.dcWindowBlocks.length * this.dcBpsValues.length;

    // ── Phase 1: Signal computation ──
    logMilestone('SIGNAL_SWEEP_START');

    for (const windowBlocks of this.dcWindowBlocks) {
      const cutoffBlock = latestBlock - windowBlocks;
      const startIdx = binarySearchBlockCutoff(cleanData, cutoffBlock);
      const slicedCleanData = cleanData.slice(startIdx);

      if (slicedCleanData.length < 2) {
        logMilestone('COMBO', { name: `w=${windowBlocks} | skipped (${slicedCleanData.length} records < 2)` });
        continue;
      }

      for (const bps of this.dcBpsValues) {
        try {
          const result = this._computeComboSignal(windowBlocks, bps, slicedCleanData, latestBlock);
          if (result) {
            allCombos.push(result.record);
            if (result.triggered) triggeredCombos.push(result.record);
          }
        } catch (err) {
          console.error(`[DCExecutor] Combo windowBlocks=${windowBlocks} bps=${bps} failed:`, err.message);
        }
      }
    }

    logMilestone('SIGNAL_SWEEP_END', { name: `${triggeredCombos.length}/${totalCombos} positions changed` });

    // ── Phase 2: Grouped quote fetching ──
    let quoteGroups = [];
    if (this.dcFetchQuotes && this.quoteCoordinator && this.dcQuoteAmount && triggeredCombos.length > 0) {
      quoteGroups = await this._fetchGroupedQuotes(triggeredCombos, latestBlock);
    }

    // ── Phase 3: NDJSON logging ──
    const ndjsonRecords = [];
    if (logger) {
      this._writeLegend(logger);

      for (const record of triggeredCombos) {
        const rec = { type: 'signal', ...record };
        logger.log(rec);
        ndjsonRecords.push(rec);
        this.totalRecordsLogged++;
      }

      for (const group of quoteGroups) {
        const rec = { type: 'quote', ...group };
        logger.log(rec);
        ndjsonRecords.push(rec);
      }
    }

    return { allCombos, triggeredCombos, quoteGroups, ndjsonRecords, totalCombos, cycleMs: Date.now() - cycleStart };
  }

  /**
   * Inject a synthetic swap at a BPS offset from the mean and run the DC pipeline.
   * Directly injects without waiting for a real block event.
   *
   * @param {number} bpsDiff - BPS offset from mean (positive = above, negative = below)
   * @returns {Promise<Object|null>} Injection results with cycleResult for timeline, or null if failed
   */
  async injectSignal(bpsDiff) {
    startCycle('DC_INJECT');

    this.cleanDataManager.updateClean();
    logMilestone('UPDATE_CLEAN');

    const cleanData = this.cleanDataManager.getCleanData();
    if (!cleanData || cleanData.length < 2) {
      const cycleResult = endCycle();
      return { bpsDiff, targetMidPrice: null, meanMidPrice: null, triggeredCombos: [], quoteGroups: [], totalCombos: 0, cycleMs: 0, cycleResult };
    }

    // BPS offset is relative to dcWindowBlocks[0]'s mean. A single injected price
    // can't be exactly +X BPS from multiple windows' means simultaneously.
    const latestBlockForRef = cleanData[cleanData.length - 1].blockNumber;
    const refWindow = this.dcWindowBlocks[0];
    const refCutoff = latestBlockForRef - refWindow;
    const refStartIdx = binarySearchBlockCutoff(cleanData, refCutoff);
    const refCleanData = cleanData.slice(refStartIdx);

    const comboConfig = { ...this.pairConfig, thresholdMethod: 'bps', signalBps: this.dcBpsValues[0] };
    const thresholdInfo = this.signalExecutor.getThresholdInfo(refCleanData, comboConfig, this.requireLido);
    const meanMidPrice = thresholdInfo?.meanMidPrice;
    if (!Number.isFinite(meanMidPrice) || meanMidPrice <= 0) {
      const cycleResult = endCycle();
      return { bpsDiff, targetMidPrice: null, meanMidPrice: null, triggeredCombos: [], quoteGroups: [], totalCombos: 0, cycleMs: 0, cycleResult };
    }

    const targetMidPrice = meanMidPrice * (1 + bpsDiff / 10000);
    logMilestone('INJECT_PRICE', { name: `target=${targetMidPrice.toFixed(8)} mean=${meanMidPrice.toFixed(8)} refWindow=${refWindow}` });

    // Convert midPrice -> sqrtPriceX96
    const sqrtPriceX96 = BigInt(Math.round(Math.sqrt(targetMidPrice) * (2 ** 96)));
    const tick = Math.floor(Math.log(targetMidPrice) / Math.log(1.0001));
    const lastSwap = this.dataStore.getSwaps().at(-1);
    const latestBlock = cleanData[cleanData.length - 1].blockNumber;

    const fakeSwap = {
      sqrtPriceX96: sqrtPriceX96.toString(),
      tick,
      blockNumber: latestBlock + 1,
      timestamp: Math.floor(Date.now() / 1000),
      sender: lastSwap?.sender ?? '0x0',
      recipient: lastSwap?.recipient ?? '0x0',
      amount0: '0',
      amount1: '0',
      liquidity: lastSwap?.liquidity ?? '0',
      dummy: true,
    };

    // Temporarily pause to prevent strategy.onSwap from triggering a spurious
    // dataReady → runDCPipeline cycle while we run _sweepCombos synchronously.
    const wasPaused = this.paused;
    this.paused = true;
    try {
      // Inject directly (skip event chain)
      const normalizedSwap = await this.dataStore.appendSwap(fakeSwap);
      if (this.strategy.onSwap) this.strategy.onSwap(normalizedSwap);
      // Advance the strategy's block cursor so updateClean() includes the injected block.
      // Without this, getCurrentUnitKey() returns the old latestBlock and the injected
      // swap at latestBlock+1 is filtered out by the (key > nowKey) range check.
      if (this.strategy.onNewBlock) this.strategy.onNewBlock(latestBlock + 1);
      logMilestone('SWAP_INJECTED');

      // Rebuild clean data so the injected swap is visible to _sweepCombos
      this.cleanDataManager.updateClean();
      logMilestone('UPDATE_CLEAN_POST_INJECT');

      // Write inject record first (before sweep) so NDJSON order is: inject → signals → quotes
      const totalCombos = this.dcWindowBlocks.length * this.dcBpsValues.length;
      const injectRecord = {
        type: 'inject',
        timestamp: Math.floor(Date.now() / 1000),
        blockNumber: latestBlock + 1,
        bpsDiff,
        targetMidPrice,
        meanMidPrice,
        pool: this.poolAddress,
        chain: this.chain,
        totalCombos,
      };
      this.injectLogger.log(injectRecord);

      // Run pipeline and log to inject-specific NDJSON file
      const results = await this._sweepCombos({ logger: this.injectLogger });
      results.ndjsonRecords.unshift(injectRecord);

      const cycleResult = endCycle();

      return {
        bpsDiff,
        targetMidPrice,
        meanMidPrice,
        cycleResult,
        ...results,
      };
    } finally {
      this.paused = wasPaused;
    }
  }

  /**
   * Compute signal for a single (windowBlocks, BPS) combination.
   * Signal-only: no quote fetching, no NDJSON writing.
   *
   * @param {number} windowBlocks - Window size in blocks
   * @param {number} bps - Signal BPS threshold
   * @param {Array} slicedCleanData - Clean data slice for this window
   * @param {number} blockNumber - Current block number
   * @returns {{ triggered: boolean, record: Object }|null} Result with triggered flag, or null if threshold computation fails
   * @private
   */
  _computeComboSignal(windowBlocks, bps, slicedCleanData, blockNumber) {
    const signalStart = Date.now();

    // Build config for this combo
    const comboConfig = {
      ...this.pairConfig,
      thresholdMethod: 'bps',
      signalBps: bps,
    };

    const result = this.signalExecutor.getThresholdInfo(slicedCleanData, comboConfig, this.requireLido);
    if (!result) return null;

    const signalComputeMs = Date.now() - signalStart;

    const { thresholds, currentValue, currentValuePercentile, computedSignal, relativePosition } = result;

    // BPS from mean
    if (thresholds.mu === 0) {
      throw new Error(`[DCExecutor] mu is zero for w=${windowBlocks} bps=${bps} — cannot compute bpsFromMean`);
    }
    const bpsFromMean = ((currentValue - thresholds.mu) / thresholds.mu) * 10000;

    // Check virtual position change
    const posResult = this.virtualPositionTracker.processSignal(
      windowBlocks, bps, computedSignal, blockNumber
    );

    const triggered = posResult.triggered;
    const swapDirection = actionToSwapDirection(posResult.action);

    if (triggered) {
      logMilestone('TRIGGERED', {
        name: `w=${windowBlocks} bps=${bps} ${computedSignal} ${posResult.previousPosition}→${posResult.newPosition}`,
      });

      console.log(
        `[DCExecutor]   ★ w=${windowBlocks} bps=${bps} | ${computedSignal} | ` +
        `${posResult.previousPosition}→${posResult.newPosition} | ` +
        `bps_from_mean=${bpsFromMean.toFixed(1)} | ${signalComputeMs}ms`
      );
    }

    const record = {
      timestamp: Math.floor(Date.now() / 1000),
      blockNumber,
      pool: this.poolAddress,
      chain: this.chain,
      windowBlocks,
      signalBps: bps,
      thresholdMethod: 'bps',
      signal: computedSignal,
      action: posResult.action,
      previousPosition: posResult.previousPosition,
      newPosition: posResult.newPosition,
      mu: thresholds.mu,
      sigma: thresholds.sigma,
      thresholdHigh: thresholds.thresholdHigh,
      thresholdLow: thresholds.thresholdLow,
      currentValue,
      currentMidPrice: thresholds.lastMidPrice,
      bpsFromMean,
      relativePosition,
      currentValuePercentile,
      signalComputeMs,
      swapDirection,
    };

    return { triggered, record };
  }

  /**
   * Fetch quotes grouped by (swapDirection, amount).
   * One fetch per unique group, avoiding duplicate requests for combos with the same direction.
   *
   * @param {Object[]} triggeredCombos - Array of triggered signal records
   * @param {number} blockNumber - Current block number
   * @returns {Promise<Object[]>} Array of quote group records
   * @private
   */
  async _fetchGroupedQuotes(triggeredCombos, blockNumber) {
    if (!this.token0Address || !this.token1Address) return [];

    // Group by (swapDirection, amount) — amount included for future flexibility
    const groups = new Map();
    for (const combo of triggeredCombos) {
      if (!combo.swapDirection) continue;
      const key = `${combo.swapDirection}|${this.dcQuoteAmount}`;
      if (!groups.has(key)) {
        groups.set(key, {
          swapDirection: combo.swapDirection,
          amount: this.dcQuoteAmount,
          combos: [],
        });
      }
      groups.get(key).combos.push(combo);
    }

    const quoteGroups = [];
    for (const [, group] of groups) {
      const comboDesc = formatComboList(group.combos);
      logMilestone('QUOTE_GROUP', { name: `${group.swapDirection} (${comboDesc})` });

      const fromToken = group.swapDirection === TradeDirection.TOKEN0_TO_TOKEN1
        ? this.token0Address
        : this.token1Address;
      const toToken = group.swapDirection === TradeDirection.TOKEN0_TO_TOKEN1
        ? this.token1Address
        : this.token0Address;

      try {
        const quoteStart = Date.now();
        const quoteResult = await this.quoteCoordinator.getQuotes({
          chain: this.chain,
          fromToken,
          toToken,
          amount: group.amount,
          blockNumber,
        });
        const quoteFetchMs = Date.now() - quoteStart;

        const quoteRecord = {
          timestamp: Math.floor(Date.now() / 1000),
          blockNumber,
          pool: this.poolAddress,
          chain: this.chain,
          swapDirection: group.swapDirection,
          amount: group.amount,
          triggeredBy: group.combos.map(c => ({ windowBlocks: c.windowBlocks, signalBps: c.signalBps })),
          quotes: null,
          quoteFetchMs,
        };

        if (quoteResult?.quotes) {
          quoteRecord.quotes = quoteResult.quotes.map(r => ({
            adapter: r.protocol,
            grossOutput: r.amountReturned.toString(),
            estimatedGas: r.estimatedGas.toString(),
            fetchDurationMs: r.fetchDurationMs ?? null,
          }));
          console.log(
            `[DCExecutor]     quotes (${group.swapDirection}): ` +
            `${quoteRecord.quotes.map(q => `${q.adapter}=${q.grossOutput}`).join(', ')} | ${quoteFetchMs}ms`
          );
        }

        logMilestone('QUOTE_DONE', { name: `${group.swapDirection}` });
        quoteGroups.push(quoteRecord);
      } catch (err) {
        console.error(`[DCExecutor] Quote fetch failed for ${group.swapDirection}:`, err.message);
        logMilestone('QUOTE_FETCH_FAIL', { name: `${group.swapDirection}: ${err.message}` });
        quoteGroups.push({
          timestamp: Math.floor(Date.now() / 1000),
          blockNumber,
          pool: this.poolAddress,
          chain: this.chain,
          swapDirection: group.swapDirection,
          amount: group.amount,
          triggeredBy: group.combos.map(c => ({ windowBlocks: c.windowBlocks, signalBps: c.signalBps })),
          quotes: null,
          quoteError: err.message,
        });
      }
    }

    return quoteGroups;
  }

  /**
   * Initialize Lido fetching.
   * @private
   */
  async _initLidoFetching() {
    if (!this.requireLido || !this.lidoFetcher) return;
    try {
      if (!this.lidoFetcher.isInitialized()) {
        await this.lidoFetcher.initialize();
      }
      const record = await this.lidoFetcher.fetchCurrent();
      await this.dataStore.appendLido(record);
      this.lidoFetcher.startPolling(async (rec) => {
        try { await this.dataStore.appendLido(rec); }
        catch (err) { console.error('[DCExecutor] Lido append failed:', err.message); }
      });
    } catch (err) {
      console.error('[DCExecutor] initLidoFetching failed:', err.message);
      throw err;
    }
  }

  /**
   * Run a single sweep cycle with profiling (REPL `signal run` for DC).
   * Does NOT log to NDJSON. Returns structured results with cycleResult for timeline.
   *
   * @returns {Promise<Object>} Sweep results with cycleResult
   */
  async runSweep() {
    startCycle('DC_SWEEP');
    this.cleanDataManager.updateClean();
    logMilestone('UPDATE_CLEAN');

    const cleanData = this.cleanDataManager.getCleanData();
    if (!cleanData || cleanData.length < 2) {
      const cycleResult = endCycle();
      return { triggeredCombos: [], quoteGroups: [], totalCombos: 0, cycleMs: 0, cycleResult };
    }

    const results = await this._sweepCombos();
    const cycleResult = endCycle();

    return { ...results, cycleResult };
  }

  /**
   * Get threshold info for a specific combo (REPL convenience).
   * @param {number} windowBlocks
   * @param {number} bps
   * @returns {Object|null}
   */
  getThresholdInfo(windowBlocks, bps) {
    this.cleanDataManager.updateClean();
    const cleanData = this.cleanDataManager.getCleanData();
    if (!cleanData || cleanData.length < 2) return null;

    const latestBlock = cleanData[cleanData.length - 1].blockNumber;
    const cutoffBlock = latestBlock - windowBlocks;
    const startIdx = binarySearchBlockCutoff(cleanData, cutoffBlock);
    const slicedCleanData = cleanData.slice(startIdx);

    const comboConfig = {
      ...this.pairConfig,
      thresholdMethod: 'bps',
      signalBps: bps,
    };
    return this.signalExecutor.getThresholdInfo(slicedCleanData, comboConfig, this.requireLido);
  }


  /** Pause automatic pipeline cycles. */
  pause() {
    if (!this.paused) {
      this.paused = true;
      console.log('[DCExecutor] Paused');
    }
  }

  /** Resume automatic pipeline cycles. */
  resume() {
    if (this.paused) {
      this.paused = false;
      console.log('[DCExecutor] Resumed');
    }
  }

  /** @returns {boolean} */
  isPaused() {
    return this.paused;
  }

  /** Get clean data (convenience). */
  getCleanData() {
    return this.cleanDataManager.getCleanData();
  }

  /** Stop all background processes. */
  stop() {
    if (this.strategy.stopBinTick) this.strategy.stopBinTick();
    if (this.strategy.stop) this.strategy.stop();
    if (this.lidoFetcher) this.lidoFetcher.stopPolling();
  }

  /** Flush pending NDJSON writes (for clean shutdown). */
  async flush() {
    await this.ndjsonLogger.flush();
    await this.injectLogger.flush();
  }
}
