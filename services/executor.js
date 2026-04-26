/**
 * Executor (Orchestrator) - Wires components together and handles triggers.
 *
 * Responsibilities:
 * - Wires DataStore, CleanDataManager, and SignalExecutor together
 * - Forwards events to strategy (newSwap, newBlock)
 * - Listens to strategy's 'dataReady' events to trigger pipeline
 * - Coordinates the data flow: raw → clean → signal
 *
 * Does NOT handle:
 * - Raw data storage (delegated to DataStore)
 * - Data aggregation (delegated to CleanDataManager)
 * - Signal calculation (delegated to SignalExecutor)
 * - Timing logic (delegated to strategy)
 */

import EventEmitter from 'events';
import { initSerialQueue, scheduleSerialDebounced } from './serialQueue.js';
import { runWithLoggerContext, logMilestone, logBlockArrival, startCycle, endCycle, getCurrentCycle, printCycleAnalysis } from './logger.js';

// Default debounce if strategy doesn't specify
const DEFAULT_DEBOUNCE_SECS = 1;

export class Executor extends EventEmitter {
  /**
   * @param {Object} config
   * @param {Object} config.dataStore - DataStore instance for raw data
   * @param {Object} config.cleanDataManager - CleanDataManager instance for clean data
   * @param {Object} config.signalExecutor - SignalExecutor instance for signal execution
   * @param {string} [config.queueName] - Queue name for serial debouncing
   * @param {Object} [config.loggerContext] - Logger context for ALS (prefix, stream, etc.)
   */
  constructor(config) {
    super();

    // Validate required config
    if (!config.dataStore) {
      throw new Error('[Executor] config.dataStore is required');
    }
    if (!config.cleanDataManager) {
      throw new Error('[Executor] config.cleanDataManager is required');
    }
    if (!config.signalExecutor) {
      throw new Error('[Executor] config.signalExecutor is required');
    }

    this.config = config;
    this.dataStore = config.dataStore;
    this.cleanDataManager = config.cleanDataManager;
    this.signalExecutor = config.signalExecutor;
    this.strategy = config.cleanDataManager.strategy;

    this.queueName = String(config.queueName ?? 'runSignal');
    this.cycleCount = 0;
    // Start paused if manualSignal mode is enabled
    this.paused = config.manualSignal ?? false;
    this.loggerContext = config.loggerContext ?? null;

    // ── Manual Signal Mode (benchmarking) ────────────────────────────────
    // Allows one-shot pipeline execution triggered by REPL "signal arm <SIG>".
    //
    // Event flow:
    //   1. User runs "signal arm TOKEN0_BUY" → sets armedSignal = { signal, armed: true }
    //   2. Next newBlock event → injects dummy Swap via swapConsumer.emitDummySwap()
    //      This delivers only to this consumer's onSwap (timestamp resolved from cache).
    //      armedSignal.armed set to false (one-shot).
    //   3. consumer onSwap → newSwap → dataStore.appendSwap → strategy.onSwap
    //   4. strategy emits 'dataReady' → executor detects armedSignal with armed=false
    //      → runs pipeline with forced signal, then resets armedSignal to null.
    //
    // Production path is unaffected: all checks gate on this.paused or this.armedSignal,
    // both of which are false/null when manualSignal is not enabled.
    // ─────────────────────────────────────────────────────────────────────
    this.armedSignal = null;         // { signal, armed } or null (signal can be null for computed)
    this.injectedSignal = null;      // { bpsDiff, sqrtPriceX96, tick, targetMidPrice, armed } or null

    this.swapConsumer = null;        // consumer handle from shared swap subscription (set by pairInitializer)

    // Generic rate fetcher (optional, used for detrending yield-bearing tokens)
    this.rateFetcher = config.rateFetcher ?? null;
    this.detrendSymbols = config.detrendSymbols ?? { token0: null, token1: null };
    this.requireDetrend = !!(this.detrendSymbols.token0 || this.detrendSymbols.token1);

    // Ready promise - resolves when async initialization completes
    this.ready = null;

    // Initialize serial queue with strategy-recommended debounce
    const debounceSecs = this.strategy.recommendedDebounceSecs ?? DEFAULT_DEBOUNCE_SECS;
    initSerialQueue({ minGapSecs: debounceSecs });

    console.log(
      `[Executor] Initializing with ${this.dataStore.getSwaps().length} swaps. ` +
      `detrend: ${this.requireDetrend ? `token0=${this.detrendSymbols.token0}, token1=${this.detrendSymbols.token1}` : 'none'}, ` +
      `debounce: ${debounceSecs}s`
    );

    // Log manual signal mode if enabled
    if (this.paused) {
      console.log('[Executor] MANUAL SIGNAL MODE - use "signal arm <signal>" to trigger on next block');
    }

    // Initialize rate fetching if required
    // Set this.ready so callers can await initialization
    if (this.requireDetrend) {
      this.ready = this.initRateFetching();
    }

    // Build initial clean data
    this.cleanDataManager.buildClean();

    // Listen to strategy's 'dataReady' events
    if (this.strategy.on) {
      this.strategy.on('dataReady', (_event) => {
        // ── Manual signal mode: step 4 (see event flow above) ──────────
        if (this.paused) {
          if (this.armedSignal && !this.armedSignal.armed) {
            const forcedSignal = this.armedSignal.signal;
            this.armedSignal = null;
            const nowSecs = Math.floor(Date.now() / 1000);
            scheduleSerialDebounced(this.queueName, nowSecs, async () => {
              const result = await this.runPipeline({ forcedSignal });
              await this._endCycleInContext();
              this.emit('armedSignalComplete', result);
            });
          } else if (this.injectedSignal && !this.injectedSignal.armed) {
            // Injected signal: run pipeline with COMPUTED signal (no forcing)
            this.injectedSignal = null;
            const nowSecs = Math.floor(Date.now() / 1000);
            scheduleSerialDebounced(this.queueName, nowSecs, async () => {
              const result = await this.runPipeline();
              await this._endCycleInContext();
              this.emit('injectedSignalComplete', result);
            });
          }
          return;
        }
        // ── Production path ────────────────────────────────────────────
        // Convert milliseconds to seconds for serialQueue
        const nowSecs = Math.floor(Date.now() / 1000);
        scheduleSerialDebounced(this.queueName, nowSecs, () => this.runPipeline());
      });
    }

    // Handle newSwap events - forward to strategy
    this.on('newSwap', async swap => {
      try {
        // Append to data store (returns normalized swap)
        const normalizedSwap = await this.dataStore.appendSwap(swap);

        // Forward normalized swap to strategy for timing decisions
        if (this.strategy.onSwap) {
          this.strategy.onSwap(normalizedSwap);
        }
      } catch (error) {
        console.error(`[Executor] newSwap failed @${swap.timestamp}:`, error);
        // Non-breaking: continue
      }
    });

    // Handle newBlock events - forward to strategy (for block-based strategies)
    this.on('newBlock', async (blockNumber) => {
      try {
        // Log block arrival in active cycle analysis (module-level, not ALS-dependent)
        // Pass pairIndex to prevent cross-pair block contamination
        logBlockArrival(blockNumber, this.config.pairIndex);

        if (this.strategy.onNewBlock) {
          this.strategy.onNewBlock(blockNumber);
        }

        // ── Manual signal mode: step 2 (see event flow above) ────────
        // Inject dummy Swap via swapConsumer.emitDummySwap() to benchmark the full pipeline.
        // Delivers ONLY to this consumer's onSwap (not other consumers sharing the pool).
        if (this.armedSignal?.armed) {
          startCycle('ARMED_SIGNAL', this.config.pairIndex);

          const lastSwap = this.dataStore.getSwaps().at(-1);
          if (lastSwap) {
            // Non-Uniswap pools have midPrice directly, Uniswap pools have sqrtPriceX96
            if (!lastSwap.sqrtPriceX96 && lastSwap.midPrice == null) {
              console.error('[Executor] Cannot inject dummy swap: lastSwap missing both sqrtPriceX96 and midPrice');
              return;
            }
            this.armedSignal.armed = false; // One-shot: mark as triggered
            console.log(`[Executor] Injecting dummy Swap event for block ${blockNumber}, armed signal: ${this.armedSignal.signal}`);
            const hasSqrtPrice = lastSwap.sqrtPriceX96 && lastSwap.sqrtPriceX96 !== '0';
            await this._emitDummySwap(
              blockNumber,
              hasSqrtPrice ? BigInt(lastSwap.sqrtPriceX96) : 0n,
              hasSqrtPrice ? Number(lastSwap.tick) : 0,
              hasSqrtPrice ? null : lastSwap.midPrice
            );
          }
        }
        // ── Injected signal mode: inject swap at COMPUTED price ──
        else if (this.injectedSignal?.armed) {
          startCycle('INJECTED_SIGNAL', this.config.pairIndex);

          const { bpsDiff, targetMidPrice, sqrtPriceX96, tick, midPrice: injectedMidPrice } = this.injectedSignal;
          this.injectedSignal.armed = false; // One-shot: mark as triggered
          console.log(
            `[Executor] Injecting swap at ${bpsDiff > 0 ? '+' : ''}${bpsDiff} BPS ` +
            `from mean for block ${blockNumber}, target midPrice=${targetMidPrice.toFixed(8)}`
          );
          await this._emitDummySwap(blockNumber, sqrtPriceX96, tick, injectedMidPrice ?? null);
        }
      } catch (error) {
        console.error(`[Executor] newBlock failed @${blockNumber}:`, error);
        // Non-breaking: continue
      }
    });

    // Start strategy timing (if applicable)
    if (this.strategy.startBinTick) {
      this.strategy.startBinTick();
    }
  }

