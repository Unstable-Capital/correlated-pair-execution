/**
 * Async utilities for parallel operations with detailed error handling.
 *
 * Provides helpers for:
 * - Running multiple async operations in parallel with granular error tracking
 * - Collecting partial results when some operations fail
 * - Detailed logging of which operations succeeded/failed
 */

/**
 * Result of a named async operation.
 * @typedef {Object} NamedResult
 * @property {string} name - Operation identifier
 * @property {'fulfilled'|'rejected'} status - Operation status
 * @property {*} [value] - Result value (if fulfilled)
 * @property {Error} [error] - Error object (if rejected)
 * @property {string} [errorMessage] - Error message (if rejected)
 */

/**
 * Summary of parallel operation results.
 * @typedef {Object} ParallelResultSummary
 * @property {Array<NamedResult>} results - All results with names
 * @property {Array<NamedResult>} fulfilled - Successful operations
 * @property {Array<NamedResult>} rejected - Failed operations
 * @property {boolean} allSucceeded - True if no failures
 * @property {boolean} allFailed - True if no successes
 * @property {Object<string, *>} values - Map of name -> value for fulfilled
 * @property {Object<string, Error>} errors - Map of name -> error for rejected
 */

/**
 * Run multiple named async operations in parallel, collecting all results.
 * Unlike Promise.all(), this doesn't fail fast - all operations complete.
 * Unlike raw Promise.allSettled(), this provides named results for easy debugging.
 *
 * @param {Array<{name: string, fn: () => Promise<*>}>} operations - Named async functions
 * @param {Object} [options] - Options
 * @param {string} [options.context] - Context label for logging (e.g., "Position Fetch")
 * @param {boolean} [options.logErrors=true] - Whether to log errors to console
 * @param {boolean} [options.logSuccess=false] - Whether to log successes to console
 * @returns {Promise<ParallelResultSummary>} Summary with all results
 *
 * @example
 * const { values, errors, allSucceeded } = await runParallel([
 *   { name: 'api1', fn: () => fetchFromApi1() },
 *   { name: 'api2', fn: () => fetchFromApi2() },
 *   { name: 'api3', fn: () => fetchFromApi3() },
 * ], { context: 'API Calls' });
 *
 * if (!allSucceeded) {
 *   console.log('Failed:', Object.keys(errors));
 * }
 * // Access successful results: values.api1, values.api2, etc.
 */
export async function runParallel(operations, options = {}) {
  const { context = 'Parallel', logErrors = true, logSuccess = false } = options;

  // Execute all operations
  const promises = operations.map(async ({ name, fn }) => {
    try {
      const value = await fn();
      return { name, status: 'fulfilled', value };
    } catch (error) {
      return {
        name,
        status: 'rejected',
        error,
        errorMessage: error?.message || String(error),
      };
    }
  });

  const results = await Promise.all(promises);

  // Categorize results
  const fulfilled = results.filter(r => r.status === 'fulfilled');
  const rejected = results.filter(r => r.status === 'rejected');

  // Build lookup maps
  const values = {};
  const errors = {};
  for (const r of fulfilled) {
    values[r.name] = r.value;
  }
  for (const r of rejected) {
    errors[r.name] = r.error;
  }

  // Log results
  if (logErrors && rejected.length > 0) {
    for (const r of rejected) {
      console.error(`[${context}] ${r.name} failed: ${r.errorMessage}`);
    }
  }
  if (logSuccess && fulfilled.length > 0) {
    console.log(`[${context}] Succeeded: ${fulfilled.map(r => r.name).join(', ')}`);
  }

  return {
    results,
    fulfilled,
    rejected,
    allSucceeded: rejected.length === 0,
    allFailed: fulfilled.length === 0,
    values,
    errors,
  };
}

