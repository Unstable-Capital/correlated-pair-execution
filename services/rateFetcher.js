/**
 * RateFetcher - Generic exchange rate fetcher for yield-bearing tokens.
 *
 * Replaces the single-token LidoFetcher with a configurable multi-token
 * fetcher that batches all rate reads into a single Multicall3 call.
 *
 * Responsibilities:
 * - Validates requested tokens against RATE_TOKENS config
 * - Fetches current exchange rates via multicall (one RPC round-trip)
 * - Manages polling interval
 *
 * Does NOT handle:
 * - Data storage (that's DataStore)
 * - Data aggregation (that's Aggregator)
 */

import { RATE_TOKENS, getRateTokenConfig } from '../config/rateTokens.js';
import { multicall } from './multicall.js';
import { retry } from './retry.js';

// Multicall3 has getCurrentBlockTimestamp() at the canonical address on all chains.
const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MULTICALL3_TIMESTAMP_ABI = [
  {
    name: 'getCurrentBlockTimestamp',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: 'timestamp', type: 'uint256' }],
  },
];

export class RateFetcher {
  /**
   * @param {Object} config
   * @param {string[]} config.tokens - Symbols from RATE_TOKENS to fetch (e.g., ['wstETH', 'rETH'])
   * @param {number} [config.pollIntervalMs=600000] - Polling interval in ms (default 10 min)
   * @param {string} [config.chain='mainnet'] - Chain to read from
   */
  constructor(config = {}) {
    if (!config.tokens || config.tokens.length === 0) {
      throw new Error('[RateFetcher] config.tokens is required and must not be empty');
    }

    this.tokens = config.tokens;
    this.pollIntervalMs = config.pollIntervalMs ?? 10 * 60 * 1000; // 10 minutes
    this.chain = config.chain ?? 'mainnet';

    this.provider = null;
    this.pollInterval = null;
    this.initialized = false;
    this.tokenConfigs = new Map(); // symbol -> RATE_TOKENS entry
    this._subscribers = [];
    this._initialFetchPromise = null;
  }

  /**
   * Initialize provider and validate all tokens exist in RATE_TOKENS.
   * @param {import('ethers').Provider} provider - Primary provider for this chain
   * @param {Map<string, import('ethers').Provider>} [crossChainProviders] - Providers for other chains (for sourceChain overrides)
   */
  async initialize(provider, crossChainProviders) {
    if (this.initialized) return;

    if (!provider) {
      throw new Error('[RateFetcher] A provider is required');
    }

    // Validate all requested tokens exist in RATE_TOKENS for this chain
    for (const symbol of this.tokens) {
      const tokenConfig = getRateTokenConfig(symbol, this.chain);
      if (!tokenConfig) {
        throw new Error(
          `[RateFetcher] Unknown token "${symbol}" for chain "${this.chain}". Available: ${Object.keys(RATE_TOKENS).join(', ')}`
        );
      }
      if (!tokenConfig.rateSource || !tokenConfig.method || !tokenConfig.abi) {
        throw new Error(
          `[RateFetcher] Token "${symbol}" is missing required fields (rateSource, method, abi)`
        );
      }
      this.tokenConfigs.set(symbol, tokenConfig);
    }

    this.provider = provider;
    this._crossChainProviders = crossChainProviders ?? new Map();
    this.initialized = true;
    const crossChainTokens = this.tokens.filter(s => getRateTokenConfig(s, this.chain)?.sourceChain);
    console.log(
      `[RateFetcher] Initialized for chain=${this.chain}, tokens=[${this.tokens.join(', ')}]` +
      (crossChainTokens.length ? ` (cross-chain: ${crossChainTokens.join(', ')})` : '')
    );
  }

