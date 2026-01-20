export async function sleep(ms) {
  if (!ms || ms <= 0) return;
  await new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Retry an async function with configurable attempts and backoff.
 *
 * @param {function(): Promise<*>} fn - Function to invoke on every attempt.
 * @param {Object} [opts]
 * @param {number} [opts.retries=3] - Total attempts (including the first).
 * @param {number} [opts.delayMs=200] - Initial delay between attempts in ms.
 * @param {number} [opts.factor=2] - Backoff multiplier applied after each delay.
 * @param {string} [opts.label] - Label for auto-generated retry logging (e.g., '[Module] someCall'). If provided and onRetry is not, logs retries automatically.
 * @param {function(Error, number): (void|Promise<void>)} [opts.onRetry] - Called after a failed attempt with (err, attemptNumber). Takes precedence over label.
 * @returns {Promise<*>}
 */
export async function retry(fn, { retries = 3, delayMs = 200, factor = 2, label, onRetry } = {}) {
  if (typeof fn !== 'function') {
    throw new TypeError('retry: fn must be a function');
  }
  if (!Number.isInteger(retries) || retries < 1) {
    throw new TypeError('retry: retries must be an integer >= 1');
  }

  // Use label to generate default onRetry if no custom onRetry provided
  const retryHandler = onRetry ?? (label
    ? (err, attempt) => console.error(`${label} retry ${attempt}:`, err?.message || err)
    : null);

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
        if (typeof retryHandler === 'function') {
          await retryHandler(err, attempt);
        }
      } catch (_) {
        // ignore errors in retryHandler
      }
      if (currentDelay > 0) {
        await sleep(currentDelay);
        currentDelay = Math.max(0, Math.floor(currentDelay * (Number(factor) || 1)));
      }
    }
  }
} 
