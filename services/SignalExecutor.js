/**
 * Signal Executor
 *
 * Encapsulates the complete signal execution flow for mean reversion trading.
 * This class provides:
 *
 * 1. Per-instance state (position, entryRatio) - no global mutable state
 * 2. Dependency injection for testability
 * 3. Clear separation of concerns via private methods
 * 4. Pluggable strategies and action handlers
 *
 * Position Caching:
 * - Caching is handled by TokenService and individual providers (not SignalExecutor)
 * - fetchPosition() returns cached data if available, fetches if not
 * - After successful actions, lower-level caches are invalidated for fresh data
 *
 * Usage:
 *   const executor = new SignalExecutor({ actionRegistry });
 *   await executor.execute(cleanData, config);
 *
 * Or with custom dependencies:
 *   const executor = new SignalExecutor({
 *     stateMachine: customStateMachine,
 *     meanStrategy: customStrategy,
 *     actionRegistry: customRegistry,
 *   });
 */

import { logTrade, logMilestone, logStructured } from './logger.js';
import { PositionStateMachine } from './positionStateMachine.js';
import { ArithmeticMeanStrategy } from './strategies/mean/ArithmeticMeanStrategy.js';
import { actionRegistry as defaultActionRegistry } from './actions/index.js';
import { Action } from './constants.js';
import { fetchPosition, fetchChainlinkEthUsd } from './utils.js';
import { applyPriorityFeeFloor } from '../config/gas.js';

export class SignalExecutor {
  /**
   * @param {Object} deps - Dependencies
   * @param {PositionStateMachine} [deps.stateMachine] - State machine for position/signal/action logic
   * @param {ArithmeticMeanStrategy} [deps.meanStrategy] - Strategy for computing thresholds
   * @param {ActionRegistry} [deps.actionRegistry] - Registry for executing actions
   */
  constructor(deps = {}) {
    this.stateMachine = deps.stateMachine ?? new PositionStateMachine();
    this.meanStrategy = deps.meanStrategy ?? new ArithmeticMeanStrategy();
    this.actionRegistry = deps.actionRegistry ?? defaultActionRegistry;

    // Per-instance state (not global)
    this.position = null;
    this.entryRatio = null;
  }

