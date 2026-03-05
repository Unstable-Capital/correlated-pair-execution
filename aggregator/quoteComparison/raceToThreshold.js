/**
 * Race to Threshold
 *
 * Utility for waiting until a threshold number of promises resolve successfully,
 * while allowing remaining promises to continue in the background.
 */

/**
 * Minimum number of successful quotes required before proceeding.
 * Can be increased if more comparison is desired.
 */
export const MIN_QUOTES_THRESHOLD = 2;

/**
 * Wait for N promises to resolve successfully, or all to settle.
 * Returns early when threshold is met. Remaining promises continue
 * in background with callbacks for late results.
 *
 * @param {Array<{adapter: Object, promise: Promise}>} entries - Array of adapter/promise pairs
 * @param {number} threshold - Minimum successful results before returning
 * @param {Object} options
 * @param {function} [options.onLateResult] - Callback for results arriving after threshold met
 * @param {function} [options.onLateError] - Callback for errors after threshold met
 * @returns {Promise<{ranked: Array, latePromises: Array<Promise>}>}
 */
export async function raceToThreshold(entries, threshold, options = {}) {
  const { onLateResult, onLateError } = options;

  // Clamp threshold to available entries
  const effectiveThreshold = Math.min(threshold, entries.length);

  const results = [];
  const failures = [];
  const settled = new Set();
  let resolved = false;
  let resolveMain;

  const mainPromise = new Promise((resolve) => {
    resolveMain = resolve;
  });

  entries.forEach(({ adapter, promise }, index) => {
    promise
      .then(result => {
        settled.add(index);

        if (resolved) {
          // This is a late result - fire callback
          if (result !== null && !result._failed && onLateResult) {
            onLateResult({ adapter, result, index });
          } else if (result?._failed) {
            failures.push({ adapter, result, index });
          }
          return;
        }

        if (result !== null && !result._failed) {
          results.push({ adapter, result, index, arrivedAt: results.length });
        } else if (result?._failed) {
          failures.push({ adapter, result, index });
        }

        // Check if threshold met
        if (results.length >= effectiveThreshold) {
          resolved = true;
          resolveMain({
            ranked: results,
            failures,
            pendingIndices: entries
              .map((_, i) => i)
              .filter(i => !settled.has(i)),
          });
        }
        // Or all settled without meeting threshold
        else if (settled.size === entries.length) {
          resolved = true;
          resolveMain({
            ranked: results,
            failures,
            pendingIndices: [],
          });
        }
      })
      .catch(error => {
        settled.add(index);

        if (resolved) {
          // Late error - fire callback
          if (onLateError) {
            onLateError({ adapter, error, index });
          }
          return;
        }

        // Check if all settled without meeting threshold
        if (settled.size === entries.length) {
          resolved = true;
          resolveMain({
            ranked: results,
            failures,
            pendingIndices: [],
          });
        }
      });
  });

  // Handle edge case: no entries
  if (entries.length === 0) {
    return { ranked: [], failures: [], pendingIndices: [] };
  }

  return mainPromise;
}
