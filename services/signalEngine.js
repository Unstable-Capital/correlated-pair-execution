/**
 * SignalEngine - Computes trading signals from clean aggregated data.
 *
 * Responsibilities:
 * - Computes thresholds (mu, high, low) using mean strategy
 * - Determines trading signal based on current value vs thresholds
 * - Writes debug files (filtered values)
 *
 * Does NOT handle:
 * - Raw data storage (that's DataStore)
 * - Data aggregation (that's Aggregator)
 * - Position determination (that's in meanRevertSignal.js)
 * - Action execution (that's in actionExecutor.js)
 */

import fs from 'fs';

// Signal enum
export const Signal = {
  TOKEN0_BUY: 'TOKEN0_BUY',
  TOKEN1_MEAN_REVERT: 'TOKEN1_MEAN_REVERT',
  TOKEN0_MEAN_REVERT: 'TOKEN0_MEAN_REVERT',
  TOKEN1_BUY: 'TOKEN1_BUY',
};

/**
 * Standalone function: Determine trading signal based on current value relative to thresholds.
 * This is a stateless pure function that can be imported directly without instantiating SignalEngine.
 * @param {number} thresholdHigh - Upper threshold value
 * @param {number} thresholdLow - Lower threshold value
 * @param {number} mu - Mean value
 * @param {number} currentValue - Current market value
 * @returns {string} - Signal enum value
 * @throws {Error} - If unable to determine signal due to invalid parameters
 */
export function determineSignal(thresholdHigh, thresholdLow, mu, currentValue) {
  // Validate inputs
  if (typeof thresholdHigh !== 'number' || typeof thresholdLow !== 'number' ||
      typeof mu !== 'number' || typeof currentValue !== 'number') {
    throw new Error('[SignalEngine] All parameters must be numbers');
  }

  if (thresholdHigh <= thresholdLow) {
    throw new Error('[SignalEngine] thresholdHigh must be greater than thresholdLow');
  }

  if (mu < thresholdLow || mu > thresholdHigh) {
    throw new Error('[SignalEngine] mu must be between thresholdLow and thresholdHigh');
  }

  // Determine signal based on current value
  if (currentValue >= thresholdHigh) {
    console.log(`[SignalEngine] TOKEN1_BUY: price (${currentValue.toFixed(10)}) >= thresholdHigh (${thresholdHigh.toFixed(10)})`);
    return Signal.TOKEN1_BUY;
  } else if (currentValue >= mu && currentValue < thresholdHigh) {
    console.log(`[SignalEngine] TOKEN0_MEAN_REVERT: thresholdHigh (${thresholdHigh.toFixed(10)}) > price (${currentValue.toFixed(10)}) >= mu (${mu.toFixed(10)})`);
    return Signal.TOKEN0_MEAN_REVERT;
  } else if (currentValue > thresholdLow && currentValue < mu) {
    console.log(`[SignalEngine] TOKEN1_MEAN_REVERT: mu (${mu.toFixed(10)}) > price (${currentValue.toFixed(10)}) > thresholdLow (${thresholdLow.toFixed(10)})`);
    return Signal.TOKEN1_MEAN_REVERT;
  } else if (currentValue <= thresholdLow) {
    console.log(`[SignalEngine] TOKEN0_BUY: price (${currentValue.toFixed(10)}) <= thresholdLow (${thresholdLow.toFixed(10)})`);
    return Signal.TOKEN0_BUY;
  }

  // This should never be reached
  throw new Error(`[SignalEngine] Unable to categorize price (${currentValue}) with thresholds`);
}

export class SignalEngine {
  /**
   * @param {Object} config
   * @param {Object} config.meanStrategy - Mean strategy instance (e.g., ArithmeticMeanStrategy)
   * @param {number} config.highPct - Upper percentile (e.g., 95)
   * @param {number} config.lowPct - Lower percentile (e.g., 5)
   * @param {boolean} config.requireLido - Whether to use Lido ratio mode
   * @param {string} [config.slippageMethod] - 'targetBps' for BPS-based thresholds
   * @param {number} [config.signalBps] - BPS value for targetBps method
   * @param {string} [config.ratioFilePath] - Optional path to write filtered values
   */
  constructor(config) {
    if (!config.meanStrategy) {
      throw new Error('[SignalEngine] config.meanStrategy is required');
    }
    if (config.highPct === undefined || config.lowPct === undefined) {
      throw new Error('[SignalEngine] config.highPct and config.lowPct are required');
    }

    this.meanStrategy = config.meanStrategy;
    this.highPct = config.highPct;
    this.lowPct = config.lowPct;
    this.requireLido = config.requireLido ?? false;
    this.slippageMethod = config.slippageMethod;
    this.signalBps = config.signalBps;
    this.ratioFilePath = config.ratioFilePath;
  }

