/**
 * Arithmetic mean strategy with MAD-based outlier removal.
 *
 * This is the original mean calculation strategy used by the executor.
 * It performs outlier removal in log space using Median Absolute Deviation (MAD),
 * then computes arithmetic mean and normal distribution thresholds.
 *
 * Key characteristics:
 * - Outlier removal in log space (handles multiplicative deviations)
 * - MAD scaled by 1.4826 for consistency with normal distribution
 * - Adaptive z-threshold starting at 3.5, incrementing by 0.5 up to 10
 * - Limits outlier removal to 1% of data
 * - Threshold calculation: percentile-based (normal distribution) or BPS-based
 */

import { MeanStrategy } from './MeanStrategy.js';
import jStat from 'jstat';

export class ArithmeticMeanStrategy extends MeanStrategy {
  /**
   * @param {Object} config
   * @param {number} [config.madScale=1.4826] - MAD scale factor
   * @param {number} [config.initialZ=3.5] - Initial z-threshold for outlier detection
   * @param {number} [config.zIncrement=0.5] - Z increment when too many outliers
   * @param {number} [config.maxZ=10] - Maximum z-threshold
   * @param {number} [config.maxRemovalRatio=0.01] - Maximum ratio of outliers to remove
   * @param {boolean} [config.skipOutlierRemoval=false] - Skip outlier removal entirely
   */
  constructor(config = {}) {
    super(config);
    this.madScale = config.madScale ?? 1.4826;
    this.initialZ = config.initialZ ?? 3.5;
    this.zIncrement = config.zIncrement ?? 0.5;
    this.maxZ = config.maxZ ?? 10;
    this.maxRemovalRatio = config.maxRemovalRatio ?? 0.01;
    this.skipOutlierRemoval = config.skipOutlierRemoval ?? false;
  }