/**
 * Run operations in parallel, but throw if any critical operations fail.
 * Non-critical operations are logged but don't cause failure.
 *
 * @param {Object} params
 * @param {Array<{name: string, fn: () => Promise<*>}>} params.critical - Must succeed
 * @param {Array<{name: string, fn: () => Promise<*>}>} [params.optional=[]] - Can fail
 * @param {string} [params.context] - Context for logging
 * @returns {Promise<{values: Object, partialErrors: Object}>} Results
 * @throws {Error} If any critical operation fails
 *
 * @example
 * const { values, partialErrors } = await runParallelWithCritical({
 *   critical: [
 *     { name: 'config', fn: () => loadConfig() },
 *     { name: 'db', fn: () => connectDatabase() },
 *   ],
 *   optional: [
 *     { name: 'cache', fn: () => warmCache() },
 *   ],
 *   context: 'Startup',
 * });
 */
export async function runParallelWithCritical({ critical, optional = [], context = 'Parallel' }) {
  const allOps = [
    ...critical.map(op => ({ ...op, isCritical: true })),
    ...optional.map(op => ({ ...op, isCritical: false })),
  ];

  const { values, errors, rejected } = await runParallel(
    allOps.map(({ name, fn }) => ({ name, fn })),
    { context, logErrors: true }
  );

  // Check for critical failures
  const criticalFailures = rejected.filter(r =>
    critical.some(c => c.name === r.name)
  );

  if (criticalFailures.length > 0) {
    const failedNames = criticalFailures.map(r => r.name).join(', ');
    const firstError = criticalFailures[0].error;
    throw new Error(
      `[${context}] Critical operation(s) failed: ${failedNames}. ` +
      `First error: ${firstError?.message || String(firstError)}`
    );
  }

  // Return values and partial errors (from optional operations)
  const partialErrors = {};
  for (const r of rejected) {
    if (!critical.some(c => c.name === r.name)) {
      partialErrors[r.name] = r.error;
    }
  }

  return { values, partialErrors };
}

/**
 * Retry wrapper for runParallel - retries only failed operations.
 *
 * @param {Array<{name: string, fn: () => Promise<*>}>} operations - Named async functions
 * @param {Object} [options] - Options
 * @param {number} [options.maxRetries=2] - Maximum retry attempts per operation
 * @param {number} [options.retryDelayMs=1000] - Delay between retries
 * @param {string} [options.context] - Context for logging
 * @returns {Promise<ParallelResultSummary>} Final summary after retries
 */
export async function runParallelWithRetry(operations, options = {}) {
  const { maxRetries = 2, retryDelayMs = 1000, context = 'Parallel' } = options;

  let result = await runParallel(operations, { context, logErrors: false });
  let attempt = 0;

  while (result.rejected.length > 0 && attempt < maxRetries) {
    attempt++;
    console.log(
      `[${context}] Retrying ${result.rejected.length} failed operation(s), ` +
      `attempt ${attempt}/${maxRetries}...`
    );

    await new Promise(resolve => setTimeout(resolve, retryDelayMs));

    // Retry only failed operations
    const retryOps = result.rejected.map(r => {
      const original = operations.find(op => op.name === r.name);
      return { name: r.name, fn: original.fn };
    });

    const retryResult = await runParallel(retryOps, { context, logErrors: false });

    // Merge retry results with previous successes
    const newFulfilled = [...result.fulfilled, ...retryResult.fulfilled];
    const newRejected = retryResult.rejected;

    const values = { ...result.values };
    const errors = {};
    for (const r of retryResult.fulfilled) {
      values[r.name] = r.value;
    }
    for (const r of newRejected) {
      errors[r.name] = r.error;
    }

    result = {
      results: [...newFulfilled, ...newRejected],
      fulfilled: newFulfilled,
      rejected: newRejected,
      allSucceeded: newRejected.length === 0,
      allFailed: newFulfilled.length === 0,
      values,
      errors,
    };
  }

  // Log final failures
  if (result.rejected.length > 0) {
    for (const r of result.rejected) {
      console.error(`[${context}] ${r.name} failed after ${maxRetries} retries: ${r.errorMessage}`);
    }
  }

  return result;
}