  /**
   * Main execution method - computes thresholds, determines action, and executes.
   *
   * Flow:
   * 1. Compute thresholds from price data (no position needed)
   * 2. Determine signal from thresholds (no position needed)
   * 3. Get position data (cached at lower levels - TokenService and providers)
   * 4. Determine position state and action
   * 5. Execute action (invalidates lower caches) or return NO_ACTION
   *
   * @param {Array<Object>} cleanData - Bin-aligned merged data
   * @param {Object} config - Runtime configuration
   * @param {boolean} [requireLido=false] - Whether to use Lido ratio mode
   * @param {Object} [options={}] - Additional options
   * @param {boolean} [options.dryRun=false] - If true, compute signals but skip execution
   * @param {string} [options.forcedSignal] - If provided, bypass signal calculation and use this signal (for testing)
   * @returns {Promise<{position: string, action: string, signal: string, thresholds?: Object}>}
   */
  async execute(cleanData, config, requireLido = false, options = {}) {
    const { dryRun = false, forcedSignal } = options;

    // Track successful tx hashes - defined outside try for access in catch block
    // Handlers push to this array when txs succeed
    const successfulTxHashes = [];
    let positionRefreshAttempted = false;

    try {
      // Step 1: Compute thresholds from price data (no position needed)
      logMilestone('COMPUTE_THRESHOLDS_START');
      const thresholds = this._computeThresholds(cleanData, config, requireLido);
      logMilestone('COMPUTE_THRESHOLDS_END');
      if (!thresholds) {
        throw new Error('[SignalExecutor] Unable to compute thresholds');
      }

      // Step 2: Prepare mean price for targetBps mode
      this._prepareMeanPrice(thresholds, cleanData, config, requireLido);

      // Step 3: Determine signal (no position data needed - only thresholds)
      // Allow forcedSignal to bypass calculation for testing
      let signal;
      if (forcedSignal) {
        signal = forcedSignal;
        console.log(`[SignalExecutor] Using forced signal: ${signal}`);
      } else {
        signal = this.stateMachine.determineSignal(
          thresholds.thresholdHigh,
          thresholds.thresholdLow,
          thresholds.mu,
          thresholds.currentValue
        );
      }
      logMilestone('SIGNAL_DETERMINED', {
        signal,
        bpsFromMean: thresholds.mu > 0
          ? ((thresholds.currentValue - thresholds.mu) / thresholds.mu) * 10000
          : null,
        currentValue: thresholds.currentValue,
        meanPrice: thresholds.mu,
      });

      // Step 4: Get position data (uses lower-level caches in TokenService and providers)
      const positionData = await this.getPositionData(config);

      // Step 5: Determine position state and action
      const { position, action, token0TargetLTV, token1TargetLTV } =
        this._determinePositionAndAction(positionData, signal, config);
      logMilestone('ACTION_DETERMINED', { position, action });

      // Step 6: Log non-trivial actions
      if (action !== Action.NO_ACTION) {
        logTrade(`Action: ${action}, Signal: ${signal}, Position: ${position}`);
        logStructured('SIGNAL', {
          blockNumber: thresholds.lastBlockNumber ?? null,
          signal,
          action,
          position,
          meanPrice: thresholds.mu,
          thresholdHigh: thresholds.thresholdHigh,
          thresholdLow: thresholds.thresholdLow,
          lastMidPrice: thresholds.lastMidPrice,
          currentValue: thresholds.currentValue,
          bpsFromMean: thresholds.mu > 0
            ? ((thresholds.currentValue - thresholds.mu) / thresholds.mu) * 10000
            : null,
        });
      }

      // Step 7: Execute the action (or skip)
      let result;
      let resultPositionData = positionData; // Default to pre-action position data
      if (action === Action.NO_ACTION) {
        // NO_ACTION: no execution needed, lower-level caches stay valid
        result = { position };
      } else if (dryRun) {
        console.log(`[SignalExecutor] DRY_RUN: Would execute ${action} - skipping`);
        // Dry-run doesn't change state
        result = { position };
      } else {
        // Execute the action (passes successfulTxHashes for tracking)
        result = await this._executeAction(
          { signal, position, action, token0TargetLTV, token1TargetLTV },
          thresholds,
          positionData,
          config,
          requireLido,
          successfulTxHashes
        );
        // Refresh position after successful action
        // Invalidate lower caches and fetch fresh data
        positionRefreshAttempted = true; // Track to avoid double-fetch in catch
        if (successfulTxHashes.length > 0) {
          this._invalidateLowerCaches(config);
          positionRefreshAttempted = true;
          const refreshedData = await this.getPositionData(config, {
            blockTag: result?.confirmedBlockNumber,
          });
          const refreshedPosition = this._determinePositionState(refreshedData, config);
          console.log(`[SignalExecutor] Position after ${action}: ${refreshedPosition}`);
          result = { ...result, position: refreshedPosition };
          resultPositionData = refreshedData;
          // Fire-and-forget nonce refetch for next cycle (has internal try/catch)
          this._refetchNonce(config);
        }
      }

      // Step 8: Update instance state
      this.position = result.position;

      return {
        position: result.position,
        positionData: resultPositionData, // Return for REPL display
        action,
        signal,
        thresholds: dryRun ? thresholds : undefined, // Include thresholds in dry-run for debugging
      };
    } catch (err) {
      // Check if any transaction succeeded before the error
      // (e.g., approve succeeded but swap failed, or first of multiple txs succeeded)
      if (successfulTxHashes.length > 0) {
        this._invalidateLowerCaches(config);
        // Refresh position so we know actual state after partial execution
        // Skip if error came from position refresh to avoid double-fetch
        if (!positionRefreshAttempted) {
          try {
            const refreshedData = await this.getPositionData(config);
            const refreshedPosition = this._determinePositionState(refreshedData, config);
            console.log(`[SignalExecutor] Position after error (partial execution): ${refreshedPosition}`);
            this.position = refreshedPosition;
          } catch (refreshErr) {
            console.warn('[SignalExecutor] Failed to refresh position after error:', refreshErr.message);
          }
        }
        // Fire-and-forget nonce refetch for next cycle (has internal try/catch)
        this._refetchNonce(config);
      }
      // No successful txs: quote failures, RPC errors - don't invalidate
      throw err;
    }
  }

