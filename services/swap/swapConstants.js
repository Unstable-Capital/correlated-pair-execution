/**
 * Shared Swap Constants and Utilities
 *
 * Centralizes swap-related constants and utility functions used by both:
 * - services/swap/ (SlippageStrategy, SwapExecutor)
 * - aggregator/ (swapUtils, getComparedQuotes)
 *
 * This eliminates code duplication between the two modules.
 */

/**
 * Trade direction enum.
 */
export const TradeDirection = {
  TOKEN0_TO_TOKEN1: 'TOKEN0_TO_TOKEN1',
  TOKEN1_TO_TOKEN0: 'TOKEN1_TO_TOKEN0',
};

/**
 * Slippage bounds applied to all slippage calculations.
 */
export const SLIPPAGE_BOUNDS = {
  minSlippage: 0,    // No minimum — allow precise target-based slippage
  maxSlippage: 0.5,  // Maximum 0.5% (50 BPS)
};

/**
 * Map trading action to swap direction.
 *
 * @param {string} action - Trading action (LONG_TOKEN0, LONG_TOKEN1, etc.)
 * @returns {string|null} - TradeDirection value or null if unknown
 */
export function actionToSwapDirection(action) {
  if (!action) return null;

  // LONG_TOKEN0: borrow token1, swap token1 → token0
  // CLOSE_LONG_TOKEN1: withdraw token1, swap token1 → token0
  // WITHDRAW_AND_LONG_TOKEN0: withdraw supply + swap token1 → token0 (flash loan combined)
  // CLOSE_LONG_TOKEN1_AND_SUPPLY: swap token1 → token0 + supply (flash loan combined)
  if (action === 'LONG_TOKEN0' || action === 'CLOSE_LONG_TOKEN1' ||
      action === 'WITHDRAW_AND_LONG_TOKEN0' || action === 'CLOSE_LONG_TOKEN1_AND_SUPPLY') {
    return TradeDirection.TOKEN1_TO_TOKEN0;
  }

  // LONG_TOKEN1: borrow token0, swap token0 → token1
  // CLOSE_LONG_TOKEN0: withdraw token0, swap token0 → token1
  // WITHDRAW_AND_LONG_TOKEN1: withdraw supply + swap token0 → token1 (flash loan combined)
  // CLOSE_LONG_TOKEN0_AND_SUPPLY: swap token0 → token1 + supply (flash loan combined)
  if (action === 'LONG_TOKEN1' || action === 'CLOSE_LONG_TOKEN0' ||
      action === 'WITHDRAW_AND_LONG_TOKEN1' || action === 'CLOSE_LONG_TOKEN0_AND_SUPPLY') {
    return TradeDirection.TOKEN0_TO_TOKEN1;
  }

  return null;
}

/**
 * Check if action is buying token0 (swapping token1 for token0).
 *
 * @param {string} action - Trading action
 * @returns {boolean}
 */
export function isBuyingToken0(action) {
  return actionToSwapDirection(action) === TradeDirection.TOKEN1_TO_TOKEN0;
}

/**
 * Check if action is buying token1 (swapping token0 for token1).
 *
 * @param {string} action - Trading action
 * @returns {boolean}
 */
export function isBuyingToken1(action) {
  return actionToSwapDirection(action) === TradeDirection.TOKEN0_TO_TOKEN1;
}

/**
 * Calculate target price for targetBps slippage mode.
 *
 * The execution target is calculated relative to the signal:
 * - For BUY signals in BPS threshold mode: target = mean * (1 ± (signalBps + executionSignalBpsDiff)/10000)
 * - For MEAN_REVERT signals: target = mean * (1 ± executionSignalBpsDiff/10000)
 * - For percentile threshold mode with BUY: target = signalThresholdPrice * (1 ± executionSignalBpsDiff/10000)
 *
 * executionSignalBpsDiff semantics:
 * - Positive = stricter (require better price than signal)
 * - Negative = looser (accept worse price than signal)
 * - Zero = execute at signal price
 *
 * @param {Object} params
 * @param {number|null} params.meanPrice - Mean price for target calculation
 * @param {number} params.executionSignalBpsDiff - BPS adjustment from signal (can be negative)
 * @param {string} params.swapDirection - TradeDirection value
 * @param {boolean} [params.isMeanRevert=false] - Whether this is a mean revert signal
 * @param {string} [params.thresholdMethod='bps'] - 'bps' or 'percentile'
 * @param {number} [params.signalBps=0] - Signal BPS (for BPS threshold mode)
 * @param {number|null} [params.signalThresholdPrice=null] - Signal threshold price (for percentile mode)
 * @returns {{targetPrice: number|null, effectiveBps: number|null, warning: string|null, error: string|null}}
 */
