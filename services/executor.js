/**
 * Executor (Orchestrator) - Wires components together and handles triggers.
 *
 * Responsibilities:
 * - Wires DataStore, CleanDataManager, and signal function together
 * - Forwards events to strategy (newSwap, newBlock)
 * - Listens to strategy's 'dataReady' events to trigger pipeline
 * - Coordinates Lido fetching via LidoFetcher (if required)
 * - Coordinates the data flow: raw → clean → signal
 *
 * Does NOT handle:
 * - Raw data storage (delegated to DataStore)
 * - Data aggregation (delegated to CleanDataManager)
 * - Signal calculation (delegated to signal function)
 * - Lido fetching logic (delegated to LidoFetcher)
 * - Timing logic (delegated to strategy)
 */

import EventEmitter from 'events';
import { scheduleSerialDebounced } from './serialQueue.js';

export class Executor extends EventEmitter {
  /**
   * @param {Object} config
   * @param {Object} config.dataStore - DataStore instance for raw data
   * @param {Object} config.cleanDataManager - CleanDataManager instance for clean data
   * @param {Function} config.signalFn - Signal function (cleanData, requireLido, config) => void
   * @param {boolean} [config.requireLido] - Whether Lido data is required
   * @param {Object} [config.lidoFetcher] - LidoFetcher instance (required if requireLido=true)
   * @param {string} [config.queueName] - Queue name for serial debouncing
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
    if (!config.signalFn) {
      throw new Error('[Executor] config.signalFn is required');
    }

    this.config = config;
    this.dataStore = config.dataStore;
    this.cleanDataManager = config.cleanDataManager;
    this.signalFn = config.signalFn;
    this.strategy = config.cleanDataManager.strategy;

    this.requireLido = config.requireLido ?? false;
    this.queueName = String(config.queueName ?? 'runSignal');

    // LidoFetcher (optional, required if requireLido=true)
    this.lidoFetcher = config.lidoFetcher ?? null;

    if (this.requireLido && !this.lidoFetcher) {
      throw new Error('[Executor] config.lidoFetcher is required when requireLido=true');
    }

    console.log(
      `[Executor] Initializing with ${this.dataStore.getSwaps().length} swaps ` +
      `and ${this.dataStore.getLido().length} Lido records. Lido required: ${this.requireLido}`
    );

    // Initialize Lido fetching if required
    if (this.requireLido) {
      this.initLidoFetching();
    }

    // Build initial clean data
    this.cleanDataManager.buildClean();

    // Listen to strategy's 'dataReady' events
    if (this.strategy.on) {
      this.strategy.on('dataReady', (_event) => {
        scheduleSerialDebounced(this.queueName, Date.now(), () => this.runPipeline());
      });
    }

    // Handle newSwap events - forward to strategy
    this.on('newSwap', async swap => {
      try {
        // Append to data store
        await this.dataStore.appendSwap(swap);

        // Forward to strategy for timing decisions
        if (this.strategy.onSwap) {
          this.strategy.onSwap(swap);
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
   */
  async runPipeline() {
    try {
      this.cleanDataManager.updateClean();
      await this.signalFn(this.cleanDataManager.getCleanData(), this.requireLido, this.config);
    } catch (err) {
      console.error('[Executor] runPipeline failed:', err);
      // Non-breaking: continue
    }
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