  // ===========================================================================
  // POSITION CACHE MANAGEMENT (at lower levels)
  // ===========================================================================

  /**
   * Invalidate lower-level caches (TokenService, providers, nonce).
   * Called after successful action execution to ensure fresh data on next read.
   * Does NOT refetch - call _refetchCaches for that.
   * @private
   */
  _invalidateLowerCaches(config) {
    const { tokenService, lendingProviderManager, signer } = config;

    // Invalidate TokenService wallet cache (both legacy and granular)
    if (tokenService) {
      tokenService.invalidateCache();
    }

    // Invalidate all provider caches (both legacy and granular)
    if (lendingProviderManager) {
      lendingProviderManager.invalidateAllCaches();
    }

    // Invalidate nonce cache
    const provider = signer?.provider;
    if (provider && typeof provider.invalidateCachedNonce === 'function') {
      provider.invalidateCachedNonce();
    }

    console.log('[SignalExecutor] Lower-level caches invalidated');
  }

  /**
   * Refetch nonce cache for next cycle.
   * @private
   */
  async _refetchNonce(config) {
    const { signer } = config;
    const provider = signer?.provider;
    if (provider) {
      try {
        await provider.send('eth_getTransactionCount', [signer.address, 'pending']);
        console.log('[SignalExecutor] Nonce cache refreshed (fire-and-forget, appears after cycle)');
      } catch (err) {
        console.warn(`[SignalExecutor] Failed to refresh nonce cache (fire-and-forget): ${err.message}`);
      }
    }
  }

  /**
   * Manually invalidate lower-level caches.
   * Useful for external events that may have changed position (e.g., manual intervention).
   * @param {Object} config - Config containing tokenService and lendingProviderManager
   */
  invalidateCaches(config) {
    this._invalidateLowerCaches(config);
  }

  /**
   * Determine position state from position data.
   * @private
   */
  _determinePositionState(positionData, config) {
    const { lendingProviderManager } = config;
    const providers = lendingProviderManager.getNonZeroProviders();
    const walletPosition = {
      token0: { wallet: positionData.token0?.wallet ?? 0 },
      token1: { wallet: positionData.token1?.wallet ?? 0 },
    };
    return this.stateMachine.determinePosition(providers, walletPosition);
  }

  // ===========================================================================
  // PRIVATE METHODS
  // ===========================================================================

  /**
   * Compute thresholds and current value from clean data.
   * @private
   */
  _computeThresholds(cleanData, config, requireLido) {
    const { highPercentile, lowPercentile, thresholdMethod, signalBps } = config;

    const result = this.meanStrategy.computeThresholds(cleanData, {
      highPct: highPercentile,
      lowPct: lowPercentile,
      requireLido,
      lidoInvert: config.lidoInvert ?? false,
      thresholdMethod,
      signalBps,
    });

    if (result.mu === null || typeof result.currentValue !== 'number') {
      return null;
    }

    // Attach last block number from cleanData for structured logging
    const lastRecord = cleanData[cleanData.length - 1];
    result.lastBlockNumber = lastRecord?.blockNumber ?? null;

    const dataType = requireLido ? 'price ratio' : 'mid price';
    console.log(`[SignalExecutor] current ${dataType}=${result.currentValue.toFixed(6)}, pct=${result.currentValuePercentile?.toFixed(2) ?? 'N/A'}%`);

    return result;
  }

