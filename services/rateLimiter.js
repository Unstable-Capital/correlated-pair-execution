// Provider-level RPC rate limiter
// Fire-and-forget and run drained tasks in parallel via microtask (no awaiting)
let config = { periodMs: 1000, maxInPeriod: 15 };

// ============ Configuration ============
export function initRateLimiter({ periodMs = 1000, maxInPeriod = 15 } = {}) {
  config = { periodMs: Math.max(1, Number(periodMs) || 1000), maxInPeriod: Math.max(1, Number(maxInPeriod) || 15) };
}

// ============ Tracing / Wrapping ============
export function wrapProviderSend(provider) {
  const originalSend = provider.send.bind(provider);

  // Per-provider state kept inside the wrapper
  const state = {
    pending: [], // { method, params, resolve, reject }
    timestamps: [], // when requests were dispatched
    draining: false, // mutex so we don't drain pending tasks multiple times concurrently
    timer: null // used to delay `scheduleDrain` loop when we have pending tasks but no available slots to fire tasks
  };

  function pruneOld(now) {
    const cutoff = now - config.periodMs;
    // Remove timestamps older than cutoff; timestamps are appended in time order
    while (state.timestamps.length && state.timestamps[0] <= cutoff) state.timestamps.shift();
    // Never keep more than maxInPeriod entries, because we never check beyond that many timestamps to calculate the delay
    if (state.timestamps.length > config.maxInPeriod) {
      state.timestamps.splice(0, state.timestamps.length - config.maxInPeriod);
    }
  }

  function availableSlots(now) {
    pruneOld(now);
    return Math.max(0, config.maxInPeriod - state.timestamps.length);
  }

  // Schedule the drain loop to run in a microtask
  function scheduleDrain() {
    if (state.draining) return; // if already draining, don't schedule another drain
    state.draining = true;
    // All available tasks scheduled in `drain` are fired in parallel
    Promise.resolve().then(drain);
  }

  function drain() {
    try {
      const now = Date.now();
      let slots = availableSlots(now);

      // Dispatch as many as we can right now
      while (slots > 0 && state.pending.length > 0) {
        const task = state.pending.shift();
        const started = Date.now();
        state.timestamps.push(started);

        // Fire without awaiting to allow parallelism within available slots
        originalSend(task.method, task.params)
          .then(result => {
            console.log('[RPC]', { method: task.method, ms: Date.now() - started });
            task.resolve(result);
          })
          .catch(err => {
            console.log('[RPC-ERR]', { method: task.method, ms: Date.now() - started, err: err?.code || err?.message });
            task.reject(err); // error is thrown to the caller (e.g. ethers) and handled there
          });
        slots--;
      }

      // If no pending tasks, we can stop draining
      if (state.pending.length === 0) {
        state.draining = false;
        if (state.timer) { clearTimeout(state.timer); state.timer = null; }
        return;
      }

      // Still have pending but no slots; compute delay until the oldest timestamp frees
      const oldest = state.timestamps[0];
      const delay = oldest ? Math.max(0, oldest + config.periodMs - Date.now()) : 0;
      if (state.timer) clearTimeout(state.timer);
      // Schedule the callback to run again after `delay`
      state.timer = setTimeout(() => {
        state.timer = null;
        state.draining = false;
        scheduleDrain();
      }, delay);
    } catch (error) {
      state.draining = false; // reset the mutex
      console.error('[RateLimiter] Error in provider drain loop');
      throw error; // Just rate limiter loop errors. No `originalSend` error thrown here.
    }
  }

  provider.send = (method, params) => new Promise((resolve, reject) => {
    // Push the task to the pending queue, not necessarily running immediately
    state.pending.push({ method, params, resolve, reject });
    scheduleDrain();
  });

  return provider;
}
