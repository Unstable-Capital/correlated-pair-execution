/**
 * Base class for mean calculation strategies.
 *
 * Mean strategies compute the central tendency and threshold values
 * from aggregated price data. Different strategies may use:
 * - Arithmetic mean with outlier removal
 * - Time-weighted average price (TWAP)
 * - Exponential moving average
 *
 * Each strategy must implement:
 * - compute(values, config): Calculate mean and thresholds from values
 */
export class MeanStrategy {
  /**
   * @param {Object} config - Strategy configuration
   */
  constructor(config) {
    if (new.target === MeanStrategy) {
      throw new Error('MeanStrategy is abstract and cannot be instantiated directly');
    }
    this.config = config;
    this._sigmaZeroWarned = new Set();
  }

  /**
   * Compute mean and thresholds from a set of values.
   * @param {Array<number>} values - Price values (ratios or raw prices)
   * @param {Object} params - Computation parameters
   * @param {number} params.highPct - Upper percentile (e.g., 95) - for thresholdMethod='percentile'
   * @param {number} params.lowPct - Lower percentile (e.g., 5) - for thresholdMethod='percentile'
   * @param {string} [params.thresholdMethod='percentile'] - 'percentile' or 'bps'
   * @param {number} [params.signalBps] - BPS value for thresholdMethod='bps'
   * @returns {{mu: number, thresholdHigh: number, thresholdLow: number, sigma: number, filteredCount: number, outlierCount: number}}
   */
  compute(values, params) {
    throw new Error('compute must be implemented by subclass');
  }

  /**
   * Extract values from clean data records.
   * Handles generic detrending and raw price mode.
   * @param {Array<Object>} cleanData - Aggregated clean data records
   * @param {Object|null} [detrend=null] - Generic detrend mode; when truthy, apply rate0/rate1 adjustment
   * @returns {Array<number>} - Extracted values
   */
  extractValues(cleanData, detrend = null) {
    const n = cleanData.length;
    // Support both CleanDataArray (typed arrays) and plain Array<Object> (tests/legacy)
    const isTyped = cleanData.midPrices != null;
    const values = [];
    if (detrend?.token0 || detrend?.token1) {
      for (let i = 0; i < n; i++) {
        const mp = isTyped ? cleanData.midPrices[i] : cleanData[i].lastMidPrice;
        const denom = isTyped ? cleanData.rate0[i] : (cleanData[i].rate0 ?? 1);
        const numer = isTyped ? cleanData.rate1[i] : (cleanData[i].rate1 ?? 1);
        if (mp > 0 && denom > 0) {
          const v = mp * numer / denom;
          if (v > 0) values.push(v);
        }
      }
    } else {
      for (let i = 0; i < n; i++) {
        const mp = isTyped ? cleanData.midPrices[i] : cleanData[i].lastMidPrice;
        if (mp > 0) values.push(mp);
      }
    }
    return values;
  }

  /**
   * Compute thresholds from clean data.
   * This is a convenience method that combines extractValues and compute.
   * @param {Array<Object>} cleanData - Aggregated clean data records
   * @param {Object} params - Computation parameters
   * @param {number} params.highPct - Upper percentile (for thresholdMethod='percentile')
   * @param {number} params.lowPct - Lower percentile (for thresholdMethod='percentile')
   * @param {string} [params.thresholdMethod='percentile'] - 'percentile' or 'bps'
   * @param {number} [params.signalBps] - BPS value for thresholdMethod='bps'
   * @returns {{mu: number|null, thresholdHigh: number|null, thresholdLow: number|null, currentValue: number|null, currentValuePercentile: number|null, lastMidPrice: number|null}}
   */
  computeThresholds(cleanData, params) {
    const values = this.extractValues(cleanData, params.detrend);

    if (values.length < 2) {
      console.log(`[MeanStrategy] Insufficient history. Found ${values.length} valid records.`);
      return {
        mu: null, thresholdHigh: null, thresholdLow: null,
        currentValue: null, currentValuePercentile: null, lastMidPrice: null,
      };
    }

    // Current value before filtering (might be an outlier)
    const currentValue = values[values.length - 1];
    const lastMidPrice = cleanData.midPrices
      ? (cleanData.midPrices[cleanData.length - 1] ?? null)
      : (cleanData[cleanData.length - 1]?.lastMidPrice ?? null);

    // Compute mean and thresholds using strategy-specific implementation
    const result = this.compute(values, params);

    // Calculate percentile of current value (guard against zero sigma)
    let currentValuePercentile = 50; // Default to median if sigma is 0
    if (result.sigma > 0) {
      const currentValueZ = (currentValue - result.mu) / result.sigma;
      const pct = this._normalCdf(currentValueZ) * 100;
      currentValuePercentile = Math.min(Math.max(pct, 0), 100);
    } else {
      const key = `${params.signalBps ?? 'default'}`;
      if (!this._sigmaZeroWarned.has(key)) {
        this._sigmaZeroWarned.add(key);
        console.warn(`[MeanStrategy] sigma is zero (signalBps=${key}), defaulting percentile to 50`);
      }
    }

    return {
      mu: result.mu,
      sigma: result.sigma,
      thresholdHigh: result.thresholdHigh,
      thresholdLow: result.thresholdLow,
      currentValue,
      currentValuePercentile,
      lastMidPrice,
    };
  }

  /**
   * Standard normal CDF approximation.
   * @param {number} z - Z-score
   * @returns {number} - Cumulative probability
   */
  _normalCdf(z) {
    // Approximation using error function
    const a1 = 0.254829592;
    const a2 = -0.284496736;
    const a3 = 1.421413741;
    const a4 = -1.453152027;
    const a5 = 1.061405429;
    const p = 0.3275911;

    const sign = z < 0 ? -1 : 1;
    z = Math.abs(z) / Math.sqrt(2);
    const t = 1.0 / (1.0 + p * z);
    const y = 1.0 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-z * z);
    return 0.5 * (1.0 + sign * y);
  }
}