  /**
   * Prepare mean price from thresholds.
   *
   * In Lido mode, thresholds.mu is a ratio (lastMidPrice / lidoPrice), not an actual price.
   * This method converts the ratio back to an actual price for downstream use.
   *
   * Why this conversion matters:
   * - Signal determination compares currentValue to thresholdHigh/thresholdLow.
   *   Since all values are ratios, comparisons work correctly without conversion.
   * - Slippage calculation differs by mode:
   *   - targetBps: REQUIRES meanPrice to calculate targetPrice = meanPrice * (1 ± bps/10000)
   *   - adaptive/percentile: Uses fixed percentage slippage (0.5%, 1.0%), meanPrice not used
   *
   * We calculate meanPrice for all modes for logging/debugging consistency,
   * but it's only functionally required for targetBps mode.
   *
   * @private
   */
  _prepareMeanPrice(thresholds, cleanData, config, requireLido) {
    const isTargetBps = config.slippageMethod === 'targetBps';

    if (requireLido) {
      // In Lido mode, mu is the mean ratio - convert to mean uniswap price
      const currentLidoPrice = this._getCurrentLidoPrice(cleanData);

      if (!currentLidoPrice || currentLidoPrice <= 0) {
        if (isTargetBps) {
          throw new Error('[SignalExecutor] Current Lido price not available for targetBps mode');
        }
        // For non-targetBps modes, missing Lido price is not fatal - just skip meanPrice
        console.log('[SignalExecutor] Lido price not available, skipping meanPrice calculation');
        return;
      }

      // mu is mean ratio — convert back to mean uniswap price.
      // Normal: ratio = midPrice / lidoPrice → meanPrice = mu * lidoPrice
      // Inverted (wstETH is token0): ratio = midPrice * lidoPrice → meanPrice = mu / lidoPrice
      config.meanPrice = config.lidoInvert
        ? thresholds.mu / currentLidoPrice
        : thresholds.mu * currentLidoPrice;
      config.currentLidoPrice = currentLidoPrice;

      const modeLabel = isTargetBps ? 'targetBps' : config.slippageMethod || 'adaptive';
      console.log(
        `[SignalExecutor] ${modeLabel} Lido mode: mean ratio=${thresholds.mu.toFixed(6)}, ` +
        `lido price=${currentLidoPrice.toFixed(6)}, mean uniswap price=${config.meanPrice.toFixed(6)}`
      );
    } else {
      // Non-Lido mode: mu is already the mean uniswap price
      config.meanPrice = thresholds.mu;

      const modeLabel = isTargetBps ? 'targetBps' : config.slippageMethod || 'adaptive';
      console.log(`[SignalExecutor] ${modeLabel} mode: mean uniswap price=${config.meanPrice.toFixed(6)}`);
    }
  }

  /**
   * Extract current Lido price from clean data.
   * @private
   */
  _getCurrentLidoPrice(cleanData) {
    if (!cleanData || cleanData.length === 0) {
      return null;
    }
    return cleanData[cleanData.length - 1]?.lidoPrice;
  }

  /**
   * Get position data for best markets (wallet + protocol positions merged).
   * Uses multicall to batch all on-chain reads into a single RPC request.
   * Respects caching - only fetches data that isn't already cached.
   *
   * @param {Object} config - Config with tokenService, signer, lendingProviderManager
   * @param {Object} [options] - Options
   * @param {number} [options.blockTag] - Read at a specific block number
   * @returns {Promise<Object>} Merged position data
   */
  async getPositionData(config, { blockTag } = {}) {
    const { tokenService, signer, lendingProviderManager } = config;

    if (!tokenService) {
      throw new Error('[SignalExecutor] Missing required config: tokenService');
    }
    if (!lendingProviderManager) {
      throw new Error('[SignalExecutor] Missing required config: lendingProviderManager');
    }

    const providers = lendingProviderManager.getBestMarkets();
    if (providers.length === 0) {
      throw new Error('[SignalExecutor] No best markets set in LendingProviderManager');
    }

    return fetchPosition({
      tokenService,
      userAddress: signer.address,
      providers,
      signer,
      lendingProviderManager,
      blockTag,
    });
  }

