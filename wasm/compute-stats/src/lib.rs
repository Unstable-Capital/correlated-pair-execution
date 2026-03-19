use wasm_bindgen::prelude::*;

/// Fast statistics computation for skipOutlierRemoval=true + BPS threshold mode.
///
/// Single O(n) pass computing sum and sumSq, then derives mu, sigma, and BPS thresholds.
///
/// Returns a 7-element f64 array matching the JS compute() return shape:
/// [mu, sigma, thresholdHigh, thresholdLow, filteredCount, outlierCount, zThreshold]
#[wasm_bindgen]
pub fn compute_stats_fast(values: &[f64], signal_bps: f64) -> Box<[f64]> {
    let n = values.len();
    if n == 0 {
        return vec![0.0; 7].into_boxed_slice();
    }

    let mut sum: f64 = 0.0;
    let mut sum_sq: f64 = 0.0;
    for &v in values {
        sum += v;
        sum_sq += v * v;
    }

    let nf = n as f64;
    let mu = sum / nf;
    let variance = sum_sq / nf - mu * mu;
    let sigma = if variance > 0.0 { variance.sqrt() } else { 0.0 };

    let bps_factor = signal_bps / 10000.0;
    let threshold_high = mu * (1.0 + bps_factor);
    let threshold_low = mu * (1.0 - bps_factor);

    vec![
        mu,
        sigma,
        threshold_high,
        threshold_low,
        nf,   // filteredCount
        0.0,  // outlierCount
        0.0,  // zThreshold
    ]
    .into_boxed_slice()
}