  /**
   * Compute mean and thresholds with MAD-based outlier removal.
   * @param {Array<number>} values - Price values (must be positive)
   * @param {Object} params - Computation parameters
   * @param {number} params.highPct - Upper percentile (e.g., 95) - used when thresholdMethod is 'percentile'
   * @param {number} params.lowPct - Lower percentile (e.g., 5) - used when thresholdMethod is 'percentile'
   * @param {string} [params.thresholdMethod='percentile'] - 'percentile' or 'bps'
   * @param {number} [params.signalBps] - BPS value for thresholdMethod='bps'
   * @returns {{mu: number, thresholdHigh: number, thresholdLow: number, sigma: number, filteredCount: number, outlierCount: number, zThreshold: number}}
   */
  compute(values, params) {
    const { highPct, lowPct, thresholdMethod = 'percentile', signalBps } = params;

    // Pre-compute log space representations for robust MAD-based filtering
    const datapoints = values.map(value => ({
      value,
      logValue: Math.log(value),
    }));

    const logValues = datapoints.map(dp => dp.logValue);
    const median = jStat.median(logValues);
    const medianAbsDeviations = logValues.map(lv => Math.abs(lv - median));
    const mad = jStat.median(medianAbsDeviations);

    let zThreshold = this.initialZ;
    let filteredPoints = datapoints;
    let outliers = [];

    // Skip outlier removal if configured or if mad === 0 (perfectly stable dataset)
    if (this.skipOutlierRemoval) {
      console.log('[ArithmeticMeanStrategy] Outlier removal skipped (skipOutlierRemoval=true)');
    } else if (mad !== 0) {
      const scoredPoints = datapoints.map(dp => ({
        ...dp,
        z: (dp.logValue - median) / (this.madScale * mad),
      }));

      while (true) {
        filteredPoints = scoredPoints.filter(dp => Math.abs(dp.z) <= zThreshold);
        outliers = scoredPoints.filter(dp => Math.abs(dp.z) > zThreshold);
        const removalRatio = outliers.length / scoredPoints.length;

        if (removalRatio <= this.maxRemovalRatio) {
          break;
        }

        zThreshold += this.zIncrement;

        if (zThreshold > this.maxZ) {
          throw new Error(
            `[ArithmeticMeanStrategy] Outlier removal exceeds ${(this.maxRemovalRatio * 100).toFixed(2)}% ` +
            `(actual ${(removalRatio * 100).toFixed(2)}%) at z=${zThreshold}.`
          );
        }
      }
    }

    if (outliers.length > 0) {
      const outlierMsg = outliers
        .map(o => `${o.value.toFixed(10)} z=${o.z.toFixed(2)}`)
        .join(' | ');
      console.log(
        `[ArithmeticMeanStrategy] Removed ${outliers.length}/${datapoints.length} outliers ` +
        `using log-ratio z>${zThreshold.toFixed(1)}. (${outlierMsg})`
      );
    }

    const filteredValues = filteredPoints.map(dp => dp.value);

    // Compute arithmetic mean and standard deviation
    const mu = jStat.mean(filteredValues);
    const sigma = jStat.stdev(filteredValues, true);

    // Calculate thresholds
    let thresholdHigh, thresholdLow;

    if (thresholdMethod === 'bps') {
      if (!signalBps || signalBps <= 0) {
        throw new Error('[ArithmeticMeanStrategy] signalBps required and must be > 0 for thresholdMethod=bps');
      }
      const bpsFactor = signalBps / 10000;
      thresholdHigh = mu * (1 + bpsFactor);
      thresholdLow = mu * (1 - bpsFactor);
      console.log(
        `[ArithmeticMeanStrategy] BPS thresholds (signalBps=${signalBps}): ` +
        `µ=${mu.toFixed(6)}, low=${thresholdLow.toFixed(6)}, high=${thresholdHigh.toFixed(6)}, n=${filteredValues.length}`
      );
    } else {
      // Default: percentile-based thresholds
      thresholdHigh = jStat.normal.inv(highPct / 100, mu, sigma);
      thresholdLow = jStat.normal.inv(lowPct / 100, mu, sigma);
      console.log(
        `[ArithmeticMeanStrategy] µ=${mu.toFixed(6)}, ` +
        `low(${lowPct}%)=${thresholdLow.toFixed(6)}, high(${highPct}%)=${thresholdHigh.toFixed(6)}, n=${filteredValues.length}`
      );
    }

    return {
      mu,
      thresholdHigh,
      thresholdLow,
      sigma,
      filteredCount: filteredValues.length,
      outlierCount: outliers.length,
      zThreshold,
    };
  }

  /**
   * Get the filtered values for debugging/analysis.
   * @param {Array<number>} values - Price values
   * @returns {{filtered: Array<number>, outliers: Array<{value: number, z: number}>}}
   */
  getFilteredValues(values) {
    const datapoints = values.map(value => ({
      value,
      logValue: Math.log(value),
    }));

    const logValues = datapoints.map(dp => dp.logValue);
    const median = jStat.median(logValues);
    const medianAbsDeviations = logValues.map(lv => Math.abs(lv - median));
    const mad = jStat.median(medianAbsDeviations);

    if (mad === 0) {
      return { filtered: values, outliers: [] };
    }

    const scoredPoints = datapoints.map(dp => ({
      ...dp,
      z: (dp.logValue - median) / (this.madScale * mad),
    }));

    let zThreshold = this.initialZ;
    while (true) {
      const outliers = scoredPoints.filter(dp => Math.abs(dp.z) > zThreshold);
      const removalRatio = outliers.length / scoredPoints.length;

      if (removalRatio <= this.maxRemovalRatio || zThreshold > this.maxZ) {
        const filtered = scoredPoints
          .filter(dp => Math.abs(dp.z) <= zThreshold)
          .map(dp => dp.value);
        const outlierList = outliers.map(dp => ({ value: dp.value, z: dp.z }));
        return { filtered, outliers: outlierList };
      }
      zThreshold += this.zIncrement;
    }
  }
}
