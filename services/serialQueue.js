// Serialized (via `q.running`), debouncing (via `q.lastTsSec`) queue
const serialQueues = new Map(); // name -> queueObject { lastTsSec, running, minGapSecs }
let defaultMinGapSecs = 60;

export function initSerialQueue({ minGapSecs = 30, name } = {}) {
  const gap = Math.max(0, Number(minGapSecs) || 0);
  if (name) {
    // Per-queue debounce
    let q = serialQueues.get(name);
    if (!q) {
      q = { lastTsSec: 0, running: false, minGapSecs: gap };
      serialQueues.set(name, q);
    } else {
      q.minGapSecs = gap;
    }
  } else {
    // Legacy: set default for queues that don't have their own minGapSecs
    defaultMinGapSecs = gap;
  }
}

// Only runs when: (a) beyond debounce window and (b) no run is in progress.
// Otherwise, the trigger is ignored (returns resolved Promise).
export function scheduleSerialDebounced(name, timestampSec, fn) {
  let q = serialQueues.get(name);
  if (!q) {
    q = { lastTsSec: 0, running: false, minGapSecs: defaultMinGapSecs };
    serialQueues.set(name, q);
  }

  const minGapSecs = q.minGapSecs ?? defaultMinGapSecs;

  if (timestampSec - q.lastTsSec <= minGapSecs) {
    console.log(`[Serial Queue] Ignore request at ts ${timestampSec}, because within debounce window of ${minGapSecs} seconds`);
    return Promise.resolve(undefined);
  }

  // By allowing `fn` run only when `q.running = false`, we serialize `fn` calls
  if (q.running) {
    console.log(`[Serial Queue] Ignore request at ts ${timestampSec}, because task running`);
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
