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
}
