/**
 * Mean Revert Signal Module
 *
 * Provides mean reversion trading signal helpers and re-exports.
 *
 * For signal execution, use SignalExecutor directly:
 *   import { createSignalExecutor } from './SignalExecutor.js';
 *   const executor = createSignalExecutor();
 *   await executor.execute(cleanData, config, requireLido);
 */

import fs from 'fs';
import { PositionStateMachine } from './positionStateMachine.js';
import { ArithmeticMeanStrategy } from './strategies/mean/ArithmeticMeanStrategy.js';
import { Signal, Position, Action } from './constants.js';

// Re-export enums for convenience
export { Signal, Position, Action };

// Re-export SignalExecutor for direct use
export { SignalExecutor, createSignalExecutor } from './SignalExecutor.js';

// Shared instances for helper functions
const sharedStateMachine = new PositionStateMachine();
const sharedMeanStrategy = new ArithmeticMeanStrategy();

/**
 * Determine position based on provider-level position data.
 * Delegates to PositionStateMachine for the core logic.
 *
 * @param {LendingProviderManager} lendingProviderManager - Lending provider instance
 * @param {number} token0TargetLTV - Target LTV for token0 position for the active lending market
 * @param {number} token1TargetLTV - Target LTV for token1 position for the active lending market
 * @param {Object} [walletPosition] - Optional wallet balances { token0: { wallet }, token1: { wallet } }
 * @returns {string} - Position enum value
 */
export function determinePosition(lendingProviderManager, token0TargetLTV, token1TargetLTV, walletPosition = {}) {
  // Configure state machine with current LTVs
  sharedStateMachine.setTargetLTVs(token0TargetLTV, token1TargetLTV);

  // Get providers with non-zero positions and delegate to state machine
  const providers = lendingProviderManager.getNonZeroProviders();
  return sharedStateMachine.determinePosition(providers, walletPosition);
}

/**
 * Determine trading action based on current position and signal.
 * Delegates to PositionStateMachine for the core logic.
 *
 * @param {string} newPosition - Current position enum value
 * @param {string} newSignal - Trading signal enum value
 * @param {LendingProviderManager} lendingProviderManager - Provider manager for multi-market unwinding
 * @param {Object} walletPosition - Wallet balances for leverage calculation
 * @returns {string} - Action enum value
 */
export function determineAction(newPosition, newSignal, lendingProviderManager = null, walletPosition = null) {
  // For MULTI_MARKET, we need to determine which market to unwind
  let context = {};
  if (newPosition === Position.MULTI_MARKET) {
    if (!lendingProviderManager || !walletPosition) {
      throw new Error('[Action] MULTI_MARKET requires lendingProviderManager and walletPosition');
    }
    context.marketToUnwind = lendingProviderManager.selectMarketToUnwind(walletPosition);
  }

  // Delegate to state machine
  return sharedStateMachine.determineAction(newPosition, newSignal, context);
}

/**
 * Compute high/low thresholds and mean from historical data distribution.
 * Delegates to ArithmeticMeanStrategy for the core computation.
 *
 * @param {Array<Object>} cleanData - Bin-aligned merged data.
 * @param {Number} windowDays - Lookback window in days (cleanData is expected to be pre-filtered to this window).
 * @param {Number} highPct - Upper percentile (e.g. 95) - used when thresholdMethod is 'percentile'.
 * @param {Number} lowPct - Lower percentile (e.g. 5) - used when thresholdMethod is 'percentile'.
 * @param {Boolean} requireLido - DEPRECATED (ignored). Kept for backward compat.
 * @param {string|null} ratioFilePath - Optional file path to dump the filtered distribution for debugging.
 * @param {Object|null} cfg - Optional config object containing thresholdMethod, signalBps, and detrend for detrended thresholds.
 * @returns {{mu: number|null, thresholdHigh: number|null, thresholdLow: number|null, currentValue?: number, currentValuePercentile?: number, lastMidPrice?: number}}
 */
export function computeThresholds(cleanData, windowDays, highPct, lowPct, requireLido = false, ratioFilePath = null, cfg = null) {
  // Delegate to strategy (requireLido removed — use detrend instead)
  const result = sharedMeanStrategy.computeThresholds(cleanData, {
    highPct,
    lowPct,
    detrend: cfg?.detrendSymbols,
    thresholdMethod: cfg?.thresholdMethod,
    signalBps: cfg?.signalBps,
  });

  // Write filtered values to file for debugging (if path provided)
  if (ratioFilePath && result.mu !== null) {
    const values = sharedMeanStrategy.extractValues(cleanData, cfg?.detrendSymbols);
    const { filtered } = sharedMeanStrategy.getFilteredValues(values);
    const sortedValues = filtered.slice().sort((a, b) => a - b);
    const stream = fs.createWriteStream(ratioFilePath, { flags: 'w', encoding: 'utf8' });
    sortedValues.forEach(value => stream.write(value.toFixed(10) + '\n'));
    stream.end();
  }

  return result;
}
