// Serialized (via `q.running`), debouncing (via `q.lastTsSec`) queue
const serialQueues = new Map(); // name -> queueObject { lastTsSec: number, running: boolean }
let config = { minGapSecs: 30 };

export function initSerialQueue({ minGapSecs = 30 } = {}) {
  config = { minGapSecs: Math.max(0, Number(minGapSecs) || 0) };
}

// Only runs when: (a) beyond debounce window and (b) no run is in progress.
// Otherwise, the trigger is ignored (returns resolved Promise).
export function scheduleSerialDebounced(name, timestampSec, fn) {
  let q = serialQueues.get(name);
  if (!q) {
    q = { lastTsSec: 0, running: false };
    serialQueues.set(name, q);
  }

  if (timestampSec - q.lastTsSec <= config.minGapSecs) {
    // console.log("[Serial Queue] Within debounce window, ignore request")
    return Promise.resolve(undefined);
  }

  // By allowing `fn` run only when `q.running = false`, we serialize `fn` calls
  if (q.running) {
    // console.log("[Serial Queue] Task running, ignore request" )
    return Promise.resolve(undefined);
  }

  q.running = true;
  q.lastTsSec = timestampSec;
  const run = async () => {
    try {
      return await fn();
    } finally {
      q.running = false;
    }
  };
  // Return promise, so error (rejected promise) still throws to caller
  return run();
}

// Convenience wrapper for the updateCleanRunSignal queue
// Convenience wrapper for the updateCleanRunSignal queue
// Backwards compatible signature: (timestampSec, fn)
// New signature supports per-executor queue name: (name, timestampSec, fn)
export function scheduleUpdateCleanRunSignal(nameOrTs, tsOrFn, maybeFn) {
  let name = 'runSignal';
  let timestampSec;
  let fn;
  if (typeof nameOrTs === 'string' && typeof tsOrFn === 'number' && typeof maybeFn === 'function') {
    name = nameOrTs;
    timestampSec = tsOrFn;
    fn = maybeFn;
  } else {
    timestampSec = nameOrTs;
    fn = tsOrFn;
  }
  return scheduleSerialDebounced(name, timestampSec, fn);
}