  /**
   * Compute thresholds from clean data.
   * @param {Array<Object>} cleanData - Aggregated clean data records
   * @returns {{mu: number|null, thresholdHigh: number|null, thresholdLow: number|null, currentValue: number|null, currentValuePercentile: number|null, lastMidPrice: number|null}}
   */
  computeThresholds(cleanData) {
    const result = this.meanStrategy.computeThresholds(cleanData, {
      highPct: this.highPct,
      lowPct: this.lowPct,
      requireLido: this.requireLido,
      slippageMethod: this.slippageMethod,
      signalBps: this.signalBps,
    });

    // Write filtered values to file for debugging (if path provided)
    if (this.ratioFilePath && result.mu !== null) {
      this.writeFilteredValues(cleanData);
    }

    return result;
  }

  /**
   * Write filtered values to file for debugging.
   * @param {Array<Object>} cleanData - Aggregated clean data records
   */
  writeFilteredValues(cleanData) {
    const values = this.meanStrategy.extractValues(cleanData, this.requireLido);
    const { filtered } = this.meanStrategy.getFilteredValues(values);
    const sortedValues = filtered.slice().sort((a, b) => a - b);
    const stream = fs.createWriteStream(this.ratioFilePath, { flags: 'w', encoding: 'utf8' });
    sortedValues.forEach(value => stream.write(value.toFixed(10) + '\n'));
    stream.end();
  }

  /**
   * Determine trading signal based on current value relative to thresholds.
   * Delegates to the standalone determineSignal function.
   * @param {number} thresholdHigh - Upper threshold value
   * @param {number} thresholdLow - Lower threshold value
   * @param {number} mu - Mean value
   * @param {number} currentValue - Current market value
   * @returns {string} - Signal enum value
   * @throws {Error} - If unable to determine signal due to invalid parameters
   */
  determineSignal(thresholdHigh, thresholdLow, mu, currentValue) {
    return determineSignal(thresholdHigh, thresholdLow, mu, currentValue);
  }

  /**
   * Convenience method: compute thresholds and determine signal in one call.
   * @param {Array<Object>} cleanData - Aggregated clean data records
   * @returns {{thresholds: Object, signal: string|null}} - Thresholds and signal (null if insufficient data)
   */
  computeSignal(cleanData) {
    const thresholds = this.computeThresholds(cleanData);

    if (thresholds.mu === null || thresholds.currentValue === null) {
      console.log('[SignalEngine] Insufficient data to compute signal');
      return { thresholds, signal: null };
    }

    const signal = this.determineSignal(
      thresholds.thresholdHigh,
      thresholds.thresholdLow,
      thresholds.mu,
      thresholds.currentValue
    );

    return { thresholds, signal };
  }

  /**
   * Get mean price for execution (handles Lido mode conversion).
   * @param {Object} thresholds - Result from computeThresholds
   * @param {Array<Object>} cleanData - Clean data for getting current Lido price
   * @returns {number} - Mean price in Uniswap terms
   */
  getMeanPriceForExecution(thresholds, cleanData) {
    if (this.slippageMethod !== 'targetBps') {
      return thresholds.mu;
    }

    if (this.requireLido) {
      // In Lido mode, mu is mean ratio (lastMidPrice / lidoPrice)
      // Convert back to mean Uniswap price using current Lido price
      const currentLidoPrice = cleanData[cleanData.length - 1]?.lidoPrice;
      if (!currentLidoPrice || currentLidoPrice <= 0) {
        throw new Error('[SignalEngine] Current Lido price not available for targetBps mode');
      }
      const meanPrice = thresholds.mu * currentLidoPrice;
      console.log(`[SignalEngine] targetBps Lido mode: mean ratio=${thresholds.mu.toFixed(6)}, lido price=${currentLidoPrice.toFixed(6)}, mean uniswap price=${meanPrice.toFixed(6)}`);
      return meanPrice;
    }

    // Non-Lido mode: mu is already the mean Uniswap price
    console.log(`[SignalEngine] targetBps mode: mean uniswap price=${thresholds.mu.toFixed(6)}`);
    return thresholds.mu;
  }
}
