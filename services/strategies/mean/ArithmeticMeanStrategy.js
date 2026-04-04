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
 *
 * Performance optimizations:
 * - Compute total sums upfront, subtract outlier contributions (avoids O(n) filter pass)
 * - Sort indices by absDeviation - outlier indices at front for O(outlierCount) access
 * - Direct threshold calculation from sorted[maxOutliers] - no iteration over z values
 * - O(n) quickselect for log median
 * - Early exit when skipOutlierRemoval=true
 * - Typed arrays (Float64Array, Uint32Array) for better memory locality
 */

import { MeanStrategy } from './MeanStrategy.js';
import jStat from 'jstat';

/**
 * Quickselect algorithm for O(n) median finding.
 * Partitions array in-place and returns the k-th smallest element.
 * @param {Float64Array} arr - Array to select from (MUTATED)
 * @param {number} k - Index of element to find (0-based)
 * @returns {number} - The k-th smallest element
 */
function quickselect(arr, k) {
  let left = 0;
  let right = arr.length - 1;

  while (left < right) {
    // Choose pivot (median of three for better performance)
    const mid = (left + right) >> 1;
    if (arr[mid] < arr[left]) swap(arr, left, mid);
    if (arr[right] < arr[left]) swap(arr, left, right);
    if (arr[right] < arr[mid]) swap(arr, mid, right);

    const pivot = arr[mid];
    let i = left;
    let j = right;

    // Partition
    while (i <= j) {
      while (arr[i] < pivot) i++;
      while (arr[j] > pivot) j--;
      if (i <= j) {
        swap(arr, i, j);
        i++;
        j--;
      }
    }

    // Narrow search range
    if (j < k) left = i;
    if (k < i) right = j;
  }

  return arr[k];
}

function swap(arr, i, j) {
  const tmp = arr[i];
  arr[i] = arr[j];
  arr[j] = tmp;
}

/**
 * Compute median using quickselect (O(n) average).
 * @param {Float64Array} arr - Array (will be partially mutated)
 * @returns {number} - Median value
 */
