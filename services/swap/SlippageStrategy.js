/**
 * Slippage Strategy Interface and Implementations
 *
 * Defines the strategy pattern for calculating slippage parameters for swaps.
 * Different strategies can be used depending on market conditions and trading goals.
 *
 * Strategies:
 * - AdaptiveSlippage: Traditional percentage-based slippage
 * - TargetBpsSlippage: Mean-reversion with BPS-based target price
 */

import { SlippageMethod, isMeanRevertSignal } from '../constants.js';
import {
  isBuyingToken0,
  isBuyingToken1,
  calculateTargetPrice,
  applySlippageBounds,
} from './swapConstants.js';

/**
 * Base class for slippage strategies.
 */
export class SlippageStrategy {
  constructor() {
    if (new.target === SlippageStrategy) {
      throw new Error('SlippageStrategy is abstract and cannot be instantiated directly');
    }
  }

  /**
   * Calculate slippage parameters for a swap.
   * @param {Object} params
   * @param {number} params.signalPrice - Current market price (token1/token0)
   * @param {string} params.action - Trading action (for direction)
   * @param {string} params.swapDirection - Direction of swap
   * @param {string} [params.signal] - Signal type (for mean revert vs buy distinction)
   * @returns {SlippageResult}
   */
  calculate(params) {
    throw new Error('calculate() must be implemented by subclass');
  }

  /**
   * Get the strategy method identifier.
   * @returns {string}
   */
  getMethod() {
    throw new Error('getMethod() must be implemented by subclass');
  }
}

/**
 * Adaptive slippage strategy.
 * Uses a fixed percentage slippage tolerance.
 */
export class AdaptiveSlippage extends SlippageStrategy {
  /**
   * @param {Object} [config]
   * @param {string} [config.defaultSlippage='0.5'] - Default slippage percentage
   * @param {string} [config.deleverageSlippage='0.5'] - Slippage for deleverage
   */
  constructor(config = {}) {
    super();
    this.defaultSlippage = config.defaultSlippage ?? '0.5';
    this.deleverageSlippage = config.deleverageSlippage ?? '0.5';
  }

  getMethod() {
    return SlippageMethod.ADAPTIVE;
  }

  calculate(params) {
    const { action } = params;

    // Use higher slippage for close-long (deleverage) operations
    const isCloseLong = action && action.includes('CLOSE_LONG');
    const slippage = isCloseLong ? this.deleverageSlippage : this.defaultSlippage;

    return {
      method: this.getMethod(),
      slippage,
      targetPrice: null, // No target price in adaptive mode
      toleranceBps: parseFloat(slippage) * 100, // Convert to BPS
    };
  }
}

/**
 * Target BPS slippage strategy.
 * Calculates target price based on signal-relative BPS adjustment.
 * Used for mean-reversion trading to capture specific price deviations.
 *
 * The execution target is calculated relative to the signal:
 * - For BUY signals in BPS threshold mode: target = mean * (1 ± (signalBps + executionSignalBpsDiff)/10000)
 * - For MEAN_REVERT signals: target = mean * (1 ± executionSignalBpsDiff/10000)
 * - For percentile threshold mode with BUY: target = signalThresholdPrice * (1 ± executionSignalBpsDiff/10000)
 */
export class TargetBpsSlippage extends SlippageStrategy {
  /**
   * @param {Object} config
   * @param {number} config.meanPrice - Mean price from historical data
   * @param {number} config.executionSignalBpsDiff - BPS adjustment from signal (can be negative)
   * @param {string} [config.thresholdMethod='bps'] - 'bps' or 'percentile'
   * @param {number} [config.signalBps=0] - Signal BPS (for BPS threshold mode)
   * @param {number} [config.signalThresholdPrice=null] - Signal threshold price (for percentile mode)
   */
  constructor(config) {
    super();
    if (!config.meanPrice || !Number.isFinite(config.meanPrice)) {
      throw new Error('[TargetBpsSlippage] meanPrice is required and must be finite');
    }
    if (config.executionSignalBpsDiff === undefined || !Number.isFinite(config.executionSignalBpsDiff)) {
      throw new Error('[TargetBpsSlippage] executionSignalBpsDiff is required and must be finite');
    }

    this.meanPrice = config.meanPrice;
    this.executionSignalBpsDiff = config.executionSignalBpsDiff;
    this.thresholdMethod = config.thresholdMethod ?? 'bps';
    this.signalBps = config.signalBps ?? 0;
    this.signalThresholdPrice = config.signalThresholdPrice ?? null;
  }