  /**
   * Initialize generic rate fetching: subscribe, fetch initial data, and start polling.
   * Uses subscribe/startPolling pattern so multiple executors sharing a RateFetcher
   * all receive polled updates (not just the first).
   */
  async initRateFetching() {
    if (!this.requireDetrend || !this.rateFetcher) return;

    this._unsubRate = this.rateFetcher.subscribe((rateMap) => {
      try {
        for (const [symbol, record] of rateMap) {
          this.dataStore.appendRate(symbol, record);
        }
      } catch (err) {
        console.error('[Executor] Failed to store rate record:', err);
      }
    });

    try {
      if (!this.rateFetcher.isInitialized()) {
        const provider = this.config.signer?.provider;
        if (!provider) throw new Error('[Executor] No provider available for RateFetcher initialization');
        await this.rateFetcher.initialize(provider, this.rateFetcher._pendingCrossChainProviders);
      }

      const rateMap = await this.rateFetcher.fetchCurrentOnce();
      for (const [symbol, record] of rateMap) {
        this.dataStore.appendRate(symbol, record);
      }

      this.rateFetcher.startPolling();
    } catch (err) {
      this._unsubRate();
      this._unsubRate = null;
      console.error('[Executor] initRateFetching failed:', err);
      throw err;
    }
  }