  /**
   * Determine position state and action from position data and signal.
   * Signal is already determined before this call (signal-first approach).
   * @private
   */
  _determinePositionAndAction(positionData, signal, config) {
    const { lendingProviderManager } = config;

    // Get target LTVs from active market
    const activeTargetLtvs = lendingProviderManager.getActiveMarketTargetLtv();
    const token0TargetLTV = activeTargetLtvs.token0;
    const token1TargetLTV = activeTargetLtvs.token1;

    // Configure state machine
    this.stateMachine.setTargetLTVs(token0TargetLTV, token1TargetLTV);

    // Enable flashLoanMode for combined actions when flash loan is configured
    // (flashLoan: 'token0'|'token1'|'both' enables flashLoanMode, 'none' disables)
    const flashLoanEnabled = config.flashLoan && config.flashLoan !== 'none';
    this.stateMachine.setFlashLoanMode(flashLoanEnabled);

    // Build wallet position from aggregated data
    const walletPosition = {
      token0: { wallet: positionData.token0?.wallet ?? 0 },
      token1: { wallet: positionData.token1?.wallet ?? 0 },
    };

    // Determine position using provider-aware API
    const providers = lendingProviderManager.getNonZeroProviders();
    const position = this.stateMachine.determinePosition(providers, walletPosition);

    // Build context for multi-market scenarios
    let context = {};
    if (position === 'MULTI_MARKET') {
      context.marketToUnwind = lendingProviderManager.selectMarketToUnwind(walletPosition);
    }

    // Determine action
    const action = this.stateMachine.determineAction(position, signal, context);

    return { position, action, token0TargetLTV, token1TargetLTV };
  }

  /**
   * Execute the determined action via the action registry.
   * @private
   * @param {Object} transition - Action transition info
   * @param {Object} thresholds - Computed thresholds
   * @param {Object} positionData - Current position data
   * @param {Object} config - Execution config
   * @param {boolean} requireLido - Whether Lido mode is enabled
   * @param {Array<string>} successfulTxHashes - Mutable array to track successful tx hashes
   */
  async _executeAction(transition, thresholds, positionData, config, requireLido, successfulTxHashes) {
    const { tokenService, signer, lendingProviderManager, chain, approveToken } = config;
    const { action, signal, token0TargetLTV, token1TargetLTV } = transition;

    // Mark execution start for cycle profiling
    logMilestone('EXECUTION_START', { action });

    // Pre-fetch gas data in parallel with quote fetching (fires one RPC: getFeeData)
    // gasFetchPromise → used by handlers for tx fee overrides AND gas price for quote ranking
    // nativeTokenPriceUsdPromise → Chainlink ETH/USD, only fired when quoteNetGas=true
    const gasFetchPromise = applyPriorityFeeFloor(signer.provider.getFeeData(), chain);
    const nativeTokenPriceUsdPromise = config.quoteNetGas
      ? fetchChainlinkEthUsd(signer.provider, chain)
      : null;

    // Track first tx for profiling
    let firstTxLogged = false;

    // Build action context
    const actionContext = {
      tokenService,
      signer,
      lendingProviderManager,
      chain,
      approveToken,
      signalPrice: thresholds.lastMidPrice,
      signal,
      requireLido,
      cfg: config,

      // Mutable array to track successful transaction hashes
      // Handlers should push to this when a tx succeeds
      // Used to determine if cache should be invalidated (any successful tx = state changed)
      successfulTxHashes,

      // Pre-fetched gas data promise (runs in parallel with quote fetching)
      // Used for tx fee overrides (buildGasFeeOverrides) and gas price for quote ranking
      gasFetchPromise,

      // Pre-fetched Chainlink ETH/USD price for net-of-gas quote ranking
      // null when quoteNetGas=false (preserves current gross-output ranking)
      nativeTokenPriceUsdPromise,

      // Cycle profiling: call this before sending first transaction
      logFirstTx: () => {
        if (!firstTxLogged) {
          logMilestone('ETHERS_TX_SENT');
          firstTxLogged = true;
        }
      },

      // Callback for position re-checking during action execution
      getPositionData: async () => {
        return this.getPositionData(config);
      },

      determinePosition: (walletPosition = {}) => {
        this.stateMachine.setTargetLTVs(token0TargetLTV, token1TargetLTV);
        const providers = lendingProviderManager.getNonZeroProviders();
        return this.stateMachine.determinePosition(providers, walletPosition);
      },
    };

    return this.actionRegistry.execute(action, actionContext);
  }

