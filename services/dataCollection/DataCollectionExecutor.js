/**
 * DataCollectionExecutor
 *
 * Orchestrates the data collection pipeline for a single pair:
 * - Listens to strategy 'dataReady' events (same as production Executor)
 * - Sweeps over (windowBlocks, BPS) combinations for signal computation
 * - Schedules quote entries (offsets 0..K-1) for triggered combos
 * - Fires ready quotes in parallel (fire-and-forget in live mode, await in inject)
 * - Tracks virtual positions to only log on position changes
 * - Writes NDJSON records: legend (once), signal (per trigger), quote (per direction×amount×offset)
 *
 * Unified flow for both live and inject modes:
 *   1. Compute signals (_sweepCombos)
 *   2. Schedule quote entries (_scheduleQuoteEntries) — offsets 0..K-1
 *   3. Fire quotes (fire-and-forget) — NDJSON logged when quotes return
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

/** Helper: get last blockNumber from CleanDataArray or plain array */
function lastBlockNumber(cleanData) {
  if (cleanData.blockNumbers) return cleanData.blockNumbers[cleanData.length - 1];
  return cleanData[cleanData.length - 1]?.blockNumber;
}
/** Helper: get last midPrice from CleanDataArray or plain array */
function lastMidPrice(cleanData) {
  if (cleanData.midPrices) return cleanData.midPrices[cleanData.length - 1];
  return cleanData[cleanData.length - 1]?.lastMidPrice;
}
/** Helper: binary search on CleanDataArray or plain array */
function searchBlock(cleanData, cutoffBlock) {
  if (cleanData.blockNumbers) {
    const blocks = cleanData.blockNumbers;
    let lo = 0, hi = cleanData.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (blocks[mid] < cutoffBlock) lo = mid + 1; else hi = mid; }
    return lo;
  }
  let lo = 0, hi = cleanData.length;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (cleanData[mid].blockNumber < cutoffBlock) lo = mid + 1; else hi = mid; }
  return lo;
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
   * @param {string[]} [config.dcQuoteAmountsToken0=[]] - Quote amounts (wei) when token0 is INPUT
   * @param {string[]} [config.dcQuoteAmountsToken1=[]] - Quote amounts (wei) when token1 is INPUT
   * @param {string[]} [config.dcDisplayAmountsToken0=[]] - Human-readable amounts for token0 INPUT (for labels)
   * @param {string[]} [config.dcDisplayAmountsToken1=[]] - Human-readable amounts for token1 INPUT (for labels)
   * @param {number} [config.dcQuoteBlocksDefault=1] - Default blocks to quote per signal
   * @param {string|null} [config.dcQuoteBlocksOverrides=null] - Compact map "windowBlocks:bps=numBlocks,..."
   * @param {string} config.chain - Chain name
   * @param {string} config.poolAddress - Pool address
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
    this.dcQuoteAmountsToken0 = config.dcQuoteAmountsToken0 ?? [];
    this.dcQuoteAmountsToken1 = config.dcQuoteAmountsToken1 ?? [];
    this.dcDisplayAmountsToken0 = config.dcDisplayAmountsToken0 ?? this.dcQuoteAmountsToken0;
    this.dcDisplayAmountsToken1 = config.dcDisplayAmountsToken1 ?? this.dcQuoteAmountsToken1;
    this.chain = config.chain;
    this.poolAddress = config.poolAddress;
    this.queueName = String(config.queueName ?? 'dc-runSignal');
    this.token0Address = config.token0Address ?? null;
    this.token1Address = config.token1Address ?? null;
    this.pairConfig = config.pairConfig;
    this.pairIndex = config.pairIndex ?? null;

    // Multi-block quote delay
    this.dcQuoteBlocksDefault = config.dcQuoteBlocksDefault ?? 1;
    this._pendingQuoteBlocks = [];

    // Build dcQuoteBlocksMap from default + overrides
    this.dcQuoteBlocksMap = new Map();
    for (const w of this.dcWindowBlocks) {
      for (const bps of this.dcBpsValues) {
        this.dcQuoteBlocksMap.set(`${w}|${bps}`, this.dcQuoteBlocksDefault);
      }
    }
    if (config.dcQuoteBlocksOverrides) {
      for (const entry of config.dcQuoteBlocksOverrides.split(',')) {
        const [comboKey, numStr] = entry.trim().split('=');
        const [wStr, bpsStr] = comboKey.split(':');
        const key = `${Number(wStr)}|${Number(bpsStr)}`;
        this.dcQuoteBlocksMap.set(key, Number(numStr));
      }
    }

    // In-threshold sample config
    this._dcSamplePeriodBlocks = config.dcSamplePeriodBlocks ?? 75;

    // Threshold entry state: previous |bpsFromMean| per (windowBlocks, signalBps)
    // Defaults to 0 on first access so first-cycle crossings are detected
    this._prevAbsBps = new Map();

    // In-threshold sample state: last block that fired a sample per windowBlocks
    this._lastSampleBlock = new Map();

    // Global lowest BPS from dcBpsValues (zone gate for in-threshold sampling)
    this._lowestBps = Math.min(...this.dcBpsValues);

    this.paused = config.manualSignal ?? false;
    this.cycleCount = 0;
    this.swapSubscription = null;
    this._legendWrittenFor = new Set(); // Track which loggers have had legend written

    // Separate NDJSON logger for inject results: foo.ndjson → foo_test.ndjson
    // If main path already ends in _test, reuse it (test runs already write to _test file)
    const mainPath = this.ndjsonLogger.outputPath;
    const ext = path.extname(mainPath);
    const baseName = mainPath.slice(0, -ext.length);
    const testPath = baseName.endsWith('_test') ? mainPath : baseName + '_test' + ext;
    this.injectLogger = new NdjsonLogger(testPath);

    // Generic rate fetcher (optional, used for detrending yield-bearing tokens)
    this.rateFetcher = config.rateFetcher ?? null;
    this.detrendSymbols = config.detrendSymbols ?? { token0: null, token1: null };
    this.requireDetrend = !!(this.detrendSymbols.token0 || this.detrendSymbols.token1);

    this.ready = null;

    // Initialize serial queue with per-queue debounce (avoids clobbering trade pair's debounce)
    const debounceSecs = this.strategy.recommendedDebounceSecs ?? DEFAULT_DEBOUNCE_SECS;
    initSerialQueue({ minGapSecs: debounceSecs, name: this.queueName });

    console.log(
      `[DCExecutor] Initializing: pool=${this.poolAddress}, ` +
      `windowBlocks=[${this.dcWindowBlocks}], bps=[${this.dcBpsValues}], ` +
      `fetchQuotes=${this.dcFetchQuotes}, ` +
      `detrend=${this.requireDetrend ? `token0=${this.detrendSymbols.token0}, token1=${this.detrendSymbols.token1}` : 'none'}, ` +
      `debounce=${debounceSecs}s${this.paused ? ', paused=true (use \'resume\' to start)' : ''}`
    );

    // Initialize rate fetching if required
    if (this.requireDetrend && this.rateFetcher) {
      this.ready = this._initRateFetching();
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

    // Forward newBlock events to strategy + fire armed injects + fire delayed quotes
    this.on('newBlock', async (blockNumber) => {
      try {
        // Check for armed inject trigger (from command file's armOnly mode)
        if (this.injectedSignal?.armed) {
          // Reject stale injects (>60s since arm)
          if (Date.now() - this.injectedSignal.armedAt > 60000) {
            console.warn('[DCExecutor] Dropping stale armed inject (>60s old)');
            this.injectedSignal = null;
          } else {
            this.injectedSignal.armed = false;
            const { sqrtPriceX96, tick, midPrice, bpsDiff, targetMidPrice, meanMidPrice } = this.injectedSignal;
            this.injectedSignal = null;

            // Pause to prevent concurrent runDCPipeline from dataReady
            const wasPaused = this.paused;
            this.paused = true;
            try {
              const lastSwap = this.dataStore.getSwaps().at(-1);
              const fakeSwap = {
                sqrtPriceX96: sqrtPriceX96.toString(),
                tick,
                blockNumber,
                timestamp: Math.floor(Date.now() / 1000),
                sender: lastSwap?.sender ?? '0x0',
                recipient: lastSwap?.recipient ?? '0x0',
                amount0: '0',
                amount1: '0',
                liquidity: lastSwap?.liquidity ?? '0',
                dummy: true,
                ...(midPrice != null && { midPrice }),
              };
              const normalized = await this.dataStore.appendSwap(fakeSwap);
              if (this.strategy.onSwap) this.strategy.onSwap(normalized);
              // Advance strategy's block cursor so updateClean() includes the injected block
              if (this.strategy.onNewBlock) this.strategy.onNewBlock(blockNumber);

              this.cleanDataManager.updateClean();

              // // For detrended pairs, rewrite the injected block's midPrice so the
              // // detrended value lands exactly at bpsDiff from the detrended mean.
              // // The arm phase used a rate from getThresholdInfo to reverse-detrend,
              // // but updateClean may assign a slightly different rate to the injected
              // // block (yield accrual between rate samples). Recompute the detrended
              // // mean from the sweep's window, then set midPrice = target * rate0 / rate1.
              // if (this.requireDetrend) {
              //   const cd = this.cleanDataManager.getCleanData();
              //   const lastIdx = cd.length - 1;
              //   if (lastIdx >= 0 && cd.blockNumbers[lastIdx] === blockNumber) {
              //     const r0 = cd.rate0[lastIdx];
              //     const r1 = cd.rate1[lastIdx];
              //     if (r0 > 0 && r1 > 0) {
              //       const refWindow = this.dcWindowBlocks[0];
              //       const cutoff = blockNumber - refWindow;
              //       const startIdx = searchBlock(cd, cutoff);
              //       let sum = 0, count = 0;
              //       for (let j = startIdx; j < lastIdx; j++) {
              //         if (cd.midPrices[j] > 0 && cd.rate0[j] > 0) {
              //           sum += cd.midPrices[j] * cd.rate1[j] / cd.rate0[j];
              //           count++;
              //         }
              //       }
              //       if (count > 0) {
              //         const mu = sum / count;
              //         cd.midPrices[lastIdx] = mu * (1 + bpsDiff / 10000) * r0 / r1;
              //       }
              //     }
              //   }
              // }

              // Write inject record
              const totalCombos = this.dcWindowBlocks.length * this.dcBpsValues.length;
              const injectRecord = {
                type: 'inject', timestamp: Math.floor(Date.now() / 1000),
                blockNumber, bpsDiff, targetMidPrice, meanMidPrice,
                pool: this.poolAddress, chain: this.chain, totalCombos,
              };
              this.injectLogger?.log(injectRecord);

              // Sweep + schedule + detect (reuse existing helpers)
              const results = await this._sweepCombos({ logger: this.injectLogger });
              this._scheduleQuoteEntries(results.triggeredCombos, blockNumber, this.injectLogger);
              const entries = this._detectThresholdEntries(results.allCombos);
              if (entries.length > 0) {
                this._scheduleQuoteEntries(entries, blockNumber, this.injectLogger, { quoteType: 'threshold_entry' });
                for (const rec of entries) { this.injectLogger?.log({ type: 'threshold_entry', ...rec }); this.totalRecordsLogged++; }
              }
              const samples = this._detectInThresholdSamples(results.allCombos, blockNumber);
              if (samples.length > 0) {
                this._scheduleQuoteEntries(samples, blockNumber, this.injectLogger, { quoteType: 'in_threshold', numBlocksOverride: 1 });
                for (const rec of samples) { this.injectLogger?.log({ type: 'in_threshold', ...rec }); this.totalRecordsLogged++; }
              }

              console.log(`[DCExecutor] Block-triggered inject at block ${blockNumber}: ${bpsDiff > 0 ? '+' : ''}${bpsDiff} BPS, ${results.triggeredCombos.length} combos triggered`);
            } finally {
              this.paused = wasPaused;
            }
          }
        }

        if (this.strategy.onNewBlock) {
          this.strategy.onNewBlock(blockNumber);
        }
        // Fire-and-forget: ready quotes are removed from queue before firing,
        // so concurrent calls from rapid blocks won't double-process.
        this._fireReadyQuotes(blockNumber).catch(err => {
          console.error('[DCExecutor] Delayed quote fire failed:', err.message);
        });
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
      dcQuoteAmountsToken0: this.dcQuoteAmountsToken0,
      dcQuoteAmountsToken1: this.dcQuoteAmountsToken1,
      dcQuoteBlocksDefault: this.dcQuoteBlocksDefault,
    });
    this._legendWrittenFor.add(logger);
  }

  /**
   * Get (fromToken, toToken) for a swap direction.
   * @param {string} swapDirection - TradeDirection value
   * @returns {{ fromToken: string, toToken: string }}
   * @private
   */
  _getTokenPair(swapDirection) {
    const isT0toT1 = swapDirection === TradeDirection.TOKEN0_TO_TOKEN1;
    return {
      fromToken: isT0toT1 ? this.token0Address : this.token1Address,
      toToken: isT0toT1 ? this.token1Address : this.token0Address,
    };
  }

  /**
   * Get the configured quote amounts array (wei) for a swap direction.
   * @param {string} swapDirection - TradeDirection value
   * @returns {string[]}
   * @private
   */
  _getAmountsForDirection(swapDirection) {
    return swapDirection === TradeDirection.TOKEN0_TO_TOKEN1
      ? this.dcQuoteAmountsToken0
      : this.dcQuoteAmountsToken1;
  }

  /**
   * Get the human-readable display amount for a (direction, wei amount) pair.
   * Falls back to the wei amount if no display amounts are configured.
   * @param {string} swapDirection - TradeDirection value
   * @param {string} weiAmount - Wei amount string
   * @returns {string}
   * @private
   */
  _getDisplayAmount(swapDirection, weiAmount) {
    const weiAmounts = this._getAmountsForDirection(swapDirection);
    const displayAmounts = swapDirection === TradeDirection.TOKEN0_TO_TOKEN1
      ? this.dcDisplayAmountsToken0
      : this.dcDisplayAmountsToken1;
    const idx = weiAmounts.indexOf(weiAmount);
    return (idx >= 0 && displayAmounts[idx]) ? displayAmounts[idx] : weiAmount;
  }

  /**
   * Build a short label for cycle event annotation.
   * @param {number} blockNumber - Block number
   * @param {string} swapDirection - TradeDirection value
   * @param {string} weiAmount - Wei amount string
   * @param {number|null} [blockOffset=null] - Block offset from signal (for delayed quotes)
   * @returns {string} e.g. "blk=1000 T0→T1 0.0001" or "blk=1000+3 T1→T0 0.1"
   * @private
   */
  _buildQuoteLabel(blockNumber, swapDirection, weiAmount, blockOffset = null) {
    const dir = swapDirection === TradeDirection.TOKEN0_TO_TOKEN1 ? 'T0→T1' : 'T1→T0';
    const displayAmt = this._getDisplayAmount(swapDirection, weiAmount);
    const blkStr = blockOffset != null && blockOffset > 0 ? `blk=${blockNumber}+${blockOffset}` : `blk=${blockNumber}`;
    return `${blkStr} ${dir} ${displayAmt}`;
  }

  /**
   * Build a uniform quote record shape. Error and success paths both produce the same fields.
   * @param {Object} base - Base fields (blockNumber, signalBlock, blockOffset, swapDirection, amount, triggeredBy)
   * @param {Object|null} quoteResult - Result from quoteCoordinator (null on error)
   * @param {number|null} quoteFetchMs - Fetch duration (null on error)
   * @param {number|null} currentMidPrice - Current mid price (null if unavailable)
   * @param {string|null} quoteError - Error message (null on success)
   * @returns {Object}
   * @private
   */
  _buildQuoteRecord(base, quoteResult, quoteFetchMs, currentMidPrice, quoteError) {
    const displayAmount = this._getDisplayAmount(base.swapDirection, base.amount);
    const record = {
      timestamp: Math.floor(Date.now() / 1000),
      blockNumber: base.blockNumber,
      signalBlock: base.signalBlock ?? null,
      blockOffset: base.blockOffset ?? null,
      pool: this.poolAddress,
      chain: this.chain,
      swapDirection: base.swapDirection,
      amount: base.amount,
      displayAmount,
      currentMidPrice: currentMidPrice ?? null,
      triggeredBy: base.triggeredBy,
      quotes: null,
      quoteFetchMs: quoteFetchMs ?? null,
      quoteError: quoteError ?? null,
    };
    if (quoteResult?.quotes) {
      record.quotes = quoteResult.quotes.map(r => ({
        adapter: r.protocol,
        grossOutput: r.amountReturned.toString(),
        estimatedGas: r.estimatedGas.toString(),
        fetchDurationMs: r.fetchDurationMs ?? null,
        ...(r.usedIp && { ip: r.usedIp }),
        routeData: r.quote?.routeData ?? null,
      }));
    }
    if (quoteResult?.failedAdapters && quoteResult.failedAdapters.length > 0) {
      record.failedAdapters = quoteResult.failedAdapters;
    }
    return record;
  }

  /**
   * Run the DC pipeline: sweep all (windowBlocks, BPS) combos, schedule + fire quotes.
   */
  async runDCPipeline() {
    try {
      this.cycleCount++;
      this.cleanDataManager.updateClean();
      const cleanData = this.cleanDataManager.getCleanData();

      if (!cleanData || cleanData.length < 2) {
        return;
      }

      const latestBlock = lastBlockNumber(cleanData);
      console.log(`[DCExecutor] Cycle ${this.cycleCount} | block=${latestBlock} | ${cleanData.length} clean records`);

      const result = await this._sweepCombos({ logger: this.ndjsonLogger });

      // Schedule quote entries for triggered combos (offsets 0..K-1)
      this._scheduleQuoteEntries(result.triggeredCombos, latestBlock, this.ndjsonLogger);

      // Detect threshold entries
      const entries = this._detectThresholdEntries(result.allCombos);
      if (entries.length > 0) {
        this._scheduleQuoteEntries(entries, latestBlock, this.ndjsonLogger, {
          quoteType: 'threshold_entry',
        });
        for (const rec of entries) {
          this.ndjsonLogger?.log({ type: 'threshold_entry', ...rec });
          this.totalRecordsLogged++;
        }
      }

      // Detect in-threshold samples
      const samples = this._detectInThresholdSamples(result.allCombos, latestBlock);
      if (samples.length > 0) {
        this._scheduleQuoteEntries(samples, latestBlock, this.ndjsonLogger, {
          quoteType: 'in_threshold',
          numBlocksOverride: 1,
        });
        for (const rec of samples) {
          this.ndjsonLogger?.log({ type: 'in_threshold', ...rec });
          this.totalRecordsLogged++;
        }
      }

      // Fire ready quotes (fire-and-forget — don't block pipeline)
      this._fireReadyQuotes(latestBlock).catch(err => {
        console.error('[DCExecutor] Quote fire failed:', err.message);
      });

      console.log(
        `[DCExecutor] Cycle ${this.cycleCount} complete | ${result.triggeredCombos.length}/${result.totalCombos} positions changed | ` +
        `${entries.length} threshold entries | ${samples.length} in-threshold samples | ` +
        `${result.cycleMs}ms | total records: ${this.totalRecordsLogged}`
      );
    } catch (err) {
      console.error('[DCExecutor] runDCPipeline failed:', err.message);
    }
  }

  /**
   * Sweep all (windowBlocks, BPS) combos: signal computation only.
   * Quote scheduling and firing are handled separately by the caller.
   *
   * @param {Object} [options]
   * @param {NdjsonLogger|null} [options.logger=null] - Logger to write signal records to (null = skip)
   * @returns {Promise<{ triggeredCombos: Object[], totalCombos: number, cycleMs: number }>}
   */
  async _sweepCombos({ logger = null } = {}) {
    const cleanData = this.cleanDataManager.getCleanData();
    if (!cleanData || cleanData.length < 2) {
      return { allCombos: [], triggeredCombos: [], ndjsonRecords: [], totalCombos: 0, cycleMs: 0 };
    }

    const latestBlock = lastBlockNumber(cleanData);
    const cycleStart = Date.now();
    const allCombos = [];
    const triggeredCombos = [];
    const totalCombos = this.dcWindowBlocks.length * this.dcBpsValues.length;

    // ── Signal computation ──
    logMilestone('SIGNAL_SWEEP_START');

    // Try multi-window path: single WASM call for all windows (one pass over data)
    const comboConfig = { ...this.pairConfig, thresholdMethod: 'bps', detrend: this.pairConfig.detrendSymbols };
    const multiWindowResults = this.signalExecutor.meanStrategy?.computeThresholdsBatchMultiWindow?.(
      cleanData, comboConfig, this.dcWindowBlocks, this.dcBpsValues, latestBlock
    );

    if (multiWindowResults) {
      // Fast path: all windows computed in one WASM pass
      const batchStart = Date.now();
      for (let w = 0; w < this.dcWindowBlocks.length; w++) {
        const windowResults = multiWindowResults[w];
        for (let i = 0; i < this.dcBpsValues.length; i++) {
          try {
            const flat = windowResults[i];
            if (!flat || flat.mu === null || typeof flat.currentValue !== 'number') continue;

            const computedSignal = this.signalExecutor.stateMachine.determineSignal(
              flat.thresholdHigh, flat.thresholdLow, flat.mu, flat.currentValue
            );

            const distanceFromMean = flat.currentValue - flat.mu;
            const rangeHigh = flat.thresholdHigh - flat.mu;
            const rangeLow = flat.mu - flat.thresholdLow;
            const relativePosition = distanceFromMean >= 0
              ? (rangeHigh > 0 ? (distanceFromMean / rangeHigh) * 100 : 0)
              : (rangeLow > 0 ? (distanceFromMean / rangeLow) * 100 : 0);

            const wrapped = {
              thresholds: {
                mu: flat.mu,
                sigma: flat.sigma,
                thresholdHigh: flat.thresholdHigh,
                thresholdLow: flat.thresholdLow,
                lastMidPrice: flat.lastMidPrice,
              },
              currentValue: flat.currentValue,
              currentValuePercentile: flat.currentValuePercentile,
              computedSignal,
              relativePosition,
            };

            const result = this._processComboResult(
              this.dcWindowBlocks[w], this.dcBpsValues[i], wrapped, latestBlock, batchStart
            );
            if (result) {
              allCombos.push(result.record);
              if (result.triggered) triggeredCombos.push(result.record);
            }
          } catch (err) {
            console.error(`[DCExecutor] Combo windowBlocks=${this.dcWindowBlocks[w]} bps=${this.dcBpsValues[i]} failed:`, err.message);
          }
        }
      }
    } else {
      // Fallback: per-window batch (original path)
      for (const windowBlocks of this.dcWindowBlocks) {
        const cutoffBlock = latestBlock - windowBlocks;
        const startIdx = searchBlock(cleanData, cutoffBlock);
        const slicedCleanData = cleanData.slice(startIdx);

        if (slicedCleanData.length < 2) {
          logMilestone('COMBO', { name: `w=${windowBlocks} | skipped (${slicedCleanData.length} records < 2)` });
          continue;
        }

        const batchStart = Date.now();
        const batchResults = this.signalExecutor.getThresholdInfoBatch(
          slicedCleanData, comboConfig, this.dcBpsValues
        );

        if (!batchResults) {
          logMilestone('COMBO', { name: `w=${windowBlocks} | batch threshold computation failed` });
          continue;
        }

        for (let i = 0; i < this.dcBpsValues.length; i++) {
          try {
            const result = this._processComboResult(
              windowBlocks, this.dcBpsValues[i], batchResults[i], latestBlock, batchStart
            );
            if (result) {
              allCombos.push(result.record);
              if (result.triggered) triggeredCombos.push(result.record);
            }
          } catch (err) {
            console.error(`[DCExecutor] Combo windowBlocks=${windowBlocks} bps=${this.dcBpsValues[i]} failed:`, err.message);
          }
        }
      }
    }

    logMilestone('SIGNAL_SWEEP_END', { name: `${triggeredCombos.length}/${totalCombos} positions changed` });

    // ── NDJSON signal logging ──
    const ndjsonRecords = [];
    if (logger) {
      this._writeLegend(logger);

      for (const record of triggeredCombos) {
        const rec = { type: 'signal', ...record };
        logger.log(rec);
        ndjsonRecords.push(rec);
        this.totalRecordsLogged++;
      }
    }

    return { allCombos, triggeredCombos, ndjsonRecords, totalCombos, cycleMs: Date.now() - cycleStart };
  }

  /**
   * Inject a synthetic swap at a BPS offset from the mean and run the DC pipeline.
   * Uses the same unified flow as live mode: _sweepCombos → _scheduleQuoteEntries → fire.
   * All quote offsets (0..K-1) fire in parallel with a timeout.
   *
   * @param {number} bpsDiff - BPS offset from mean (positive = above, negative = below)
   * @param {Object} [opts={}] - Options
   * @param {boolean} [opts.armOnly=false] - If true, arm for next-block trigger (command file mode).
   *   If false (default), execute immediately (interactive REPL mode).
   * @returns {Promise<Object|null>|Object|null} Injection results, or arm info if armOnly
   */
  injectSignal(bpsDiff, { armOnly = false } = {}) {
    if (armOnly) return this._armInjectSignal(bpsDiff);
    return this._executeInjectSignal(bpsDiff);
  }

  /**
   * ARM mode: compute target price and store for next-block trigger.
   * Synchronous — returns immediately. Trigger fires in onNewBlock handler.
   * @private
   */
  _armInjectSignal(bpsDiff) {
    if (this.injectedSignal?.armed) {
      console.warn('[DCExecutor] Previous inject still armed — overwriting');
    }

    try {
      this.cleanDataManager.updateClean();
    } catch (err) {
      console.warn(`[DCExecutor] updateClean failed in armInject: ${err.message}`);
      return null;
    }

    const cleanData = this.cleanDataManager.getCleanData();
    if (!cleanData || cleanData.length < 2) return null;

    const latestBlockForRef = lastBlockNumber(cleanData);
    const refWindow = this.dcWindowBlocks[0];
    const refCutoff = latestBlockForRef - refWindow;
    const refStartIdx = searchBlock(cleanData,refCutoff);
    const refCleanData = cleanData.slice(refStartIdx);

    const comboConfig = { ...this.pairConfig, thresholdMethod: 'bps', signalBps: this.dcBpsValues[0] };
    const thresholdInfo = this.signalExecutor.getThresholdInfo(refCleanData, comboConfig);
    const meanMidPrice = thresholdInfo?.meanMidPrice;
    if (!Number.isFinite(meanMidPrice) || meanMidPrice <= 0) return null;

    const targetMidPrice = meanMidPrice * (1 + bpsDiff / 10000);

    // Convert midPrice -> sqrtPriceX96 and tick
    const sqrtPriceX96 = BigInt(Math.round(Math.sqrt(targetMidPrice) * (2 ** 96)));
    const tick = Math.floor(Math.log(targetMidPrice) / Math.log(1.0001));

    // Determine expected signal for logging
    const mu = thresholdInfo.thresholds?.mu;
    const high = thresholdInfo.thresholds?.thresholdHigh;
    const low = thresholdInfo.thresholds?.thresholdLow;
    const tv = mu * (1 + bpsDiff / 10000);
    let expectedSignal;
    if (tv >= high) expectedSignal = 'TOKEN1_BUY';
    else if (tv >= mu) expectedSignal = 'TOKEN0_MEAN_REVERT';
    else if (tv > low) expectedSignal = 'TOKEN1_MEAN_REVERT';
    else expectedSignal = 'TOKEN0_BUY';

    // Check if pool uses midPrice directly (non-Uniswap adapters)
    const lastSwap = this.dataStore.getSwaps().at(-1);
    const usesMidPrice = lastSwap?.midPrice != null && (!lastSwap?.sqrtPriceX96 || lastSwap.sqrtPriceX96 === '0');
    const midPrice = usesMidPrice ? targetMidPrice : null;

    this.injectedSignal = {
      bpsDiff, sqrtPriceX96, tick, targetMidPrice, meanMidPrice, midPrice,
      armed: true, armedAt: Date.now(),
    };

    return { bpsDiff, targetMidPrice, meanMidPrice, expectedSignal };
  }

  /**
   * IMMEDIATE mode: execute inject synchronously (interactive REPL).
   * Original async behavior — creates fake swap, sweeps, fires quotes immediately.
   * @private
   */
  async _executeInjectSignal(bpsDiff) {
    startCycle('DC_INJECT');

    try {
      this.cleanDataManager.updateClean();
    } catch (err) {
      console.warn(`[DCExecutor] updateClean failed in injectSignal: ${err.message}`);
      const cycleResult = endCycle();
      const earlyResult = { bpsDiff, targetMidPrice: null, meanMidPrice: null, triggeredCombos: [], quoteGroups: [], totalCombos: 0, cycleMs: 0, cycleResult };
      this.emit('injectedSignalComplete', earlyResult);
      return earlyResult;
    }
    logMilestone('UPDATE_CLEAN');

    const cleanData = this.cleanDataManager.getCleanData();
    if (!cleanData || cleanData.length < 2) {
      const cycleResult = endCycle();
      const earlyResult = { bpsDiff, targetMidPrice: null, meanMidPrice: null, triggeredCombos: [], quoteGroups: [], totalCombos: 0, cycleMs: 0, cycleResult };
      this.emit('injectedSignalComplete', earlyResult);
      return earlyResult;
    }

    // BPS offset is relative to dcWindowBlocks[0]'s mean. A single injected price
    // can't be exactly +X BPS from multiple windows' means simultaneously.
    const latestBlockForRef = lastBlockNumber(cleanData);
    const refWindow = this.dcWindowBlocks[0];
    const refCutoff = latestBlockForRef - refWindow;
    const refStartIdx = searchBlock(cleanData,refCutoff);
    const refCleanData = cleanData.slice(refStartIdx);

    const comboConfig = { ...this.pairConfig, thresholdMethod: 'bps', signalBps: this.dcBpsValues[0] };
    const thresholdInfo = this.signalExecutor.getThresholdInfo(refCleanData, comboConfig);
    const meanMidPrice = thresholdInfo?.meanMidPrice;
    if (!Number.isFinite(meanMidPrice) || meanMidPrice <= 0) {
      const cycleResult = endCycle();
      const earlyResult = { bpsDiff, targetMidPrice: null, meanMidPrice: null, triggeredCombos: [], quoteGroups: [], totalCombos: 0, cycleMs: 0, cycleResult };
      this.emit('injectedSignalComplete', earlyResult);
      return earlyResult;
    }

    const targetMidPrice = meanMidPrice * (1 + bpsDiff / 10000);
    logMilestone('INJECT_PRICE', { name: `target=${targetMidPrice.toFixed(8)} mean=${meanMidPrice.toFixed(8)} refWindow=${refWindow}` });

    // Convert midPrice -> sqrtPriceX96
    const sqrtPriceX96 = BigInt(Math.round(Math.sqrt(targetMidPrice) * (2 ** 96)));
    const tick = Math.floor(Math.log(targetMidPrice) / Math.log(1.0001));
    const lastSwap = this.dataStore.getSwaps().at(-1);
    const latestBlock = lastBlockNumber(cleanData);

    // Detect non-Uniswap pools that use midPrice directly (Curve, Fluid, Aerodrome)
    const usesMidPrice = lastSwap?.midPrice != null && (!lastSwap?.sqrtPriceX96 || lastSwap.sqrtPriceX96 === '0');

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
      ...(usesMidPrice && { midPrice: targetMidPrice }),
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

      // Phase 1: Signal computation (same as live mode)
      const results = await this._sweepCombos({ logger: this.injectLogger });
      results.ndjsonRecords.unshift(injectRecord);

      // Phase 2: Schedule quote entries (offsets 0..K-1, same as live mode)
      // Use latestBlock + 1 directly (the injected block) rather than re-querying cleanData
      const signalBlock = latestBlock + 1;
      this._scheduleQuoteEntries(results.triggeredCombos, signalBlock, this.injectLogger);

      // Phase 2b: Detect threshold entries (same as runDCPipeline)
      const entries = this._detectThresholdEntries(results.allCombos);
      if (entries.length > 0) {
        this._scheduleQuoteEntries(entries, signalBlock, this.injectLogger, {
          quoteType: 'threshold_entry',
        });
        for (const rec of entries) {
          this.injectLogger?.log({ type: 'threshold_entry', ...rec });
          this.totalRecordsLogged++;
        }
      }

      // Phase 2c: Detect in-threshold samples (same as runDCPipeline)
      const samples = this._detectInThresholdSamples(results.allCombos, signalBlock);
      if (samples.length > 0) {
        this._scheduleQuoteEntries(samples, signalBlock, this.injectLogger, {
          quoteType: 'in_threshold',
          numBlocksOverride: 1,
        });
        for (const rec of samples) {
          this.injectLogger?.log({ type: 'in_threshold', ...rec });
          this.totalRecordsLogged++;
        }
      }

      // Phase 3: Fire offset=0 quotes now — same as live mode passes latestBlock.
      // Remaining offsets (1..K-1) drain via newBlock events, matching production timing.
      this._fireReadyQuotes(signalBlock).catch(err => {
        console.error('[DCExecutor] Inject quote fire failed:', err.message);
      });

      const cycleResult = endCycle();

      const result = {
        ...results,
        bpsDiff,
        targetMidPrice,
        meanMidPrice,
        cycleResult,
        quoteGroups: [],
        delayedRecords: [],
      };
      // Emit completion event so command file handler doesn't time out
      this.emit('injectedSignalComplete', result);
      return result;
    } finally {
      this.paused = wasPaused;
    }
  }

  /**
   * Process a pre-computed threshold result into a combo record.
   * Used by _sweepCombos batch path after getThresholdInfoBatch.
   * @param {number} windowBlocks
   * @param {number} bps
   * @param {Object|null} result - From getThresholdInfo or getThresholdInfoBatch
   * @param {number} blockNumber
   * @param {number} [signalStart] - Start timestamp for timing
   * @returns {{ triggered: boolean, record: Object }|null}
   * @private
   */
  _processComboResult(windowBlocks, bps, result, blockNumber, signalStart = Date.now()) {
    if (!result) return null;

    const signalComputeMs = Date.now() - signalStart;
    const { thresholds, currentValue, currentValuePercentile, computedSignal, relativePosition } = result;

    if (thresholds.mu === 0) {
      throw new Error(`[DCExecutor] mu is zero for w=${windowBlocks} bps=${bps} — cannot compute bpsFromMean`);
    }
    const bpsFromMean = ((currentValue - thresholds.mu) / thresholds.mu) * 10000;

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
   * Detect threshold entries: when |bpsFromMean| crosses from below to at-or-above a BPS value.
   * Returns combo records suitable for _scheduleQuoteEntries.
   *
   * @param {Object[]} allCombos - All combo records from _sweepCombos
   * @returns {Object[]} Array of combo records that crossed a threshold
   * @private
   */
  _detectThresholdEntries(allCombos) {
    const entries = [];
    for (const combo of allCombos) {
      const absBps = Math.abs(combo.bpsFromMean);
      const key = `${combo.windowBlocks}:${combo.signalBps}`;
      const prevAbsBps = this._prevAbsBps.get(key) ?? 0;

      if (prevAbsBps < combo.signalBps && absBps >= combo.signalBps) {
        // Derive direction from bpsFromMean sign (not from position state machine)
        const swapDirection = combo.bpsFromMean >= 0
          ? TradeDirection.TOKEN0_TO_TOKEN1
          : TradeDirection.TOKEN1_TO_TOKEN0;
        entries.push({ ...combo, swapDirection });
      }
      this._prevAbsBps.set(key, absBps);
    }
    return entries;
  }

  /**
   * Detect in-threshold samples: periodic quotes while |bpsFromMean| >= lowest BPS threshold.
   * Groups combos by windowBlocks. Returns one record per window that triggers.
   *
   * @param {Object[]} allCombos - All combo records from _sweepCombos
   * @param {number} blockNumber - Current block number
   * @returns {Object[]} Array of combo records for periodic samples
   * @private
   */
  _detectInThresholdSamples(allCombos, blockNumber) {
    const samples = [];
    // Group by windowBlocks — all combos in same window share the same bpsFromMean
    const byWindow = new Map();
    for (const combo of allCombos) {
      if (!byWindow.has(combo.windowBlocks)) {
        byWindow.set(combo.windowBlocks, combo);
      }
    }

    for (const [windowBlocks, combo] of byWindow) {
      const absBps = Math.abs(combo.bpsFromMean);
      if (absBps >= this._lowestBps) {
        const lastBlock = this._lastSampleBlock.get(windowBlocks);
        if (lastBlock == null || blockNumber - lastBlock >= this._dcSamplePeriodBlocks) {
          this._lastSampleBlock.set(windowBlocks, blockNumber);
          // Derive direction from bpsFromMean sign
          const swapDirection = combo.bpsFromMean >= 0
            ? TradeDirection.TOKEN0_TO_TOKEN1
            : TradeDirection.TOKEN1_TO_TOKEN0;
          samples.push({ ...combo, swapDirection });
        }
      } else {
        // Left the zone — reset timer
        this._lastSampleBlock.delete(windowBlocks);
      }
    }
    return samples;
  }

  /**
   * Schedule quote entries for all offsets 0..K-1 for triggered combos.
   * Deduplicates by (direction, amount, targetBlock), including against already-queued entries.
   *
   * @param {Object[]} triggeredCombos - Array of triggered signal records
   * @param {number} signalBlock - Block where signal was detected
   * @param {NdjsonLogger|null} logger - Logger for writing quote records
   * @param {Object} [options]
   * @param {string} [options.quoteType='trade'] - Trigger type stored in triggeredBy entries
   * @returns {number} Max target block scheduled (0 if none)
   * @private
   */
  _scheduleQuoteEntries(triggeredCombos, signalBlock, logger, { quoteType = 'trade', numBlocksOverride } = {}) {
    if (!this.dcFetchQuotes || !this.quoteCoordinator) return 0;
    if (!this.token0Address || !this.token1Address) return 0;
    const hasAmounts = this.dcQuoteAmountsToken0.length > 0 || this.dcQuoteAmountsToken1.length > 0;
    if (!hasAmounts || triggeredCombos.length === 0) return 0;

    const pending = new Map();

    for (const combo of triggeredCombos) {
      if (!combo.swapDirection) continue;
      const k = numBlocksOverride ?? this.dcQuoteBlocksMap.get(`${combo.windowBlocks}|${combo.signalBps}`) ?? this.dcQuoteBlocksDefault;
      const amounts = this._getAmountsForDirection(combo.swapDirection);

      for (const amount of amounts) {
        for (let offset = 0; offset < k; offset++) {
          const targetBlock = signalBlock + offset;
          const key = `${combo.swapDirection}|${amount}|${targetBlock}`;

          // Merge triggeredBy if already in the pending queue (from a prior _scheduleQuoteEntries call)
          const existing = this._pendingQuoteBlocks.find(p =>
            p.swapDirection === combo.swapDirection && p.amount === amount && p.targetBlock === targetBlock
          );
          if (existing) {
            const alreadyHas = existing.triggeredBy.some(
              t => t.windowBlocks === combo.windowBlocks && t.signalBps === combo.signalBps && t.quoteType === quoteType
            );
            if (!alreadyHas) {
              existing.triggeredBy.push({ windowBlocks: combo.windowBlocks, signalBps: combo.signalBps, quoteType });
            }
            continue;
          }

          if (!pending.has(key)) {
            pending.set(key, {
              swapDirection: combo.swapDirection,
              amount,
              targetBlock,
              signalBlock,
              triggeredBy: [],
              logger,
            });
          }
          const entry = pending.get(key);
          const alreadyHas = entry.triggeredBy.some(
            t => t.windowBlocks === combo.windowBlocks && t.signalBps === combo.signalBps && t.quoteType === quoteType
          );
          if (!alreadyHas) {
            entry.triggeredBy.push({ windowBlocks: combo.windowBlocks, signalBps: combo.signalBps, quoteType });
          }
        }
      }
    }

    let maxTarget = 0;
    for (const entry of pending.values()) {
      this._pendingQuoteBlocks.push(entry);
      if (entry.targetBlock > maxTarget) maxTarget = entry.targetBlock;
    }
    if (pending.size > 0) {
      console.log(`[DCExecutor] Scheduled ${pending.size} quote fetches (offsets 0..${maxTarget - signalBlock}, up to block ${maxTarget})`);
    }
    return maxTarget;
  }

  /**
   * Fire a batch of quote entries in parallel. Logs NDJSON and console output.
   * Shared by both live mode (_fireReadyQuotes) and inject mode (direct call).
   *
   * @param {Object[]} entries - Entries to fire (each has swapDirection, amount, targetBlock, signalBlock, triggeredBy, logger)
   * @returns {Promise<Object[]>} Array of quote records
   * @private
   */
  async _fireQuoteEntries(entries) {
    if (entries.length === 0) return [];
    if (!this.token0Address || !this.token1Address) return [];

    const cleanData = this.cleanDataManager.getCleanData();
    const currentMidPrice = cleanData?.length > 0
      ? lastMidPrice(cleanData)
      : null;

    return Promise.all(entries.map(async (entry) => {
      const { fromToken, toToken } = this._getTokenPair(entry.swapDirection);
      const blockOffset = entry.targetBlock - entry.signalBlock;
      const base = {
        blockNumber: entry.targetBlock,
        signalBlock: entry.signalBlock,
        blockOffset,
        swapDirection: entry.swapDirection,
        amount: entry.amount,
        triggeredBy: entry.triggeredBy,
      };
      const quoteLabel = this._buildQuoteLabel(entry.targetBlock, entry.swapDirection, entry.amount, blockOffset);

      try {
        const quoteStart = Date.now();
        const quoteResult = await this.quoteCoordinator.getQuotes({
          chain: this.chain,
          fromToken,
          toToken,
          amount: entry.amount,
          blockNumber: entry.targetBlock,
          quoteLabel,
          pairIndex: this.pairIndex,
        });
        const quoteFetchMs = Date.now() - quoteStart;

        const quoteRecord = this._buildQuoteRecord(base, quoteResult, quoteFetchMs, currentMidPrice, null);

        if (entry.logger) {
          entry.logger.log({ type: 'quote', ...quoteRecord });
          this.totalRecordsLogged++;
        }

        const displayAmt = this._getDisplayAmount(entry.swapDirection, entry.amount);
        const label = blockOffset > 0 ? `delayed quote (offset=${blockOffset}` : `quote (offset=0`;
        console.log(
          `[DCExecutor]     ${label}, ${entry.swapDirection}, amt=${displayAmt}): ` +
          `${quoteRecord.quotes?.map(q => `${q.adapter}=${q.grossOutput}`).join(', ') ?? 'null'} | ${quoteFetchMs}ms`
        );
        logMilestone('QUOTE_DONE', { name: quoteLabel });
        return quoteRecord;
      } catch (err) {
        console.error(`[DCExecutor] Quote fetch failed (${quoteLabel}):`, err.message);
        // Pass failedAdapters from the error (if available) so per-adapter errors are logged
        const errorResult = err.failedAdapters ? { failedAdapters: err.failedAdapters } : null;
        const errorRecord = this._buildQuoteRecord(base, errorResult, null, currentMidPrice, err.message);
        if (entry.logger) {
          entry.logger.log({ type: 'quote', ...errorRecord });
        }
        return errorRecord;
      }
    }));
  }

  /**
   * Fire all ready quote entries (targetBlock <= currentBlock).
   * Entries are removed from the queue BEFORE firing, so concurrent calls from
   * rapid blocks won't double-process the same entries.
   *
   * @param {number} currentBlock - Current block number
   * @returns {Promise<Object[]>} Array of quote records
   * @private
   */
  async _fireReadyQuotes(currentBlock) {
    if (this._pendingQuoteBlocks.length === 0) return [];

    const ready = [];
    const remaining = [];
    for (const entry of this._pendingQuoteBlocks) {
      if (entry.targetBlock <= currentBlock) {
        if (currentBlock > entry.targetBlock + 20) {
          console.warn(`[DCExecutor] Dropping stale delayed quote: target=${entry.targetBlock}, current=${currentBlock}`);
          continue;
        }
        ready.push(entry);
      } else {
        remaining.push(entry);
      }
    }
    this._pendingQuoteBlocks = remaining;

    if (ready.length > 0) {
      logMilestone('QUOTES_DISPATCHED', { name: `${ready.length} quotes at block ${currentBlock}` });
    }

    return this._fireQuoteEntries(ready);
  }

  /**
   * Initialize generic rate fetching for detrending.
   * @private
   */
  async _initRateFetching() {
    if (!this.requireDetrend || !this.rateFetcher) return;

    this._unsubRate = this.rateFetcher.subscribe((rateMap) => {
      try {
        for (const [symbol, record] of rateMap) {
          this.dataStore.appendRate(symbol, record);
        }
      } catch (err) {
        console.error('[DCExecutor] Rate append failed:', err.message);
      }
    });

    try {
      if (!this.rateFetcher.isInitialized()) {
        throw new Error('[DCExecutor] RateFetcher must be pre-initialized with a provider (call initialize() in initializeDCPair)');
      }

      const rateMap = await this.rateFetcher.fetchCurrentOnce();
      for (const [symbol, record] of rateMap) {
        this.dataStore.appendRate(symbol, record);
      }

      this.rateFetcher.startPolling();
    } catch (err) {
      this._unsubRate();
      this._unsubRate = null;
      console.error('[DCExecutor] initRateFetching failed:', err.message);
      throw err;
    }
  }

  /**
   * Run a single sweep cycle with profiling (REPL `signal run` for DC).
   * Signal computation only — does NOT log to NDJSON or fetch quotes.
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
      return { triggeredCombos: [], totalCombos: 0, cycleMs: 0, cycleResult };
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

    const latestBlock = lastBlockNumber(cleanData);
    const cutoffBlock = latestBlock - windowBlocks;
    const startIdx = searchBlock(cleanData,cutoffBlock);
    const slicedCleanData = cleanData.slice(startIdx);

    const comboConfig = {
      ...this.pairConfig,
      thresholdMethod: 'bps',
      signalBps: bps,
    };
    return this.signalExecutor.getThresholdInfo(slicedCleanData, comboConfig);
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
    // Unsubscribe from shared fetchers (auto-stops polling when last subscriber leaves)
    if (this._unsubRate) { this._unsubRate(); this._unsubRate = null; }
    this._pendingQuoteBlocks = [];
  }

  /**
   * Restore state from a session_stop record, filtering to only current combos.
   * Combos not in the saved state start NEUTRAL. Stale combos are ignored.
   * @param {Object} stopRecord - A session_stop NDJSON record
   * @returns {{ restoredCombos: number, newCombos: number, droppedCombos: number }}
   */
  restoreState(stopRecord) {
    if (!stopRecord || stopRecord.version !== 1) {
      return { restoredCombos: 0, newCombos: 0, droppedCombos: 0 };
    }

    // Build set of current combo keys
    const currentComboKeys = new Set();
    for (const w of this.dcWindowBlocks) {
      for (const bps of this.dcBpsValues) {
        currentComboKeys.add(`${w}|${bps}`);
      }
    }
    const currentWindowBlocks = new Set(this.dcWindowBlocks);

    // Per-combo position restore — only matching combos
    const savedPositions = stopRecord.virtualPositions ?? {};
    const filteredPositions = {};
    let restoredCombos = 0;
    let droppedCombos = 0;
    for (const [key, value] of Object.entries(savedPositions)) {
      if (currentComboKeys.has(key)) {
        filteredPositions[key] = value;
        restoredCombos++;
      } else {
        droppedCombos++;
      }
    }
    this.virtualPositionTracker.deserialize(filteredPositions);
    const newCombos = currentComboKeys.size - restoredCombos;

    // Restore _prevAbsBps — filter to current combos (keyed "windowBlocks:signalBps")
    const prevAbsBpsEntries = Object.entries(stopRecord.prevAbsBps ?? {})
      .filter(([k]) => {
        const [w, bps] = k.split(':');
        return currentComboKeys.has(`${w}|${bps}`);
      });
    this._prevAbsBps = new Map(prevAbsBpsEntries);

    // Restore _lastSampleBlock — filter to current windowBlocks, keys back to numbers
    this._lastSampleBlock = new Map(
      Object.entries(stopRecord.lastSampleBlock ?? {})
        .filter(([k]) => currentWindowBlocks.has(Number(k)))
        .map(([k, v]) => [Number(k), v])
    );

    this.totalRecordsLogged = stopRecord.totalRecordsLogged ?? 0;
    this.cycleCount = stopRecord.cycleCount ?? 0;

    console.log(
      `[DCExecutor] Restored state: ${restoredCombos} combos resumed, ${newCombos} new, ${droppedCombos} dropped | ` +
      `${this.cycleCount} cycles, ${this.totalRecordsLogged} records logged`
    );

    return { restoredCombos, newCombos, droppedCombos };
  }

  /**
   * Write a session_start record to the NDJSON log.
   * @param {Object} resumeInfo - { resumed, restoredCombos, newCombos, droppedCombos }
   */
  writeSessionStart(resumeInfo) {
    this.ndjsonLogger.log({
      type: 'session_start',
      version: 1,
      timestamp: Math.floor(Date.now() / 1000),
      pool: this.poolAddress,
      chain: this.chain,
      ...resumeInfo,
    });
  }

  /** Flush pending NDJSON writes and write session_stop record (for clean shutdown). */
  async flush() {
    if (this._flushed) return;
    this._flushed = true;

    // Write session_stop with full state before flushing
    try {
      this.ndjsonLogger.log({
        type: 'session_stop',
        version: 1,
        timestamp: Math.floor(Date.now() / 1000),
        pool: this.poolAddress,
        chain: this.chain,
        virtualPositions: this.virtualPositionTracker.serialize(),
        prevAbsBps: Object.fromEntries(this._prevAbsBps),
        lastSampleBlock: Object.fromEntries(this._lastSampleBlock),
        totalRecordsLogged: this.totalRecordsLogged,
        cycleCount: this.cycleCount,
      });
    } catch (err) {
      console.error('[DCExecutor] Failed to write session_stop:', err.message);
    }
    await this.ndjsonLogger.flush();
    await this.injectLogger.flush();
  }
}
