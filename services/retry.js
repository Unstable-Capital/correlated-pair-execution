export async function sleep(ms) {
  if (!ms || ms <= 0) return;
  await new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Retry an async function with configurable attempts and backoff.
 *
 * @param {function(number): Promise<*>} fn - Function that receives (attempt) starting at 1
 * @param {Object} [opts]
 * @param {number} [opts.retries=3] - Total attempts
 * @param {number} [opts.delayMs=0] - Initial delay between attempts in ms
 * @param {number} [opts.factor=1] - Backoff multiplier for delay
 * @param {function(Error, number): (void|Promise<void>)} [opts.onRetry] - Called after a failed attempt
 * @returns {Promise<*>}
 */
export async function retry(fn, { retries = 3, delayMs = 200, factor = 2, onRetry } = {}) {
  if (typeof fn !== 'function') {
    throw new TypeError('retry: fn must be a function');
  }
  if (!Number.isInteger(retries) || retries < 1) {
    throw new TypeError('retry: retries must be an integer >= 1');
  }

  let attempt = 0;
  let currentDelay = Math.max(0, Number(delayMs) || 0);

  // eslint-disable-next-line no-constant-condition
  while (true) {
    attempt += 1;
    try {
      return await fn();
    } catch (err) {
      if (attempt >= retries) {
        throw err;
      }
      try {
        if (typeof onRetry === 'function') {
          await onRetry(err, attempt);
        }
      } catch (_) {
        // ignore errors in onRetry
      }
      if (currentDelay > 0) {
        await sleep(currentDelay);
        currentDelay = Math.max(0, Math.floor(currentDelay * (Number(factor) || 1)));
      }
    }
  }
} 