  // ===========================================================================
  // STATE ACCESSORS
  // ===========================================================================

  /**
   * Get current position state (e.g., Position.NEUTRAL, Position.TOKEN0_FULLY_LEVERAGED).
   * This is the state machine's determined position, not position data.
   * @returns {string|null}
   */
  getPositionState() {
    return this.position;
  }

  /**
   * Get entry ratio (for Lido mode).
   * @returns {number|null}
   */
  getEntryRatio() {
    return this.entryRatio;
  }

  /**
   * Set entry ratio (called by action handlers on position entry).
   * @param {number} ratio
   */
  setEntryRatio(ratio) {
    this.entryRatio = ratio;
  }

  /**
   * Reset state (useful for testing or position closure).
   * Note: This only resets SignalExecutor state. Lower-level caches
   * (TokenService, providers) are managed separately.
   */
  reset() {
    this.position = null;
    this.entryRatio = null;
  }

  /**
   * Batch threshold computation: compute mu/sigma once per data slice,
   * derive thresholds for all bps values. Used by DC sweep to avoid
   * redundant WASM calls (195 → 13 per cycle).
   *
   * @param {Array<Object>} cleanData - Bin-aligned merged data
   * @param {Object} config - Configuration object (thresholdMethod must be 'bps')
   * @param {boolean} requireLido - Whether Lido data is required
   * @param {number[]} bpsArray - Array of signalBps values
   * @returns {Array<Object|null>} Array of threshold info objects (same shape as getThresholdInfo)
   */
  getThresholdInfoBatch(cleanData, config, requireLido, bpsArray) {
    try {
      const params = {
        highPct: config.highPercentile,
        lowPct: config.lowPercentile,
        requireLido,
        lidoInvert: config.lidoInvert ?? false,
        thresholdMethod: config.thresholdMethod ?? 'bps',
      };

      const batchResults = this.meanStrategy.computeThresholdsBatch(cleanData, params, bpsArray);

      // Compute meanMidPrice once (independent of bps)
      let meanMidPrice = batchResults[0]?.mu ?? null;
      if (requireLido && meanMidPrice != null) {
        const currentLidoPrice = this._getCurrentLidoPrice(cleanData);
        if (Number.isFinite(currentLidoPrice) && currentLidoPrice > 0) {
          meanMidPrice = config.lidoInvert
            ? meanMidPrice / currentLidoPrice
            : meanMidPrice * currentLidoPrice;
        } else {
          meanMidPrice = null;
        }
      }

      return batchResults.map((thresholds) => {
        if (thresholds.mu === null || typeof thresholds.currentValue !== 'number') {
          return null;
        }

        const computedSignal = this.stateMachine.determineSignal(
          thresholds.thresholdHigh,
          thresholds.thresholdLow,
          thresholds.mu,
          thresholds.currentValue
        );

        const distanceFromMean = thresholds.currentValue - thresholds.mu;
        const rangeHigh = thresholds.thresholdHigh - thresholds.mu;
        const rangeLow = thresholds.mu - thresholds.thresholdLow;
        let relativePosition;
        if (distanceFromMean >= 0) {
          relativePosition = rangeHigh > 0 ? (distanceFromMean / rangeHigh) * 100 : 0;
        } else {
          relativePosition = rangeLow > 0 ? (distanceFromMean / rangeLow) * 100 : 0;
        }

        return {
          thresholds: {
            mu: thresholds.mu,
            sigma: thresholds.sigma,
            thresholdHigh: thresholds.thresholdHigh,
            thresholdLow: thresholds.thresholdLow,
            lastMidPrice: thresholds.lastMidPrice,
          },
          meanMidPrice,
          currentValue: thresholds.currentValue,
          currentValuePercentile: thresholds.currentValuePercentile,
          computedSignal,
          relativePosition,
        };
      });
    } catch (error) {
      console.error('[SignalExecutor] getThresholdInfoBatch failed:', error.message);
      return null;
    }
  }

