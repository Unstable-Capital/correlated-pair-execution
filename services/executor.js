/**
 * Executor (Orchestrator) - Wires components together and handles triggers.
 *
 * Responsibilities:
 * - Wires DataStore, CleanDataManager, and SignalExecutor together
 * - Forwards events to strategy (newSwap, newBlock)
 * - Listens to strategy's 'dataReady' events to trigger pipeline
 * - Coordinates Lido fetching via LidoFetcher (if required)
 * - Coordinates the data flow: raw → clean → signal
 *
 * Does NOT handle:
 * - Raw data storage (delegated to DataStore)
 * - Data aggregation (delegated to CleanDataManager)
 * - Signal calculation (delegated to SignalExecutor)
 * - Lido fetching logic (delegated to LidoFetcher)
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
   * @param {boolean} [config.requireLido] - Whether Lido data is required
   * @param {Object} [config.lidoFetcher] - LidoFetcher instance (required if requireLido=true)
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

    this.requireLido = config.requireLido ?? false;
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
    //   2. Next newBlock event → injects dummy Swap via pool.emit("Swap", ...)
    //      This enters the full subscribeSwaps path (including getBlock RPC latency).
    //      armedSignal.armed set to false (one-shot).
    //   3. subscribeSwaps handler → newSwap → dataStore.appendSwap → strategy.onSwap
    //   4. strategy emits 'dataReady' → executor detects armedSignal with armed=false
    //      → runs pipeline with forced signal, then resets armedSignal to null.
    //
    // Production path is unaffected: all checks gate on this.paused or this.armedSignal,
    // both of which are false/null when manualSignal is not enabled.
    // ─────────────────────────────────────────────────────────────────────
    this.armedSignal = null;         // { signal, armed } or null (signal can be null for computed)
    this.injectedSignal = null;      // { bpsDiff, sqrtPriceX96, tick, targetMidPrice, armed } or null

    this.swapSubscription = null;    // { pool, provider } set by pairInitializer

    // LidoFetcher (optional, required if requireLido=true)
    this.lidoFetcher = config.lidoFetcher ?? null;

    if (this.requireLido && !this.lidoFetcher) {
      throw new Error('[Executor] config.lidoFetcher is required when requireLido=true');
    }

    // Ready promise - resolves when async initialization completes
    // Await this before using the executor to ensure Lido data is available
    this.ready = null;

    // Initialize serial queue with strategy-recommended debounce
    const debounceSecs = this.strategy.recommendedDebounceSecs ?? DEFAULT_DEBOUNCE_SECS;
    initSerialQueue({ minGapSecs: debounceSecs });

    console.log(
      `[Executor] Initializing with ${this.dataStore.getSwaps().length} swaps ` +
      `and ${this.dataStore.getLido().length} Lido records. Lido required: ${this.requireLido}, ` +
      `debounce: ${debounceSecs}s`
    );

    // Log manual signal mode if enabled
    if (this.paused) {
      console.log('[Executor] MANUAL SIGNAL MODE - use "signal arm <signal>" to trigger on next block');
    }

    // Initialize Lido fetching if required
    // Set this.ready so callers can await initialization
    if (this.requireLido) {
      this.ready = this.initLidoFetching();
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
              // endCycle inside ALS so CYCLE_ANALYSIS sinks to the correct pair's NDJSON
              const endCycleWork = () => {
                const cycleResult = endCycle();
                if (cycleResult) {
                  printCycleAnalysis(cycleResult);
                }
              };
              if (this.loggerContext) {
                await runWithLoggerContext(this.loggerContext, endCycleWork);
              } else {
                endCycleWork();
              }
              this.emit('armedSignalComplete', result);
            });
          } else if (this.injectedSignal && !this.injectedSignal.armed) {
            // Injected signal: run pipeline with COMPUTED signal (no forcing)
            this.injectedSignal = null;
            const nowSecs = Math.floor(Date.now() / 1000);
            scheduleSerialDebounced(this.queueName, nowSecs, async () => {
              const result = await this.runPipeline();
              // endCycle inside ALS so CYCLE_ANALYSIS sinks to the correct pair's NDJSON
              const endCycleWork = () => {
                const cycleResult = endCycle();
                if (cycleResult) {
                  printCycleAnalysis(cycleResult);
                }
              };
              if (this.loggerContext) {
                await runWithLoggerContext(this.loggerContext, endCycleWork);
              } else {
                endCycleWork();
              }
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
        // Inject dummy Swap into subscribeSwaps to benchmark the full pipeline.
        // Uses pool.emit("Swap") so the event traverses the real handler path
        // (getBlock RPC → newSwap → dataStore → strategy → dataReady → pipeline).
        if (this.armedSignal?.armed) {
          startCycle('ARMED_SIGNAL', this.config.pairIndex);

          if (!this.swapSubscription) {
            console.warn('[Executor] Cannot inject dummy swap: swapSubscription not set');
            return;
          }
          const { pool } = this.swapSubscription;
          const lastSwap = this.dataStore.getSwaps().at(-1);

          if (lastSwap) {
            if (!lastSwap.sqrtPriceX96) {
              console.error('[Executor] Cannot inject dummy swap: lastSwap missing sqrtPriceX96');
              return;
            }

            const signal = this.armedSignal.signal;
            this.armedSignal.armed = false; // One-shot: mark as triggered

            const fakeEvent = {
              blockNumber,
              transactionHash: null,
              dummy: true,
            };

            console.log(`[Executor] Injecting dummy Swap event for block ${blockNumber}, armed signal: ${signal}`);
            pool.emit(
              "Swap",
              lastSwap.sender,
              lastSwap.recipient,
              0n,                              // amount0 (zero; signal is forced)
              0n,                              // amount1
              BigInt(lastSwap.sqrtPriceX96),   // real price data for valid midPrice
              lastSwap.liquidity != null ? BigInt(lastSwap.liquidity) : 0n, // historical swaps lack liquidity
              Number(lastSwap.tick),
              fakeEvent
            );
          }
        }
        // ── End manual signal mode ───────────────────────────────────

        // ── Injected signal mode: inject swap at BPS offset from mean ──
        // Similar to armed signal, but injects at a COMPUTED price and lets
        // the pipeline determine the signal naturally (no forced signal).
        else if (this.injectedSignal?.armed) {
          startCycle('INJECTED_SIGNAL', this.config.pairIndex);

          if (!this.swapSubscription) {
            console.warn('[Executor] Cannot inject swap: swapSubscription not set');
            return;
          }
          const { pool } = this.swapSubscription;
          const lastSwap = this.dataStore.getSwaps().at(-1);

          if (lastSwap) {
            this.injectedSignal.armed = false; // One-shot: mark as triggered

            const fakeEvent = {
              blockNumber,
              transactionHash: null,
              dummy: true,
            };

            console.log(
              `[Executor] Injecting swap at ${this.injectedSignal.bpsDiff > 0 ? '+' : ''}${this.injectedSignal.bpsDiff} BPS ` +
              `from mean for block ${blockNumber}, target midPrice=${this.injectedSignal.targetMidPrice.toFixed(8)}`
            );
            pool.emit(
              "Swap",
              lastSwap.sender,
              lastSwap.recipient,
              0n,
              0n,
              this.injectedSignal.sqrtPriceX96,   // computed price at BPS offset
              lastSwap.liquidity != null ? BigInt(lastSwap.liquidity) : 0n,
              this.injectedSignal.tick,
              fakeEvent
            );
          }
        }
        // ── End injected signal mode ───────────────────────────────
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
   * Initialize Lido fetching: fetch initial data and start polling.
   */
  async initLidoFetching() {
    if (!this.requireLido || !this.lidoFetcher) return;

    try {
      // Ensure LidoFetcher is initialized
      if (!this.lidoFetcher.isInitialized()) {
        await this.lidoFetcher.initialize();
      }

      // Fetch initial Lido data
      const record = await this.lidoFetcher.fetchCurrent();
      await this.dataStore.appendLido(record);

      // Start polling - store each fetched record in DataStore
      this.lidoFetcher.startPolling(async (record) => {
        try {
          await this.dataStore.appendLido(record);
        } catch (err) {
          console.error('[Executor] Failed to store Lido record:', err);
        }
      });
    } catch (err) {
      console.error('[Executor] initLidoFetching failed:', err);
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
        result = await this.signalExecutor.execute(cleanData, this.config, this.requireLido, execOptions);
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
   * For non-Lido mode: targetMidPrice = mu * (1 + bpsDiff/10000)
   * For Lido mode:     targetRatio = mu * (1 + bpsDiff/10000)
   *                    targetMidPrice = targetRatio * currentLidoPrice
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
    this.cleanDataManager.updateClean();
    const cleanData = this.cleanDataManager.getCleanData();
    if (!cleanData || cleanData.length < 2) {
      console.error('[Executor] injectSignal: insufficient clean data');
      return null;
    }

    const thresholdInfo = this.signalExecutor.getThresholdInfo(cleanData, this.config, this.requireLido);
    if (!thresholdInfo) {
      console.error('[Executor] injectSignal: unable to compute thresholds');
      return null;
    }

    // meanMidPrice is already Lido-adjusted (mu * lidoPrice) by getThresholdInfo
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

    // Convert midPrice → sqrtPriceX96
    // midPrice = (sqrtPriceX96 / 2^96)^2 → sqrtPriceX96 = sqrt(midPrice) * 2^96
    const sqrtPriceX96 = BigInt(Math.round(Math.sqrt(targetMidPrice) * (2 ** 96)));

    // Approximate tick: tick = floor(log(midPrice) / log(1.0001))
    const tick = Math.floor(Math.log(targetMidPrice) / Math.log(1.0001));

    // Compute expected signal at target price (what the pipeline will compute after inject)
    // targetValue in threshold space: mu * (1 + bpsDiff/10000)
    // Works for both Lido (ratio space) and non-Lido (price space) since mu is always in threshold space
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
    return this.signalExecutor.getThresholdInfo(cleanData, this.config, this.requireLido);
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
   * Stop all background processes (strategy timers, Lido polling, etc.).
   */
  stop() {
    // Stop strategy timers
    if (this.strategy.stopBinTick) {
      this.strategy.stopBinTick();
    }
    if (this.strategy.stop) {
      this.strategy.stop();
    }

    // Stop Lido polling
    if (this.lidoFetcher) {
      this.lidoFetcher.stopPolling();
    }
  }
}
