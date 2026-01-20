/**
 * LidoFetcher - Fetches Lido staking ratio data from on-chain.
 *
 * Responsibilities:
 * - Initializes Lido contract connection
 * - Fetches current Lido price (shares/pooledEther ratio)
 * - Manages polling interval
 *
 * Does NOT handle:
 * - Data storage (that's DataStore)
 * - Data aggregation (that's Aggregator)
 *
 * This is a stepping stone toward a generic RatioSource interface.
 * Future ratio sources (Chainlink, other LSTs) can follow similar pattern.
 */

import { JsonRpcProvider, Contract } from 'ethers';
import { rpcUrl } from '../config/urls.js';
import { lidoAddress } from '../config/addresses.js';
import { lidoImplAbi } from '../config/abis/index.js';
import { wrapProviderSend } from './rateLimiter.js';
import { retry } from './retry.js';

export class LidoFetcher {
  /**
   * @param {Object} config
   * @param {string} [config.rpcQueueName] - Queue name for rate limiting (default: 'default')
   * @param {number} [config.pollIntervalMs] - Polling interval in ms (default: 10 minutes)
   */
  constructor(config = {}) {
    this.rpcQueueName = config.rpcQueueName ?? 'default';
    this.pollIntervalMs = config.pollIntervalMs ?? 10 * 60 * 1000; // 10 minutes

    this.lido = null;
    this.pollInterval = null;
    this.initialized = false;
  }

  /**
   * Initialize the Lido contract connection.
   * Must be called before fetchCurrent() or startPolling().
   */
  async initialize() {
    if (this.initialized) return;

    try {
      // Lido is on mainnet only
      const provider = new JsonRpcProvider(rpcUrl['mainnet']);
      wrapProviderSend(provider, { queueName: this.rpcQueueName });
      this.lido = new Contract(lidoAddress, lidoImplAbi, provider);
      this.initialized = true;
      console.log('[LidoFetcher] Initialized');
    } catch (err) {
      console.error('[LidoFetcher] Failed to initialize:', err);
      throw err;
    }
  }

  /**
   * Fetch current Lido data from on-chain.
   * @returns {Promise<{timestamp: number, blockNumber: number, totalPooledEther: number, totalShares: number, lidoPrice: number}>}
   */
  async fetchCurrent() {
    if (!this.initialized) {
      throw new Error('[LidoFetcher] Not initialized. Call initialize() first.');
    }

    try {
      // Fetch block number, pooled ether, and shares in parallel
      const [blockNumber, pooled, shares] = await Promise.all([
        retry(() => this.lido.runner.provider.getBlockNumber(), {
          label: '[LidoFetcher] getBlockNumber',
        }),
        retry(() => this.lido.getTotalPooledEther(), {
          label: '[LidoFetcher] getTotalPooledEther',
        }),
        retry(() => this.lido.getTotalShares(), {
          label: '[LidoFetcher] getTotalShares',
        }),
      ]);

      const totalPooledEther = Number(pooled.toString());
      const totalShares = Number(shares.toString());

      // Validate numeric values are finite
      if (!Number.isFinite(totalPooledEther) || !Number.isFinite(totalShares)) {
        throw new Error(`[LidoFetcher] Invalid data: totalPooledEther=${totalPooledEther}, totalShares=${totalShares}`);
      }

      // Validate denominator before division - zero would indicate corrupt RPC response
      if (totalPooledEther === 0) {
        throw new Error('[LidoFetcher] totalPooledEther is zero - invalid on-chain state');
      }

      const lidoPrice = totalShares / totalPooledEther;
      const timestamp = Math.floor(Date.now() / 1000);

      console.log(`[LidoFetcher] Fetched: price=${lidoPrice.toFixed(6)} @block=${blockNumber}`);

      return { timestamp, blockNumber, totalPooledEther, totalShares, lidoPrice };
    } catch (err) {
      console.error('[LidoFetcher] fetchCurrent failed:', err);
      throw err;
    }
  }

  /**
   * Start polling for Lido data at configured interval.
   * @param {Function} callback - Called with fetched data: (record) => void
   */
  startPolling(callback) {
    if (!this.initialized) {
      throw new Error('[LidoFetcher] Not initialized. Call initialize() first.');
    }
    if (this.pollInterval) {
      console.warn('[LidoFetcher] Polling already started');
      return;
    }

    const poll = async () => {
      try {
        const record = await this.fetchCurrent();
        callback(record);
      } catch (err) {
        console.error('[LidoFetcher] Polling error:', err);
        // Non-breaking: continue polling
      }
    };

    this.pollInterval = setInterval(poll, this.pollIntervalMs);
    console.log(`[LidoFetcher] Started polling every ${this.pollIntervalMs / 1000}s`);
  }

  /**
   * Stop polling.
   */
  stopPolling() {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
      console.log('[LidoFetcher] Stopped polling');
    }
  }

  /**
   * Check if initialized.
   * @returns {boolean}
   */
  isInitialized() {
    return this.initialized;
  }

  /**
   * Check if polling is active.
   * @returns {boolean}
   */
  isPolling() {
    return this.pollInterval !== null;
  }
}