  getMethod() {
    return SlippageMethod.TARGET_BPS;
  }

  calculate(params) {
    const { signalPrice, action, signal } = params;

    // Use shared utility to determine swap direction from action
    const buyToken0 = isBuyingToken0(action);
    const buyToken1 = isBuyingToken1(action);

    // Determine swap direction for calculateTargetPrice
    let swapDir = null;
    if (buyToken0) {
      swapDir = 'TOKEN1_TO_TOKEN0';
    } else if (buyToken1) {
      swapDir = 'TOKEN0_TO_TOKEN1';
    }

    const isMeanRevert = isMeanRevertSignal(signal);

    // Use shared calculateTargetPrice utility with full signal context
    const { targetPrice: calculatedTarget, effectiveBps } = calculateTargetPrice({
      meanPrice: this.meanPrice,
      executionSignalBpsDiff: this.executionSignalBpsDiff,
      swapDirection: swapDir,
      isMeanRevert,
      thresholdMethod: this.thresholdMethod,
      signalBps: this.signalBps,
      signalThresholdPrice: this.signalThresholdPrice,
    });

    const targetPrice = calculatedTarget ?? this.meanPrice;

    // Calculate effective slippage from current to target
    const priceDiff = Math.abs(signalPrice - targetPrice);
    const rawSlippagePct = (priceDiff / signalPrice) * 100;
    const boundedSlippage = applySlippageBounds(rawSlippagePct);

    return {
      method: this.getMethod(),
      slippage: boundedSlippage.toFixed(2),
      targetPrice,
      toleranceBps: effectiveBps,
      meanPrice: this.meanPrice,
      executionSignalBpsDiff: this.executionSignalBpsDiff,
      thresholdMethod: this.thresholdMethod,
      signalBps: this.signalBps,
      isMeanRevert,
    };
  }
}

/**
 * Slippage calculation result.
 * @typedef {Object} SlippageResult
 * @property {string} method - Strategy method used
 * @property {string} slippage - Slippage percentage string
 * @property {number|null} targetPrice - Target execution price (if applicable)
 * @property {number} toleranceBps - Tolerance in basis points
 */

/**
 * Factory function to create appropriate slippage strategy.
 * @param {Object} config
 * @param {string} [config.slippageMethod='adaptive'] - Strategy method
 * @param {number} [config.meanPrice] - Mean price (required for targetBps)
 * @param {number} [config.executionSignalBpsDiff] - BPS adjustment from signal (required for targetBps)
 * @param {string} [config.thresholdMethod='bps'] - 'bps' or 'percentile'
 * @param {number} [config.signalBps=0] - Signal BPS (for BPS threshold mode)
 * @param {number} [config.signalThresholdPrice=null] - Signal threshold price (for percentile mode)
 * @returns {SlippageStrategy}
 */
export function createSlippageStrategy(config = {}) {
  const method = config.slippageMethod ?? SlippageMethod.ADAPTIVE;

  if (method === SlippageMethod.TARGET_BPS) {
    if (!config.meanPrice) {
      throw new Error('[createSlippageStrategy] meanPrice required for targetBps method');
    }
    if (config.executionSignalBpsDiff === undefined) {
      throw new Error('[createSlippageStrategy] executionSignalBpsDiff required for targetBps method');
    }
    return new TargetBpsSlippage({
      meanPrice: config.meanPrice,
      executionSignalBpsDiff: config.executionSignalBpsDiff,
      thresholdMethod: config.thresholdMethod,
      signalBps: config.signalBps,
      signalThresholdPrice: config.signalThresholdPrice,
    });
  }

  // Default to adaptive
  return new AdaptiveSlippage({
    defaultSlippage: config.defaultSlippage,
    deleverageSlippage: config.deleverageSlippage,
  });
}