  /**
   * Run the full pipeline: update clean data → run signal.
   * Wraps execution in logger context if available.
   * @param {Object} [options] - Optional overrides
   * @param {string} [options.forcedSignal] - Force a specific signal
   * @returns {Promise<Object|null>} Execution result with position, positionData, action, signal
   */
  async runPipeline(options = {}) {
    let result = null;
    const pipelineWork = async () => {
      // Auto-start cycle profiling if no external cycle is active (REPL/armed manage their own)
      const ownsCycle = !getCurrentCycle();
      if (ownsCycle) {
        startCycle('AUTO_RUN', this.config.pairIndex);
      }
      try {
        this.cycleCount++;
        logMilestone('UPDATE_CLEAN_START');
        this.cleanDataManager.updateClean();
        logMilestone('UPDATE_CLEAN_END');
        const cleanData = this.cleanDataManager.getCleanData();
        const execOptions = {
          dryRun: this.config.dryRun ?? false,
          forcedSignal: options.forcedSignal ?? null,
        };
        result = await this.signalExecutor.execute(cleanData, this.config, execOptions);
      } catch (err) {
        console.error('[Executor] runPipeline failed:', err);
        // Non-breaking: continue
      } finally {
        if (ownsCycle) {
          endCycle(); // sinks CYCLE_ANALYSIS to NDJSON via logStructured
        }
      }
    };

    // Wrap in logger context if available (ensures logs go to file)
    if (this.loggerContext) {
      await runWithLoggerContext(this.loggerContext, pipelineWork);
    } else {
      await pipelineWork();
    }
    if (this.config.singleCycle) {
      console.log('[Executor] SINGLE_CYCLE complete — initiating shutdown');
      process.emit('SIGTERM');
    }

    return result;
  }