/// Full MAD-based outlier removal statistics computation.
///
/// Implements the same algorithm as ArithmeticMeanStrategy.compute() with outlier removal:
/// 1. Log transform values
/// 2. Quickselect for log median
/// 3. Compute MAD (Median Absolute Deviation)
/// 4. Find optimal z-threshold
/// 5. Subtract outlier contributions from pre-computed totals
/// 6. Compute mu, sigma, BPS thresholds
///
/// Returns same 7-element shape as compute_stats_fast.
#[wasm_bindgen]
pub fn compute_stats_mad(
    values: &[f64],
    signal_bps: f64,
    mad_scale: f64,
    initial_z: f64,
    z_increment: f64,
    max_z: f64,
    max_removal_ratio: f64,
) -> Box<[f64]> {
    let n = values.len();
    if n == 0 {
        return vec![0.0; 7].into_boxed_slice();
    }

    // Step 1: Compute log values and total sums in one pass
    let mut log_values = vec![0.0f64; n];
    let mut total_sum: f64 = 0.0;
    let mut total_sum_sq: f64 = 0.0;
    for i in 0..n {
        log_values[i] = values[i].ln();
        total_sum += values[i];
        total_sum_sq += values[i] * values[i];
    }

    // Step 2: Compute log median using quickselect
    let mut log_copy = log_values.clone();
    let log_median = quickselect_median(&mut log_copy);

    // Step 3: Compute absolute deviations from log median
    let mut abs_deviations = vec![0.0f64; n];
    for i in 0..n {
        abs_deviations[i] = (log_values[i] - log_median).abs();
    }

    // Step 4: Sort indices by absolute deviation descending (outliers at front)
    let mut indices: Vec<usize> = (0..n).collect();
    indices.sort_unstable_by(|&a, &b| {
        abs_deviations[b]
            .partial_cmp(&abs_deviations[a])
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    // Step 5: Compute MAD
    let mut dev_copy = abs_deviations.clone();
    let mad_raw = quickselect_median(&mut dev_copy);
    let scaled_mad = mad_raw * mad_scale;

    // Step 6: Find optimal z-threshold
    let max_outliers = ((n as f64) * max_removal_ratio).floor() as usize;
    let mut z_threshold = initial_z;
    let mut outlier_count: usize = 0;

    if scaled_mad > 0.0 && max_outliers > 0 {
        // Find how many values exceed the initial z-threshold
        let min_z_from_max = abs_deviations[indices[max_outliers.min(n - 1)]] / scaled_mad;

        // Round up to the next discrete z value
        if min_z_from_max > initial_z {
            let steps = ((min_z_from_max - initial_z) / z_increment).ceil();
            z_threshold = initial_z + steps * z_increment;
        }

        // Count actual outliers at maxZ-capped threshold (may exceed max_outliers)
        let capped_z = z_threshold.min(max_z);
        let cutoff = capped_z * scaled_mad;
        for i in 0..n {
            if abs_deviations[indices[i]] > cutoff {
                outlier_count += 1;
            } else {
                break;
            }
        }

        // Match JS behavior: panic if outlier removal exceeds limit at maxZ
        if z_threshold > max_z && outlier_count > max_outliers {
            let removal_ratio = outlier_count as f64 / n as f64;
            panic!(
                "Outlier removal exceeds {:.2}% (actual {:.2}%) at z={}",
                max_removal_ratio * 100.0,
                removal_ratio * 100.0,
                max_z
            );
        }

        z_threshold = capped_z;
    }

    // Step 7: Subtract outlier contributions
    let mut sum = total_sum;
    let mut sum_sq = total_sum_sq;
    for i in 0..outlier_count {
        let idx = indices[i];
        sum -= values[idx];
        sum_sq -= values[idx] * values[idx];
    }

    let filtered_n = (n - outlier_count) as f64;
    let mu = sum / filtered_n;
    let variance = sum_sq / filtered_n - mu * mu;
    let sigma = if variance > 0.0 { variance.sqrt() } else { 0.0 };

    let bps_factor = signal_bps / 10000.0;
    let threshold_high = mu * (1.0 + bps_factor);
    let threshold_low = mu * (1.0 - bps_factor);

    vec![
        mu,
        sigma,
        threshold_high,
        threshold_low,
        filtered_n,
        outlier_count as f64,
        z_threshold,
    ]
    .into_boxed_slice()
}

/// Quickselect-based median finding. O(n) average case.
/// Mutates the input slice.
fn quickselect_median(data: &mut [f64]) -> f64 {
    let n = data.len();
    if n == 0 {
        return 0.0;
    }
    if n == 1 {
        return data[0];
    }

    let mid = n / 2;
    quickselect(data, mid);

    if n % 2 == 1 {
        data[mid]
    } else {
        // For even length, average of the two middle elements
        let left = data[..mid].iter().cloned().fold(f64::NEG_INFINITY, f64::max);
        (left + data[mid]) / 2.0
    }
}

/// Quickselect algorithm to find the k-th smallest element.
/// Places the k-th element at data[k] and partitions around it.
fn quickselect(data: &mut [f64], k: usize) {
    if data.len() <= 1 {
        return;
    }

    let pivot_idx = partition(data);

    if k < pivot_idx {
        quickselect(&mut data[..pivot_idx], k);
    } else if k > pivot_idx {
        quickselect(&mut data[pivot_idx + 1..], k - pivot_idx - 1);
    }
}

/// Lomuto partition scheme with median-of-three pivot selection.
fn partition(data: &mut [f64]) -> usize {
    let n = data.len();
    if n <= 1 {
        return 0;
    }

    // Median-of-three pivot
    let mid = n / 2;
    let last = n - 1;
    if data[0] > data[mid] {
        data.swap(0, mid);
    }
    if data[0] > data[last] {
        data.swap(0, last);
    }
    if data[mid] > data[last] {
        data.swap(mid, last);
    }
    data.swap(mid, last);

    let pivot = data[last];
    let mut i = 0;
    for j in 0..last {
        if data[j] <= pivot {
            data.swap(i, j);
            i += 1;
        }
    }
    data.swap(i, last);
    i
}

// ---------------------------------------------------------------------------
// Rolling TWAP with Fenwick-tree percentile trimming
// ---------------------------------------------------------------------------

/// Quantization parameters for the Fenwick tree.
/// Ratios are filtered to [0.9, 1.1] in the caller. We use a wider range for safety.
const RATIO_MIN: f64 = 0.80;
const SCALE: f64 = 1e7;
const BIT_SIZE: usize = 4_000_001; // covers ratios 0.80 to 1.20

/// Quantize a ratio to a Fenwick tree key.
#[inline]
fn quantize(ratio: f64) -> usize {
    let key = ((ratio - RATIO_MIN) * SCALE) as i64;
    key.clamp(0, (BIT_SIZE - 1) as i64) as usize
}

/// Fenwick tree (Binary Indexed Tree) supporting:
/// - count queries (how many values <= key)
/// - sum queries (sum of values <= key)
/// Used for O(log N) percentile-trimmed rolling mean.
struct FenwickTree {
    count: Vec<i64>,
    sum: Vec<f64>,
    size: usize,
    total_count: i64,
    total_sum: f64,
}

impl FenwickTree {
    fn new() -> Self {
        Self {
            count: vec![0i64; BIT_SIZE + 1],
            sum: vec![0.0f64; BIT_SIZE + 1],
            size: BIT_SIZE,
            total_count: 0,
            total_sum: 0.0,
        }
    }

    #[inline]
    fn update(&mut self, key: usize, count_delta: i64, sum_delta: f64) {
        self.total_count += count_delta;
        self.total_sum += sum_delta;
        let mut i = key + 1; // BIT is 1-indexed
        while i <= self.size {
            self.count[i] += count_delta;
            self.sum[i] += sum_delta;
            i += i & i.wrapping_neg();
        }
    }

    /// Prefix count: number of values with key <= k
    #[inline]
    fn prefix_count(&self, k: usize) -> i64 {
        let mut s = 0i64;
        let mut i = k + 1; // 1-indexed
        while i > 0 {
            s += self.count[i];
            i -= i & i.wrapping_neg();
        }
        s
    }

    /// Prefix sum: sum of ratio values with key <= k
    #[inline]
    fn prefix_sum(&self, k: usize) -> f64 {
        let mut s = 0.0f64;
        let mut i = k + 1; // 1-indexed
        while i > 0 {
            s += self.sum[i];
            i -= i & i.wrapping_neg();
        }
        s
    }

    /// Find the smallest key k such that prefix_count(k) >= target.
    /// Uses binary lifting for O(log N) search.
    fn find_by_count(&self, target: i64) -> usize {
        let mut pos = 0usize;
        let mut bit_mask = 1usize << 21; // >= log2(BIT_SIZE)
        let mut cumulative = 0i64;

        while bit_mask > 0 {
            let next = pos + bit_mask;
            if next <= self.size && cumulative + self.count[next] < target {
                cumulative += self.count[next];
                pos = next;
            }
            bit_mask >>= 1;
        }
        pos // 0-indexed key
    }

    /// Compute the 1st/99th percentile-trimmed mean.
    fn trimmed_mean(&self) -> f64 {
        if self.total_count < 10 {
            if self.total_count > 0 {
                return self.total_sum / self.total_count as f64;
            }
            return f64::NAN;
        }

        let n = self.total_count;

        let p1_target = (n as f64 * 0.01).ceil() as i64;
        let p1_key = self.find_by_count(p1_target);

        let p99_target = (n as f64 * 0.99).ceil() as i64;
        let p99_key = self.find_by_count(p99_target);

        let count_below_p1 = if p1_key > 0 {
            self.prefix_count(p1_key - 1)
        } else {
            0
        };
        let sum_below_p1 = if p1_key > 0 {
            self.prefix_sum(p1_key - 1)
        } else {
            0.0
        };

        let count_up_to_p99 = self.prefix_count(p99_key);
        let sum_up_to_p99 = self.prefix_sum(p99_key);

        let trimmed_count = count_up_to_p99 - count_below_p1;
        let trimmed_sum = sum_up_to_p99 - sum_below_p1;

        if trimmed_count > 0 {
            trimmed_sum / trimmed_count as f64
        } else {
            self.total_sum / self.total_count as f64
        }
    }
}

/// Compute rolling TWAP with 1st/99th percentile outlier removal using a Fenwick tree.
///
/// Returns same-length array with NaN for the first `window_blocks - 1` positions.
/// Skips NaN/Inf input values without corrupting the tree.
///
/// Memory: ~64MB for the two Fenwick arrays (count + sum). Freed on return.
#[wasm_bindgen]
pub fn compute_twap(ratios: &[f64], window_blocks: usize) -> Box<[f64]> {
    use std::collections::VecDeque;

    let n = ratios.len();
    let mut result = vec![f64::NAN; n];

    if window_blocks == 0 || n == 0 {
        return result.into_boxed_slice();
    }

    let mut tree = FenwickTree::new();
    let mut window: VecDeque<(usize, f64)> = VecDeque::with_capacity(window_blocks + 1);

    for i in 0..n {
        let ratio = ratios[i];

        // Skip NaN/Inf to avoid corrupting the Fenwick tree
        if !ratio.is_finite() {
            continue;
        }

        let key = quantize(ratio);

        // Add new element
        tree.update(key, 1, ratio);
        window.push_back((key, ratio));

        // Evict oldest if window is full
        if window.len() > window_blocks {
            let (old_key, old_ratio) = window.pop_front().unwrap();
            tree.update(old_key, -1, -old_ratio);
        }

        // Compute TWAP once we have a full window
        if i >= window_blocks - 1 {
            result[i] = tree.trimmed_mean();
        }
    }

    result.into_boxed_slice()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_compute_stats_fast_basic() {
        let values = vec![1.0, 2.0, 3.0, 4.0, 5.0];
        let result = compute_stats_fast(&values, 50.0); // 50 bps = 0.5%
        let mu = result[0];
        let sigma = result[1];
        assert!((mu - 3.0).abs() < 1e-10);
        assert!(sigma > 0.0);
        // thresholdHigh = 3.0 * 1.005 = 3.015
        assert!((result[2] - 3.015).abs() < 1e-10);
        // thresholdLow = 3.0 * 0.995 = 2.985
        assert!((result[3] - 2.985).abs() < 1e-10);
        assert!((result[4] - 5.0).abs() < 1e-10); // count
    }

    #[test]
    fn test_compute_stats_fast_empty() {
        let values: Vec<f64> = vec![];
        let result = compute_stats_fast(&values, 50.0);
        assert!((result[0] - 0.0).abs() < 1e-10);
    }

    #[test]
    fn test_compute_stats_fast_single() {
        let values = vec![42.0];
        let result = compute_stats_fast(&values, 10.0);
        assert!((result[0] - 42.0).abs() < 1e-10);
        assert!((result[1] - 0.0).abs() < 1e-10); // sigma = 0 for single value
    }

    #[test]
    fn test_compute_stats_mad_no_outliers() {
        // Normal-ish data, no outliers expected
        let values: Vec<f64> = (1..=100).map(|x| x as f64).collect();
        let result = compute_stats_mad(&values, 50.0, 1.4826, 3.5, 0.5, 10.0, 0.01);
        let mu = result[0];
        // Mean of 1..100 = 50.5
        assert!((mu - 50.5).abs() < 1.0);
    }

    #[test]
    fn test_quickselect_median_odd() {
        let mut data = vec![5.0, 3.0, 1.0, 4.0, 2.0];
        let med = quickselect_median(&mut data);
        assert!((med - 3.0).abs() < 1e-10);
    }

    #[test]
    fn test_quickselect_median_even() {
        let mut data = vec![4.0, 1.0, 3.0, 2.0];
        let med = quickselect_median(&mut data);
        assert!((med - 2.5).abs() < 1e-10);
    }

    // --- TWAP tests ---

    #[test]
    fn test_twap_constant() {
        let ratios = vec![1.0; 100];
        let result = compute_twap(&ratios, 10);
        assert!(result[8].is_nan());
        assert!((result[9] - 1.0).abs() < 1e-5);
        assert!((result[99] - 1.0).abs() < 1e-5);
    }

    #[test]
    fn test_twap_sliding_window() {
        let mut ratios = vec![1.0; 10];
        ratios.extend(vec![1.001; 10]);
        let result = compute_twap(&ratios, 10);
        assert!((result[9] - 1.0).abs() < 1e-5);
        assert!((result[19] - 1.001).abs() < 1e-4);
    }

    #[test]
    fn test_twap_nan_input() {
        let mut ratios = vec![1.0; 50];
        ratios[25] = f64::NAN;
        let result = compute_twap(&ratios, 10);
        assert!(result[49].is_finite());
    }

    #[test]
    fn test_twap_with_outliers() {
        let mut ratios = vec![1.0; 98];
        ratios.push(0.9);
        ratios.push(1.1);
        let result = compute_twap(&ratios, 100);
        assert!((result[99] - 1.0).abs() < 0.01);
    }

    #[test]
    fn test_fenwick_bit_size() {
        // Verify array size is 4,000,001
        assert_eq!(BIT_SIZE, 4_000_001);
    }

    #[test]
    fn test_quantize_roundtrip() {
        let ratio = 1.0;
        let key = quantize(ratio);
        let expected = ((ratio - RATIO_MIN) * SCALE) as usize;
        assert_eq!(key, expected);
    }

    #[test]
    fn test_quantize_clamp() {
        assert_eq!(quantize(0.5), 0); // below range
        assert_eq!(quantize(1.5), BIT_SIZE - 1); // above range
    }
}