export function calculateTargetPrice({
  meanPrice,
  executionSignalBpsDiff,
  swapDirection,
  isMeanRevert = false,
  thresholdMethod = 'bps',
  signalBps = 0,
  signalThresholdPrice = null,
}) {
  if (meanPrice === null || meanPrice === undefined) {
    return { targetPrice: null, effectiveBps: null, warning: 'meanPrice not set', error: null };
  }

  if (executionSignalBpsDiff === undefined || executionSignalBpsDiff === null) {
    return { targetPrice: null, effectiveBps: null, warning: null, error: 'executionSignalBpsDiff required' };
  }

  let effectiveBpsFromMean;
  let targetPrice;

  if (isMeanRevert) {
    // Mean revert: we're reverting TO the mean
    // executionSignalBpsDiff adjusts relative to the mean
    // Positive diff = require price beyond mean (stricter)
    // Negative diff = accept price before reaching mean (looser)
    effectiveBpsFromMean = executionSignalBpsDiff;
  } else {
    // Buy signal: we're executing at/near the signal threshold
    if (thresholdMethod === 'bps') {
      // BPS threshold mode: signal is at signalBps from mean
      // effectiveBps = signalBps + diff
      // Example: signalBps=5, diff=-1 → effectiveBps=4 (accept 4bps from mean)
      effectiveBpsFromMean = signalBps + executionSignalBpsDiff;
    } else {
      // Percentile threshold mode: signal threshold is at a percentile
      // Adjust the signal threshold price by the diff
      if (signalThresholdPrice !== null) {
        const diffFactor = executionSignalBpsDiff / 10000;

        if (swapDirection === TradeDirection.TOKEN1_TO_TOKEN0) {
          // Buying token0: want lower price
          // Positive diff = even lower (stricter), negative diff = higher (looser)
          targetPrice = signalThresholdPrice * (1 - diffFactor);
        } else if (swapDirection === TradeDirection.TOKEN0_TO_TOKEN1) {
          // Buying token1: want higher price
          // Positive diff = even higher (stricter), negative diff = lower (looser)
          targetPrice = signalThresholdPrice * (1 + diffFactor);
        } else {
          targetPrice = signalThresholdPrice;
        }

        // Calculate equivalent BPS from mean for logging
        const priceDiffFromMean = Math.abs(targetPrice - meanPrice) / meanPrice;
        effectiveBpsFromMean = priceDiffFromMean * 10000;

        return { targetPrice, effectiveBps: effectiveBpsFromMean, warning: null, error: null };
      }

      // Fallback: no threshold price, use diff from mean
      effectiveBpsFromMean = executionSignalBpsDiff;
    }
  }

  const bpsFactor = effectiveBpsFromMean / 10000;

  if (swapDirection === TradeDirection.TOKEN1_TO_TOKEN0) {
    // Swapping token1 → token0: want lower price (more token0 output per token1)
    // Price is token1/token0, so lower price means token0 is cheaper
    targetPrice = meanPrice * (1 - bpsFactor);
  } else if (swapDirection === TradeDirection.TOKEN0_TO_TOKEN1) {
    // Swapping token0 → token1: want higher price (more token1 output per token0)
    // Price is token1/token0, so higher price means token1 is more valuable
    targetPrice = meanPrice * (1 + bpsFactor);
  } else {
    // No swap direction - use mean as target
    targetPrice = meanPrice;
  }

  return { targetPrice, effectiveBps: effectiveBpsFromMean, warning: null, error: null };
}

/**
 * Check if a quote price meets the target price threshold.
 *
 * @param {number} quotePrice - The price from the aggregator quote
 * @param {number} targetPrice - The calculated target price
 * @param {string} swapDirection - TradeDirection value
 * @returns {boolean} - True if quote meets the target
 */
export function quoteMeetsTarget(quotePrice, targetPrice, swapDirection) {
  if (swapDirection === TradeDirection.TOKEN1_TO_TOKEN0) {
    // For TOKEN1_TO_TOKEN0: lower price is better, so quote must be <= target
    return quotePrice <= targetPrice;
  }
  // For TOKEN0_TO_TOKEN1: higher price is better, so quote must be >= target
  return quotePrice >= targetPrice;
}

/**
 * Apply slippage bounds to a calculated slippage value.
 *
 * @param {number} slippage - Raw slippage percentage
 * @returns {number} - Bounded slippage percentage
 */
export function applySlippageBounds(slippage) {
  return Math.max(SLIPPAGE_BOUNDS.minSlippage, Math.min(SLIPPAGE_BOUNDS.maxSlippage, slippage));
}

/**
 * Calculate slippage percentage for targetBps mode.
 *
 * @param {number} quotePrice - The price from the aggregator quote
 * @param {number} targetPrice - The calculated target price
 * @returns {number} - Slippage percentage, bounded by min/max
 */
export function calculateTargetBpsSlippage(quotePrice, targetPrice) {
  const rawSlippage = Math.abs((quotePrice - targetPrice) / quotePrice) * 100;
  return applySlippageBounds(rawSlippage);
}