  /**
   * Run pipeline with a forced signal (for REPL use).
   * @param {string} signal - Signal to force (TOKEN0_BUY, TOKEN1_BUY, etc.)
   */
  async runPipelineWithSignal(signal) {
    return this.runPipeline({ forcedSignal: signal });
  }

  /**
   * Arm a signal to trigger on the next block (for manual signal mode).
   * The pipeline will run with this signal when the next newBlock arrives.
   * @param {string|null} signal - Signal to arm, or null for computed signal
   */
  armSignal(signal = null) {
    if (!this.paused) {
      console.warn('[Executor] armSignal only works in manual signal mode (paused)');
      return;
    }
    this.armedSignal = { signal, armed: true };
    if (signal) {
      console.log(`[Executor] Armed signal: ${signal} - will trigger on next block`);
    } else {
      console.log(`[Executor] Armed for computed signal - will trigger on next block`);
    }
  }

  /**
   * Check if a signal is currently armed.
   * @returns {string|null} The armed signal, or null if none
   */
  getArmedSignal() {
    return this.armedSignal?.signal ?? null;
  }

  /**
   * Inject a synthetic swap at a specific BPS offset from the mean.
   * The pipeline computes the signal naturally from the injected price (no forcing).
   * Requires manual signal mode (paused).
   *
   * targetMidPrice = mu * (1 + bpsDiff/10000)
   * For detrended pairs: mu is in detrended space, reversed via rate0/rate1
   *
   * @param {number} bpsDiff - BPS offset from mean (positive = above, negative = below)
   * @returns {Object|null} Injection info, or null if failed
   */
  injectSignal(bpsDiff) {
    if (!this.paused) {
      console.warn('[Executor] injectSignal only works in manual signal mode (paused)');
      return null;
    }

    // Compute current thresholds to get mu
    try {
      this.cleanDataManager.updateClean();
    } catch (err) {
      console.warn(`[Executor] injectSignal: clean data not available (pool may have no swaps): ${err.message}`);
      return null;
    }
    const cleanData = this.cleanDataManager.getCleanData();
    if (!cleanData || cleanData.length < 2) {
      console.error('[Executor] injectSignal: insufficient clean data');
      return null;
    }

    const thresholdInfo = this.signalExecutor.getThresholdInfo(cleanData, this.config);
    if (!thresholdInfo) {
      console.error('[Executor] injectSignal: unable to compute thresholds');
      return null;
    }

    // meanMidPrice is already detrend-adjusted (mu * rate0 / rate1) by getThresholdInfo
    const { meanMidPrice } = thresholdInfo;
    if (!meanMidPrice || meanMidPrice <= 0) {
      console.error('[Executor] injectSignal: mean mid price not available');
      return null;
    }

    const targetMidPrice = meanMidPrice * (1 + bpsDiff / 10000);
    console.log(
      `[Executor] injectSignal: bps=${bpsDiff}, meanMidPrice=${meanMidPrice.toFixed(8)}, ` +
      `target_midPrice=${targetMidPrice.toFixed(8)}`
    );

    // For Uniswap V3: convert midPrice → sqrtPriceX96
    // For non-Uniswap: pass midPrice directly
    const isUniswap = !this.config.dex || this.config.dex === 'uniswap-v3';

    let sqrtPriceX96, tick, injectedMidPrice;
    if (isUniswap) {
      // midPrice = (sqrtPriceX96 / 2^96)^2 → sqrtPriceX96 = sqrt(midPrice) * 2^96
      sqrtPriceX96 = BigInt(Math.round(Math.sqrt(targetMidPrice) * (2 ** 96)));
      // Approximate tick: tick = floor(log(midPrice) / log(1.0001))
      tick = Math.floor(Math.log(targetMidPrice) / Math.log(1.0001));
      injectedMidPrice = null;
    } else {
      sqrtPriceX96 = 0n;
      tick = 0;
      injectedMidPrice = targetMidPrice;
    }

    // Compute expected signal at target price (what the pipeline will compute after inject)
    // targetValue in threshold space: mu * (1 + bpsDiff/10000)
    // Works for both detrended (ratio space) and raw (price space) since mu is always in threshold space
    const { mu, thresholdHigh, thresholdLow } = thresholdInfo.thresholds;
    const targetValue = mu * (1 + bpsDiff / 10000);
    let expectedSignal;
    if (targetValue >= thresholdHigh) expectedSignal = 'TOKEN1_BUY';
    else if (targetValue >= mu) expectedSignal = 'TOKEN0_MEAN_REVERT';
    else if (targetValue > thresholdLow) expectedSignal = 'TOKEN1_MEAN_REVERT';
    else expectedSignal = 'TOKEN0_BUY';

    this.injectedSignal = {
      bpsDiff,
      sqrtPriceX96,
      tick,
      targetMidPrice,
      midPrice: injectedMidPrice,
      armed: true,
    };

    const sign = bpsDiff >= 0 ? '+' : '';
    console.log(
      `[Executor] Signal inject armed: ${sign}${bpsDiff} BPS from mean → ` +
      `midPrice=${targetMidPrice.toFixed(8)}, expected signal=${expectedSignal}, will trigger on next block`
    );

    return {
      bpsDiff,
      targetMidPrice,
      meanMidPrice,
      expectedSignal,
    };
  }