  /**
   * Get threshold analysis without executing any action.
   * Useful for REPL display of current signal state.
   *
   * @param {Array<Object>} cleanData - Bin-aligned merged data
   * @param {Object} config - Configuration object
   * @param {boolean} [requireLido=false] - Whether Lido data is required
   * @returns {{thresholds: Object, computedSignal: string, currentValue: number, percentile: number}|null}
   */
  getThresholdInfo(cleanData, config, requireLido = false) {
    try {
      const thresholds = this._computeThresholds(cleanData, config, requireLido);
      if (!thresholds) {
        return null;
      }

      // Compute the signal based on thresholds
      const computedSignal = this.stateMachine.determineSignal(
        thresholds.thresholdHigh,
        thresholds.thresholdLow,
        thresholds.mu,
        thresholds.currentValue
      );

      // Calculate where currentValue sits relative to thresholds
      const distanceFromMean = thresholds.currentValue - thresholds.mu;
      const rangeHigh = thresholds.thresholdHigh - thresholds.mu;
      const rangeLow = thresholds.mu - thresholds.thresholdLow;

      let relativePosition;
      if (distanceFromMean >= 0) {
        relativePosition = rangeHigh > 0 ? (distanceFromMean / rangeHigh) * 100 : 0;
      } else {
        relativePosition = rangeLow > 0 ? (distanceFromMean / rangeLow) * 100 : 0;
      }

      // Compute mean mid price (handles Lido ratio → actual price conversion)
      // In Lido mode, mu is a ratio (midPrice/lidoPrice) — convert to actual Uniswap price.
      // In non-Lido mode, mu is already the mean mid price.
      let meanMidPrice = thresholds.mu;
      if (requireLido) {
        const currentLidoPrice = this._getCurrentLidoPrice(cleanData);
        if (Number.isFinite(currentLidoPrice) && currentLidoPrice > 0) {
          meanMidPrice = config.lidoInvert
            ? thresholds.mu / currentLidoPrice
            : thresholds.mu * currentLidoPrice;
        } else {
          meanMidPrice = null; // mu is a ratio — not usable as a price without lidoPrice
        }
      }

      return {
        thresholds: {
          mu: thresholds.mu,
          sigma: thresholds.sigma,
          thresholdHigh: thresholds.thresholdHigh,
          thresholdLow: thresholds.thresholdLow,
          lastMidPrice: thresholds.lastMidPrice,
        },
        meanMidPrice, // mean in actual Uniswap price space (Lido-adjusted if applicable)
        currentValue: thresholds.currentValue,
        currentValuePercentile: thresholds.currentValuePercentile,
        computedSignal,
        relativePosition, // % of way from mean to threshold (positive = toward high, negative = toward low)
      };
    } catch (error) {
      console.error('[SignalExecutor] getThresholdInfo failed:', error.message);
      return null;
    }
  }
}

/**
 * Create a SignalExecutor with default dependencies.
 * @param {Object} [overrides] - Optional dependency overrides
 * @returns {SignalExecutor}
 */
export function createSignalExecutor(overrides = {}) {
  return new SignalExecutor(overrides);
}
