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
import { runWithLoggerContext, logMilestone } from './logger.js';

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
      console.log('[Executor] MANUAL SIGNAL MODE - automatic signals disabled, use REPL commands to trigger trades');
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
        // Skip if paused (REPL commands can still trigger cycles manually)
        if (this.paused) {
          return;
        }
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
    this.on('newBlock', (blockNumber) => {
      try {
        if (this.strategy.onNewBlock) {
          this.strategy.onNewBlock(blockNumber);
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
   * Get current threshold info without executing any action.
   * Useful for REPL display of signal state.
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