  /**
   * Get current threshold info without executing any action.
   * Useful for REPL display of signal state. Uses effective config (with overrides).
   * @returns {Object|null} Threshold info including computed signal
   */
  getThresholdInfo() {
    this.cleanDataManager.updateClean();
    const cleanData = this.cleanDataManager.getCleanData();
    return this.signalExecutor.getThresholdInfo(cleanData, this.config);
  }

  /**
   * Pause automatic event-driven cycles.
   * REPL commands can still trigger cycles manually.
   */
  pause() {
    if (!this.paused) {
      this.paused = true;
      console.log('[Executor] Paused - automatic cycles disabled, manual commands still work');
    }
  }

  /**
   * Resume automatic event-driven cycles.
   */
  resume() {
    if (this.paused) {
      this.paused = false;
      console.log('[Executor] Resumed - automatic cycles enabled');
    }
  }

  /**
   * Check if executor is paused.
   * @returns {boolean}
   */
  isPaused() {
    return this.paused;
  }

  /**
   * Get clean data (convenience method).
   * @returns {Array<Object>}
   */
  getCleanData() {
    return this.cleanDataManager.getCleanData();
  }


  /**
   * Stop all background processes (strategy timers, rate polling, etc.).
   */
  /**
   * End cycle analysis in the correct logger context (ALS).
   * @private
   */
  async _endCycleInContext() {
    const work = () => {
      const cycleResult = endCycle();
      if (cycleResult) printCycleAnalysis(cycleResult);
    };
    if (this.loggerContext) {
      await runWithLoggerContext(this.loggerContext, work);
    } else {
      work();
    }
  }

  /**
   * Inject a dummy swap event via the consumer.
   * Supports both Uniswap V3 (sqrtPriceX96 as BigInt) and non-Uniswap (midPrice as number) pools.
   * @param {number} blockNumber
   * @param {BigInt|string} sqrtPriceX96 - sqrtPriceX96 value (BigInt for Uniswap, '0' for non-Uniswap)
   * @param {number} tick - tick value (0 for non-Uniswap)
   * @param {number|null} [midPrice] - pre-computed midPrice (for non-Uniswap adapters)
   * @private
   */
  async _emitDummySwap(blockNumber, sqrtPriceX96, tick, midPrice = null) {
    if (!this.swapConsumer) {
      console.warn('[Executor] Cannot inject dummy swap: swapConsumer not set');
      return false;
    }
    const lastSwap = this.dataStore.getSwaps().at(-1);
    if (!lastSwap) return false;

    await this.swapConsumer.emitDummySwap({
      sender: lastSwap.sender,
      recipient: lastSwap.recipient,
      amount0: 0n,
      amount1: 0n,
      sqrtPriceX96,
      liquidity: lastSwap.liquidity != null ? BigInt(lastSwap.liquidity) : 0n,
      tick,
      blockNumber,
      midPrice,
    });
    return true;
  }

  stop() {
    // Stop strategy timers
    if (this.strategy.stopBinTick) {
      this.strategy.stopBinTick();
    }
    if (this.strategy.stop) {
      this.strategy.stop();
    }

    // Unsubscribe from shared fetchers (auto-stops polling when last subscriber leaves)
    if (this._unsubRate) {
      this._unsubRate();
      this._unsubRate = null;
    }
  }
}