  /**
   * Fetch current rates for all configured tokens via a single Multicall3 call.
   * @returns {Promise<Map<string, { rate: number, blockNumber: number, timestamp: number }>>}
   */
  async fetchCurrent() {
    if (!this.initialized) {
      throw new Error('[RateFetcher] Not initialized. Call initialize() first.');
    }

    // Split tokens by provider: local chain vs cross-chain (sourceChain override)
    const localCalls = [];
    const crossChainGroups = new Map(); // sourceChain -> calls[]

    for (const [symbol, tokenConfig] of this.tokenConfigs) {
      const call = {
        name: symbol,
        target: tokenConfig.rateSource,
        abi: tokenConfig.abi,
        method: tokenConfig.method,
        args: tokenConfig.args || [],
        allowFailure: true,
      };
      if (tokenConfig.sourceChain && tokenConfig.sourceChain !== this.chain) {
        const sc = tokenConfig.sourceChain;
        if (!crossChainGroups.has(sc)) crossChainGroups.set(sc, []);
        crossChainGroups.get(sc).push(call);
      } else {
        localCalls.push(call);
      }
    }

    // Local multicall (this chain's provider)
    localCalls.push({
      name: '__blockTimestamp',
      target: MULTICALL3_ADDRESS,
      abi: MULTICALL3_TIMESTAMP_ABI,
      method: 'getCurrentBlockTimestamp',
      args: [],
      allowFailure: false,
    });

    const fetchPromises = [
      retry(
        () => multicall(this.provider, localCalls, { context: 'RateFetcher' }),
        { retries: 3, delayMs: 1000, factor: 2, label: '[RateFetcher] multicall' },
      ),
    ];

    // Cross-chain multicalls (other chain providers)
    for (const [sourceChain, calls] of crossChainGroups) {
      const ccProvider = this._crossChainProviders?.get(sourceChain);
      if (!ccProvider) {
        console.warn(`[RateFetcher] No provider for sourceChain=${sourceChain}, skipping: ${calls.map(c => c.name).join(', ')}`);
        continue;
      }
      calls.push({
        name: `__blockTimestamp_${sourceChain}`,
        target: MULTICALL3_ADDRESS,
        abi: MULTICALL3_TIMESTAMP_ABI,
        method: 'getCurrentBlockTimestamp',
        args: [],
        allowFailure: false,
      });
      fetchPromises.push(
        retry(
          () => multicall(ccProvider, calls, { context: `RateFetcher:${sourceChain}` }),
          { retries: 3, delayMs: 1000, factor: 2, label: `[RateFetcher] multicall:${sourceChain}` },
        ),
      );
    }

    const results_arr = await Promise.all(fetchPromises);
    const values = {};
    const errors = {};
    let blockNumber;
    for (const r of results_arr) {
      Object.assign(values, r.values);
      Object.assign(errors, r.errors);
      if (!blockNumber) blockNumber = r.blockNumber;
    }

    const timestamp = values.__blockTimestamp != null
      ? Number(values.__blockTimestamp)
      : Math.floor(Date.now() / 1000);

    // Build results map
    const results = new Map();

    for (const [symbol, tokenConfig] of this.tokenConfigs) {
      if (errors[symbol]) {
        console.error(`[RateFetcher] Failed to fetch ${symbol}: ${errors[symbol]}`);
        continue;
      }

      try {
        const rawValue = values[symbol];
        if (rawValue == null) {
          console.error(`[RateFetcher] No value returned for ${symbol}`);
          continue;
        }

        // For tokens with answerIndex (e.g., Chainlink aggregators that return tuples),
        // extract the specific element from the decoded result.
        let normalizable = rawValue;
        if (tokenConfig.answerIndex != null) {
          normalizable = rawValue[tokenConfig.answerIndex];
        }

        const decimals = tokenConfig.decimals ?? 18;
        const rate = Number(normalizable) / Math.pow(10, decimals);

        if (!Number.isFinite(rate) || rate <= 0) {
          console.error(
            `[RateFetcher] Invalid rate for ${symbol}: ${rate} (raw=${normalizable})`
          );
          continue;
        }

        results.set(symbol, { rate, blockNumber, timestamp });
      } catch (err) {
        console.error(`[RateFetcher] Error processing ${symbol}:`, err);
      }
    }

    if (results.size > 0) {
      const summary = [...results.entries()]
        .map(([sym, r]) => `${sym}=${r.rate.toFixed(6)}`)
        .join(', ');
      console.log(`[RateFetcher] Fetched: ${summary} @block=${blockNumber}`);
    }

    return results;
  }

  /**
   * Subscribe to polled rate updates.
   * @param {Function} callback - Called with Map<string, { rate, blockNumber, timestamp }>
   * @returns {Function} Unsubscribe function (safe to call multiple times)
   */
  subscribe(callback) {
    this._subscribers.push(callback);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      const idx = this._subscribers.indexOf(callback);
      if (idx !== -1) this._subscribers.splice(idx, 1);
      if (this._subscribers.length === 0) this.stopPolling();
    };
  }

  /**
   * Notify all subscribers with results. Uses snapshot to avoid mutation during iteration.
   * @param {Map} results
   * @private
   */
  _notifySubscribers(results) {
    for (const cb of [...this._subscribers]) {
      try { cb(results); } catch (err) { console.error('[RateFetcher] Subscriber error:', err); }
    }
  }

  /**
   * Fetch current rates, deduplicating concurrent callers. Clears cache on failure to allow retry.
   * @returns {Promise<Map<string, { rate: number, blockNumber: number, timestamp: number }>>}
   */
  async fetchCurrentOnce() {
    if (!this._initialFetchPromise) {
      this._initialFetchPromise = this.fetchCurrent().catch(err => {
        this._initialFetchPromise = null;
        throw err;
      });
    }
    return this._initialFetchPromise;
  }

  /**
   * Start polling. Idempotent — safe to call from multiple executors.
   * Notifies all registered subscribers on each poll tick.
   */
  startPolling() {
    if (!this.initialized) {
      throw new Error('[RateFetcher] Not initialized. Call initialize() first.');
    }
    if (this.pollInterval) return; // already polling

    const poll = async () => {
      try {
        const results = await this.fetchCurrent();
        this._notifySubscribers(results);
      } catch (err) {
        console.error('[RateFetcher] Polling error:', err);
      }
    };

    this.pollInterval = setInterval(poll, this.pollIntervalMs);
    console.log(
      `[RateFetcher] Started polling every ${this.pollIntervalMs / 1000}s for [${this.tokens.join(', ')}]`
    );
  }

  /**
   * Stop polling. Called internally when last subscriber unsubscribes.
   */
  stopPolling() {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
      console.log('[RateFetcher] Stopped polling');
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