function median(arr) {
  const n = arr.length;
  const mid = n >> 1;

  if (n % 2 === 1) {
    return quickselect(arr, mid);
  } else {
    // For even length, average of two middle elements
    const lower = quickselect(arr, mid - 1);
    const upper = quickselect(arr, mid);
    return (lower + upper) / 2;
  }
}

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
   * Optimized for large datasets (200K+ values).
   *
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
    const n = values.length;

    let filteredN, sum, sumSq;
    let outlierCount = 0;
    let zThreshold = this.initialZ;

    if (this.skipOutlierRemoval) {
      // Fast path: just compute sums, no log values needed
      let totalSum = 0, totalSumSq = 0;
      for (let i = 0; i < n; i++) {
        totalSum += values[i];
        totalSumSq += values[i] * values[i];
      }
      filteredN = n;
      sum = totalSum;
      sumSq = totalSumSq;
    } else {
      // ========================================================================
      // MAD-based Outlier Removal in Log Space
      // ========================================================================
      //
      // Why log space?
      //   Price deviations are multiplicative (e.g., 2x spike), not additive.
      //   In log space, multiplicative deviations become additive, making MAD
      //   appropriate for detecting price anomalies.
      //
      // Why MAD (Median Absolute Deviation)?
      //   MAD = median(|Xi - median(X)|) is robust to outliers unlike std dev.
      //   The scale factor 1.4826 makes MAD consistent with std dev for normal
      //   distributions: scaledMAD ≈ σ for Gaussian data.
      //
      // Algorithm overview:
      //   1. Transform to log space: logValues[i] = log(values[i])
      //   2. Compute logMedian via quickselect
      //   3. Compute absDeviations[i] = |logValues[i] - logMedian|
      //   4. Sort indices by absDeviation descending (outliers at front)
      //   5. MAD = median of absDeviations
      //   6. Find smallest z-threshold where outlierCount ≤ maxRemovalRatio
      //   7. Subtract outlier contributions from pre-computed totals
      //
      // Why sort indices instead of values?
      //   After sorting, indices[0..outlierCount-1] are the outlier indices.
      //   This lets us subtract only outlier contributions O(outlierCount)
      //   instead of filtering all values O(n).
      //
      // ========================================================================

      // Step 1: Compute log values AND total sums in one pass
      const logValues = new Float64Array(n);
      let totalSum = 0, totalSumSq = 0;
      for (let i = 0; i < n; i++) {
        logValues[i] = Math.log(values[i]);
        totalSum += values[i];
        totalSumSq += values[i] * values[i];
      }

      // Step 2: Compute log median using O(n) quickselect
      const logValuesCopy = new Float64Array(logValues);
      const logMedian = median(logValuesCopy);

      // Step 3: Compute absolute deviations from log median
      const absDeviations = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        absDeviations[i] = Math.abs(logValues[i] - logMedian);
      }

      // Step 4: Sort indices by absDeviation descending
      // After sort: indices[0] has largest deviation (most likely outlier)
      const indices = new Uint32Array(n);
      for (let i = 0; i < n; i++) indices[i] = i;
      indices.sort((a, b) => absDeviations[b] - absDeviations[a]);

      // Step 5: Compute MAD from sorted deviations
      // MAD = median of absDeviations = absDeviations[indices[n/2]]
      const mid = n >> 1;
      const mad = n % 2 === 1
        ? absDeviations[indices[mid]]
        : (absDeviations[indices[mid - 1]] + absDeviations[indices[mid]]) / 2;

      if (mad === 0) {
        // Perfectly stable dataset - all values identical in log space
        filteredN = n;
        sum = totalSum;
        sumSq = totalSumSq;
      } else {
        // Step 6: Find optimal z-threshold
        //
        // An element is an outlier if: absDeviation > z * scaledMad
        // We want the smallest z (most aggressive removal) where:
        //   outlierCount ≤ maxRemovalRatio * n
        //
        // Since indices are sorted by absDeviation descending:
        //   - indices[0..k-1] are the k largest deviations
        //   - For exactly maxOutliers outliers, cutoff must be ≥ absDeviations[indices[maxOutliers]]
        //   - This directly gives us minZ = criticalDev / scaledMad
        //
        const scaledMad = this.madScale * mad;
        const maxOutliers = Math.floor(n * this.maxRemovalRatio);

        // The (maxOutliers+1)th largest deviation is the boundary
        const criticalDev = absDeviations[indices[maxOutliers]];
        const minZ = criticalDev / scaledMad;

        // Round up to next discrete z value (z = initialZ + k * zIncrement)
        // Discrete z values ensure consistent, reproducible thresholds
        const k = Math.max(0, Math.ceil((minZ - this.initialZ) / this.zIncrement));
        let bestZ = this.initialZ + k * this.zIncrement;

        // Count actual outliers at chosen z (may differ from maxOutliers due to:
        //   - Discretization: rounding up may exclude fewer outliers
        //   - Ties: multiple elements with same absDeviation as boundary)
        const cutoff = Math.min(bestZ, this.maxZ) * scaledMad;
        let outlierCountAtBestZ = 0;
        while (outlierCountAtBestZ < n && absDeviations[indices[outlierCountAtBestZ]] > cutoff) {
          outlierCountAtBestZ++;
        }

        if (bestZ > this.maxZ) {
          if (outlierCountAtBestZ > maxOutliers) {
            const removalRatio = outlierCountAtBestZ / n;
            throw new Error(
              `[ArithmeticMeanStrategy] Outlier removal exceeds ${(this.maxRemovalRatio * 100).toFixed(2)}% ` +
              `(actual ${(removalRatio * 100).toFixed(2)}%) at z=${this.maxZ}.`
            );
          }
          bestZ = this.maxZ;
        }

        zThreshold = bestZ;
        outlierCount = outlierCountAtBestZ;

        // Step 7: Subtract outlier contributions from pre-computed totals
        //
        // Instead of iterating all n values to filter (O(n)), we:
        //   sum(filtered) = sum(all) - sum(outliers)
        //
        // Since outliers are ≤1% of data, this is O(outlierCount) ≈ O(0.01n)
        // The indices array tells us exactly which values are outliers.
        //
        let outlierSum = 0, outlierSumSq = 0;
        for (let i = 0; i < outlierCount; i++) {
          const v = values[indices[i]];
          outlierSum += v;
          outlierSumSq += v * v;
        }

        sum = totalSum - outlierSum;
        sumSq = totalSumSq - outlierSumSq;
        filteredN = n - outlierCount;

        // Log outliers if any were removed
        if (outlierCount > 0) {
          const outlierDetails = [];
          for (let i = 0; i < outlierCount && outlierDetails.length < 10; i++) {
            const idx = indices[i];
            const z = absDeviations[idx] / scaledMad;
            outlierDetails.push(`${values[idx].toFixed(10)} z=${z.toFixed(2)}`);
          }
          const suffix = outlierCount > 10 ? ` ... and ${outlierCount - 10} more` : '';
          console.log(
            `[ArithmeticMeanStrategy] Removed ${outlierCount}/${n} outliers ` +
            `using log-ratio z>${zThreshold.toFixed(1)}. (${outlierDetails.join(' | ')}${suffix})`
          );
        }
      }
    }

    const mu = sum / filteredN;
    // Population variance formula: E[X^2] - E[X]^2
    const variance = sumSq / filteredN - mu * mu;
    const sigma = Math.sqrt(variance);

    // Step 6: Calculate thresholds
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
        `µ=${mu.toFixed(6)}, low=${thresholdLow.toFixed(6)}, high=${thresholdHigh.toFixed(6)}, n=${filteredN}`
      );
    } else {
      // Default: percentile-based thresholds using normal distribution
      thresholdHigh = jStat.normal.inv(highPct / 100, mu, sigma);
      thresholdLow = jStat.normal.inv(lowPct / 100, mu, sigma);
      console.log(
        `[ArithmeticMeanStrategy] µ=${mu.toFixed(6)}, ` +
        `low(${lowPct}%)=${thresholdLow.toFixed(6)}, high(${highPct}%)=${thresholdHigh.toFixed(6)}, n=${filteredN}`
      );
    }

    return {
      mu,
      thresholdHigh,
      thresholdLow,
      sigma,
      filteredCount: filteredN,
      outlierCount,
      zThreshold,
    };
  }

  /**
   * Override computeThresholds to use WASM when available.
   * Falls back to base class JS path for percentile mode or when WASM not loaded.
   */
  computeThresholds(cleanData, params) {
    if (!this._wasm || params.thresholdMethod !== 'bps') {
      return super.computeThresholds(cleanData, params);
    }

    // Fast extraction into reusable Float64Array buffer
    const { count, values: buf } = this._extractValuesFast(cleanData, params.detrend);
    if (count < 2) {
      console.log(`[MeanStrategy] Insufficient history. Found ${count} valid records.`);
      return {
        mu: null, thresholdHigh: null, thresholdLow: null,
        currentValue: null, currentValuePercentile: null, lastMidPrice: null,
      };
    }

    const currentValue = buf[count - 1];
    const values = buf.subarray(0, count);
    const lastMidPrice = (cleanData.midPrices ? cleanData.midPrices[cleanData.length - 1] : cleanData[cleanData.length - 1]?.lastMidPrice) ?? null;

    // WASM dispatch
    let result;
    if (this.skipOutlierRemoval) {
      const raw = this._wasm.compute_stats_fast(values, params.signalBps);
      result = {
        mu: raw[0], sigma: raw[1],
        thresholdHigh: raw[2], thresholdLow: raw[3],
        filteredCount: raw[4], outlierCount: raw[5], zThreshold: raw[6],
      };
      console.log(
        `[ArithmeticMeanStrategy] BPS thresholds (signalBps=${params.signalBps}): ` +
        `µ=${result.mu.toFixed(6)}, low=${result.thresholdLow.toFixed(6)}, high=${result.thresholdHigh.toFixed(6)}, n=${result.filteredCount} [WASM]`
      );
    } else {
      const raw = this._wasm.compute_stats_mad(
        values, params.signalBps,
        this.madScale, this.initialZ, this.zIncrement, this.maxZ, this.maxRemovalRatio,
      );
      result = {
        mu: raw[0], sigma: raw[1],
        thresholdHigh: raw[2], thresholdLow: raw[3],
        filteredCount: raw[4], outlierCount: raw[5], zThreshold: raw[6],
      };
      console.log(
        `[ArithmeticMeanStrategy] BPS thresholds (signalBps=${params.signalBps}): ` +
        `µ=${result.mu.toFixed(6)}, low=${result.thresholdLow.toFixed(6)}, high=${result.thresholdHigh.toFixed(6)}, n=${result.filteredCount} [WASM-MAD]`
      );
    }

    // Calculate percentile of current value
    let currentValuePercentile = 50;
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
   * Batch computation: compute mu/sigma once via WASM and derive thresholds for all bps values.
   * Reduces WASM calls from N (one per bps) to 1 per window slice.
   *
   * @param {Array<Object>} cleanData - Aggregated clean data records
   * @param {Object} params - { thresholdMethod, detrend }
   * @param {number[]} bpsArray - Array of signalBps values to compute thresholds for
   * @returns {Array<Object>} Array of threshold result objects (same shape as computeThresholds)
   */
  computeThresholdsBatch(cleanData, params, bpsArray) {
    if (!this._wasm || params.thresholdMethod !== 'bps') {
      // Fallback: call computeThresholds per-bps (no optimization)
      return bpsArray.map(bps => this.computeThresholds(cleanData, { ...params, signalBps: bps }));
    }

    const { count, values: buf } = this._extractValuesFast(cleanData, params.detrend);
    if (count < 2) {
      console.log(`[MeanStrategy] Insufficient history. Found ${count} valid records.`);
      const nullResult = {
        mu: null, thresholdHigh: null, thresholdLow: null,
        currentValue: null, currentValuePercentile: null, lastMidPrice: null,
      };
      return bpsArray.map(() => nullResult);
    }

    const currentValue = buf[count - 1];
    const values = buf.subarray(0, count);
    const lastMidPrice = (cleanData.midPrices ? cleanData.midPrices[cleanData.length - 1] : cleanData[cleanData.length - 1]?.lastMidPrice) ?? null;

    // Single WASM call to get mu/sigma (bps value doesn't affect mu/sigma computation)
    let mu, sigma, filteredCount;
    if (this.skipOutlierRemoval) {
      const raw = this._wasm.compute_stats_fast(values, bpsArray[0]);
      mu = raw[0]; sigma = raw[1]; filteredCount = raw[4];
    } else {
      const raw = this._wasm.compute_stats_mad(
        values, bpsArray[0],
        this.madScale, this.initialZ, this.zIncrement, this.maxZ, this.maxRemovalRatio,
      );
      mu = raw[0]; sigma = raw[1]; filteredCount = raw[4];
    }

    const wasmTag = this.skipOutlierRemoval ? 'WASM-batch' : 'WASM-MAD-batch';
    console.log(
      `[ArithmeticMeanStrategy] Batch (${bpsArray.length} bps): ` +
      `µ=${mu.toFixed(6)}, σ=${sigma.toFixed(6)}, n=${filteredCount} [${wasmTag}]`
    );

    // Compute percentile once (depends only on mu/sigma/currentValue)
    let currentValuePercentile = 50;
    if (sigma > 0) {
      const currentValueZ = (currentValue - mu) / sigma;
      const pct = this._normalCdf(currentValueZ) * 100;
      currentValuePercentile = Math.min(Math.max(pct, 0), 100);
    } else {
      if (!this._sigmaZeroWarned.has('batch')) {
        this._sigmaZeroWarned.add('batch');
        console.warn('[MeanStrategy] sigma is zero (batch), defaulting percentile to 50');
      }
    }

    // Derive thresholds for each bps value (trivial arithmetic)
    return bpsArray.map(bps => {
      const bpsFactor = bps / 10000;
      return {
        mu,
        sigma,
        thresholdHigh: mu * (1 + bpsFactor),
        thresholdLow: mu * (1 - bpsFactor),
        currentValue,
        currentValuePercentile,
        lastMidPrice,
      };
    });
  }

  /**
   * Multi-window batch: compute mu/sigma for ALL windows in a single WASM pass.
   *
   * Instead of calling computeThresholdsBatch once per window (each scanning its own slice),
   * this extracts values once for the full cleanData, computes per-window element counts
   * via binary search, and passes everything to compute_stats_multi_window which walks
   * the array once in reverse maintaining running accumulators.
   *
   * @param {Array<Object>} cleanData - Full clean data (not sliced)
   * @param {Object} params - { detrend, thresholdMethod }
   * @param {number[]} windowBlocks - Array of window sizes in blocks (e.g., [150, 300, ...864000])
   * @param {number[]} bpsArray - Array of BPS threshold values
   * @param {number} latestBlock - Latest block number for cutoff computation
   * @returns {Array<Array<Object>>|null} - results[windowIdx][bpsIdx] = { mu, sigma, thresholdHigh, thresholdLow, ... }
   */
  computeThresholdsBatchMultiWindow(cleanData, params, windowBlocks, bpsArray, latestBlock) {
    if (!this._wasm?.compute_stats_multi_window || !this.skipOutlierRemoval || params.thresholdMethod !== 'bps') {
      // Fallback: per-window batch (original path)
      return null;
    }

    const { count, values: buf } = this._extractValuesFast(cleanData, params.detrend);
    if (count < 2) return null;

    const values = buf.subarray(0, count);
    const currentValue = values[count - 1];
    const lastMidPrice = (cleanData.midPrices ? cleanData.midPrices[cleanData.length - 1] : cleanData[cleanData.length - 1]?.lastMidPrice) ?? null;

    // Compute per-window element counts via binary search on cleanData.
    // Note: counts are from cleanData (not extracted values), so they may slightly overcount
    // if _extractValuesFast skips invalid entries. WASM handles this via array bounds check.
    const isTyped = cleanData.blockNumbers != null;
    const windowCounts = new Uint32Array(windowBlocks.length);

    for (let w = 0; w < windowBlocks.length; w++) {
      const cutoffBlock = latestBlock - windowBlocks[w];
      // Binary search for first block >= cutoffBlock
      let lo = 0, hi = cleanData.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const bn = isTyped ? cleanData.blockNumbers[mid] : cleanData[mid].blockNumber;
        if (bn < cutoffBlock) lo = mid + 1; else hi = mid;
      }
      windowCounts[w] = cleanData.length - lo;
    }

    // Single WASM call for all windows
    const raw = this._wasm.compute_stats_multi_window(values, windowCounts);

    console.log(
      `[ArithmeticMeanStrategy] MultiWindow (${windowBlocks.length} windows × ${bpsArray.length} bps): ` +
      `counts=[${Array.from(windowCounts).join(',')}] [WASM-multi]`
    );

    // Build results[windowIdx][bpsIdx]
    const results = [];
    for (let w = 0; w < windowBlocks.length; w++) {
      const mu = raw[w * 3];
      const sigma = raw[w * 3 + 1];
      const filteredCount = raw[w * 3 + 2];

      if (filteredCount < 2) {
        results.push(bpsArray.map(() => ({
          mu: null, sigma: null, thresholdHigh: null, thresholdLow: null,
          currentValue: null, currentValuePercentile: null, lastMidPrice: null,
        })));
        continue;
      }

      let currentValuePercentile = 50;
      if (sigma > 0) {
        const z = (currentValue - mu) / sigma;
        const pct = this._normalCdf(z) * 100;
        currentValuePercentile = Math.min(Math.max(pct, 0), 100);
      }

      results.push(bpsArray.map(bps => {
        const bpsFactor = bps / 10000;
        return {
          mu, sigma,
          thresholdHigh: mu * (1 + bpsFactor),
          thresholdLow: mu * (1 - bpsFactor),
          currentValue, currentValuePercentile, lastMidPrice,
        };
      }));
    }

    return results;
  }

  /**
   * Fast value extraction into a reusable Float64Array buffer.
   * Avoids .filter().map() intermediate array allocations.
   * @param {Array<Object>} cleanData - Aggregated clean data records
   * @param {Object|null} [detrend=null] - Generic detrend mode; when truthy, apply rate0/rate1 adjustment
   * @returns {{values: Float64Array, count: number}}
   */
  _extractValuesFast(cleanData, detrend = null) {
    const n = cleanData.length;
    if (!this._valuesBuffer || this._valuesBuffer.length < n) {
      this._valuesBuffer = new Float64Array(Math.ceil(n * 1.2));
    }
    let count = 0;
    // Support both CleanDataArray (typed arrays) and plain Array<Object> (tests/legacy)
    const isTyped = cleanData.midPrices != null;
    if (detrend?.token0 || detrend?.token1) {
      if (isTyped) {
        const midPrices = cleanData.midPrices;
        const r0 = cleanData.rate0;
        const r1 = cleanData.rate1;
        for (let i = 0; i < n; i++) {
          if (midPrices[i] > 0 && r0[i] > 0) {
            this._valuesBuffer[count++] = midPrices[i] * r1[i] / r0[i];
          }
        }
      } else {
        for (let i = 0; i < n; i++) {
          const r = cleanData[i];
          const denom = r.rate0 ?? 1;
          if (r.lastMidPrice > 0 && denom > 0) {
            this._valuesBuffer[count++] = r.lastMidPrice * (r.rate1 ?? 1) / denom;
          }
        }
      }
    } else {
      if (isTyped) {
        const midPrices = cleanData.midPrices;
        for (let i = 0; i < n; i++) {
          if (midPrices[i] > 0) this._valuesBuffer[count++] = midPrices[i];
        }
      } else {
        for (let i = 0; i < n; i++) {
          if (cleanData[i].lastMidPrice > 0) this._valuesBuffer[count++] = cleanData[i].lastMidPrice;
        }
      }
    }
    return { values: this._valuesBuffer, count };
  }

  /**
   * Get the filtered values for debugging/analysis.
   * @param {Array<number>} values - Price values
   * @returns {{filtered: Array<number>, outliers: Array<{value: number, z: number}>}}
   */
  getFilteredValues(values) {
    const n = values.length;

    // Compute log values
    const logValues = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      logValues[i] = Math.log(values[i]);
    }

    // Compute median
    const logValuesCopy = new Float64Array(logValues);
    const logMedian = median(logValuesCopy);

    // Compute absolute deviations
    const absDeviations = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      absDeviations[i] = Math.abs(logValues[i] - logMedian);
    }

    // Sort descending for threshold walk
    const sortedAbsDev = new Float64Array(absDeviations);
    sortedAbsDev.sort((a, b) => b - a);

    // MAD = median of sorted array
    const mid = n >> 1;
    const mad = n % 2 === 1 ? sortedAbsDev[mid] : (sortedAbsDev[mid - 1] + sortedAbsDev[mid]) / 2;

    if (mad === 0) {
      return { filtered: values, outliers: [] };
    }

    // Find optimal z-threshold directly from sorted array
    const scaledMad = this.madScale * mad;
    const maxOutliers = Math.floor(n * this.maxRemovalRatio);

    // sortedAbsDev[maxOutliers] determines minimum z for <= maxOutliers outliers
    const criticalDev = sortedAbsDev[maxOutliers];
    const minZ = criticalDev / scaledMad;
    const k = Math.max(0, Math.ceil((minZ - this.initialZ) / this.zIncrement));
    const bestZ = Math.min(this.initialZ + k * this.zIncrement, this.maxZ);

    // Filter using chosen threshold
    const finalCutoff = bestZ * scaledMad;
    const filtered = [];
    const outliers = [];
    for (let i = 0; i < n; i++) {
      if (absDeviations[i] <= finalCutoff) {
        filtered.push(values[i]);
      } else {
        outliers.push({ value: values[i], z: absDeviations[i] / scaledMad });
      }
    }
    return { filtered, outliers };
  }
}
