// Parallel fire-and-forget rate limiter
const queues = new Map();
let config = { periodMs: 1000, maxInPeriod: 15 };

class QueueState {
  constructor() {
    this.timestamps = []; // Append when new task fired; pruned when a new `scheduleProcess` loop runs
    this.pending = []; // Append when new task scheduled; drained when a new task fired
    this.timer = null; // Used to delay `scheduleProcess` loop when we have pending tasks but no available slots to fire tasks
    this.draining = false; // Used as a mutex to prevent multiple concurrent runs of `scheduleProcess` loop
  }
}

function getQueue(name) {
  if (!queues.has(name)) queues.set(name, new QueueState());
  return queues.get(name);
}

function pruneOldTimestamps(q, now) {
  const cutoff = now - config.periodMs;
  // Remove timestamps older than cutoff; timestamps are appended in time order
  while (q.timestamps.length && q.timestamps[0] <= cutoff) q.timestamps.shift();
  // Bound memory: never keep more than maxInPeriod entries
  if (q.timestamps.length > config.maxInPeriod) {
    q.timestamps.splice(0, q.timestamps.length - config.maxInPeriod);
  }
}

async function runTask(task) {
  try {
    const res = await task.fn();
    task.resolve(res);
  } catch (err) {
    task.reject(err);
  }
}

function scheduleProcess(name) {
  // In a burst of multiple `schedule` calls, the first call(...) sets q.draining = true and enqueues one microtask; 
  // subsequent calls in the same tick just push to q.pending 
  // (they see q.draining = true and don't enqueue another drain).
  const q = getQueue(name);
  if (q.draining) return;
  q.draining = true;

  const process = async () => {
    try {
      const now = Date.now();
      pruneOldTimestamps(q, now);
      // console.log("[queue] pending length: ", q.pending.length);
      // console.log("[queue] in window length: ", q.timestamps.length);
      
      let available = Math.max(0, config.maxInPeriod - q.timestamps.length);

      // Dispatch as many as allowed right now
      while (available > 0 && q.pending.length > 0) {
        const task = q.pending.shift();
        q.timestamps.push(Date.now());
        // Fire and forget; don't await to allow parallel within available slots
        runTask(task); // network task error handling is done in `runTask` and thrown to the caller of `scheduleRpc`
        available -= 1;
      }

      // Because there are no pending tasks left, `scheduleProcess` loop will only run next time user schedules a new task
      if (q.pending.length === 0) {
        q.draining = false;
        q.timer = null;
        return;
      }

      // If we reach here, we still have pending tasks but no available slots, 
      // and therefore need to wait until the oldest timestamp leaves the window
      // console.log("[queue limit hit] pending length: ", q.pending.length);
      // console.log("[queue limit hit] in window length: ", q.timestamps.length);

      const oldest = q.timestamps[0];
      const delay = Math.max(0, oldest + config.periodMs - Date.now());
      // console.log("[queue limit hit] delay: ", delay);
      if (q.timer) clearTimeout(q.timer);
      // Timer: callback is fired once delay is over
      q.timer = setTimeout(() => {
        q.timer = null; // Callback resets timer for next use
        q.draining = false; // Set draining to false so we can run the next `scheduleProcess` loop
        scheduleProcess(name);
      }, delay);
    } catch (error) {
      q.draining = false;
      // This catches non network task related error in the `scheduleProcess` loop per se
      // Network task error is handled in `runTask`
      console.error(`[RateLimiter] Error in ${name} scheduleProcess loop`);
      throw error;
    }
  };

  // Use microtask to batch bursts
  // Note: Promise.resolve().then() schedules the call back `process` as a microtask, which runs after the current call stack finishes
  Promise.resolve().then(process);
}

export function initRateLimiter({ periodMs = 1000, maxInPeriod = 15 } = {}) {
  config = { periodMs: Math.max(1, Number(periodMs) || 1000), maxInPeriod: Math.max(1, Number(maxInPeriod) || 15) };
}

export function schedule(queueName, fn) {
  const q = getQueue(queueName);
  return new Promise((resolve, reject) => {
    // Pushing of pending tasks are call stack tasks, 
    // which will run before the microtask `process` if we have multiple `schedule` calls in the same call stack
    q.pending.push({ fn, resolve, reject });
    scheduleProcess(queueName);
  });
}

export function scheduleRpc(fn) {
  return schedule('rpc', fn);
}

export function scheduleWs(fn) {
  return schedule('ws', fn);
}
