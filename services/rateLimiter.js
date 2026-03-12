// Queue-level RPC rate limiter (multiple providers can use the same queue)
// Fire-and-forget and run drained tasks in parallel via microtask (no awaiting)
let config = { periodMs: 1000, maxInPeriod: 15 };

// Named queues registry so multiple providers can share the same rate limit (e.g., same API key)
const queues = new Map(); // name -> { pending, timestamps, draining, timer, limit }

function getQueue(name) {
  const key = String(name || 'default');
  let q = queues.get(key);
  if (!q) {
    q = { name: key, pending: [], timestamps: [], draining: false, timer: null, limit: undefined };
    queues.set(key, q);
  }
  return q;
}

export function queueNameFromUrl(urlLike) {
  try {
    const u = new URL(String(urlLike));
    const path = u.pathname || '';
    // Alchemy: /v2/<key>
    const v2Idx = path.indexOf('/v2/');
    if (v2Idx !== -1) {
      const key = path.slice(v2Idx + 4).split('/')[0];
      if (key) return `v2:${key}`;
    }
    // Infura: /v3/<key>
    const v3Idx = path.indexOf('/v3/');
    if (v3Idx !== -1) {
      const key = path.slice(v3Idx + 4).split('/')[0];
      if (key) return `v3:${key}`;
    }
    // Generic: api key in query param
    const apiKeyParam = u.searchParams.get('apikey') || u.searchParams.get('api_key') || u.searchParams.get('key');
    if (apiKeyParam) return `q:${apiKeyParam}`;
    return 'default';
  } catch (_) {
    return 'default';
  }
}

export function setQueueLimit(name, limit) {
  const q = getQueue(name);
  q.limit = Math.max(1, Number(limit) || config.maxInPeriod);
}

// ============ Configuration ============
export function initRateLimiter({ periodMs = 1000, maxInPeriod = 15 } = {}) {
  config = { periodMs: Math.max(1, Number(periodMs) || 1000), maxInPeriod: Math.max(1, Number(maxInPeriod) || 15) };
}

// ============ Tracing / Wrapping ============
import { JsonRpcProvider, Transaction } from 'ethers';
import { logRpc, logRpcErr, logStructured } from './logger.js';

export function wrapProviderSend(provider, { queueName, sendUrl } = {}) {
  const originalSend = provider.send.bind(provider);

  // Optional: separate send provider for eth_sendRawTransaction (MEV protection).
  // When sendUrl is set, tx submission routes to this provider while all reads use originalSend.
  let sendDelegate = originalSend;
  if (sendUrl) {
    const sendProvider = new JsonRpcProvider(sendUrl);
    sendDelegate = sendProvider.send.bind(sendProvider);
    const masked = (() => { try { const u = new URL(sendUrl); return u.hostname; } catch { return '(invalid)'; } })();
    console.warn(`[RateLimiter] Using separate send RPC for eth_sendRawTransaction: ${masked}`);
  }

  // Resolve a shared queue name using explicit option first, otherwise provider URL when available
  const provided = (typeof queueName === 'string' && queueName.trim() !== '') ? queueName.trim() : null;
  let inferred = provided || 'default';
  try {
    if (!provided) {
      const url = provider?.connection?.url || provider?._url || provider?.url;
      if (url) inferred = queueNameFromUrl(url);
      console.log("[RateLimiter] Resolved queue name from provider URL: ", inferred);
    } else {
      console.log("[RateLimiter] Using provided queue name: ", inferred);
    }
  } catch (err) {
    console.log("[RateLimiter] Error resolving queue name from provider URL");
    throw err;
  }
  const q = getQueue(inferred);

  // Provider-local state (per-provider closure, NOT shared across providers)
  // Each pair gets its own provider, so these caches are effectively per-pair.
  // The rate limit queue IS shared across all providers (same API key).
  let chainIdHex = null; // memoized eth_chainId for this provider (per-pair)
  let cachedNonce = null; // memoized nonce, refreshed at end of trade cycle (per-pair)
  let cachedBlockNumber = null; // memoized block number, updated by WebSocket events (per-pair)

  // Per-provider cache callbacks — attached to each queued task so that drain()
  // (which may be from a different provider's closure) updates the RIGHT cache.
  function cacheOnSuccess(method, result) {
    if (method === 'eth_chainId' && typeof result === 'string') {
      chainIdHex = result;
    }
    if (method === 'eth_getTransactionCount' && typeof result === 'string') {
      const parsed = parseInt(result, 16);
      if (Number.isFinite(parsed)) cachedNonce = parsed;
    }
    if (method === 'eth_sendRawTransaction' && cachedNonce !== null) {
      cachedNonce++;
    }
  }

  function cacheOnError(method) {
    if (method === 'eth_sendRawTransaction') cachedNonce = null;
  }

  function pruneOld(now) {
    const cutoff = now - config.periodMs;
    // Remove timestamps older than cutoff; timestamps are appended in time order
    while (q.timestamps.length && q.timestamps[0] <= cutoff) q.timestamps.shift();
    // Never keep more than maxInPeriod entries, because we never check beyond that many timestamps to calculate the delay
    if (q.timestamps.length > config.maxInPeriod) {
      q.timestamps.splice(0, q.timestamps.length - config.maxInPeriod);
    }
  }

  function availableSlots(now) {
    pruneOld(now);
    const perLimit = Number.isFinite(q.limit) ? q.limit : config.maxInPeriod;
    return Math.max(0, perLimit - q.timestamps.length);
  }

  // Schedule the drain loop to run in a microtask
  function scheduleDrain() {
    if (q.draining) return; // if already draining, don't schedule another drain
    q.draining = true;
    // All available tasks scheduled in `drain` are fired in parallel
    Promise.resolve().then(drain);
  }

  function drain() {
    try {
      const now = Date.now();
      let slots = availableSlots(now);

      // Dispatch as many as we can right now
      while (slots > 0 && q.pending.length > 0) {
        const task = q.pending.shift();
        const started = Date.now();
        q.timestamps.push(started);

        // Fire without awaiting to allow parallelism within available slots
        task.send(task.method, task.params)
          .then(result => {
            // Delegate cache updates to the task's owning provider closure
            task.onSuccess(task.method, result);
            // Write RPC success CSV if available in context
            try {
              const ms = Date.now() - started;
              logRpc(task.method, ms, { timestamp: started, params: task.params });
            } catch {}
            // Log structured event for eth_sendRawTransaction (post-send, never blocks critical path)
            if (task.method === 'eth_sendRawTransaction') {
              try {
                const providerUsed = task.send !== originalSend ? 'mev_blocker' : 'default';
                const decoded = {};
                try {
                  const txParsed = Transaction.from(task.params[0]);
                  decoded.to = txParsed.to;
                  decoded.selector = txParsed.data?.slice(0, 10) ?? null;
                  decoded.value = txParsed.value?.toString();
                  decoded.maxFeePerGas = txParsed.maxFeePerGas?.toString();
                  decoded.gasLimit = txParsed.gasLimit?.toString();
                  decoded.nonce = txParsed.nonce;
                } catch (_) {}
                logStructured('RPC_SEND_TX', {
                  txHash: result,
                  providerUsed,
                  ...decoded,
                  rawTx: task.params[0],
                });
              } catch (_) {}
            }
            task.resolve(result);
          })
          .catch(err => {
            // Delegate error-side cache updates to the task's owning provider closure
            task.onError(task.method, err);
            const ms = Date.now() - started;
            console.log('[RPC-ERR]', { method: task.method, ms, err: err?.code || err?.message });
            try {
              logRpcErr(task.method, ms, err, { timestamp: started, params: task.params });
            } catch {}
            task.reject(err); // error is thrown to the caller (e.g. ethers) and handled there
          });
        slots--;
      }

      // If no pending tasks, we can stop draining
      if (q.pending.length === 0) {
        q.draining = false;
        if (q.timer) { clearTimeout(q.timer); q.timer = null; }
        return;
      }

      // Still have pending but no slots; compute delay until the oldest timestamp frees
      const oldest = q.timestamps[0];
      const delay = oldest ? Math.max(0, oldest + config.periodMs - Date.now()) : 0;
      if (q.timer) clearTimeout(q.timer);
      // Schedule the callback to run again after `delay`
      q.timer = setTimeout(() => {
        q.timer = null;
        q.draining = false;
        scheduleDrain();
      }, delay);
    } catch (error) {
      q.draining = false; // reset the mutex
      console.error('[RateLimiter] Error in provider drain loop');
      throw error; // Just rate limiter loop errors. No `originalSend` error thrown here.
    }
  }

  provider.send = (method, params) => new Promise((resolve, reject) => {
    // Short-circuit cached `eth_chainId` response (provider-local)
    if (method === 'eth_chainId' && chainIdHex) {
      resolve(chainIdHex);
      return;
    }
    // Short-circuit cached nonce (per-pair, since each pair has own provider)
    if (method === 'eth_getTransactionCount' && cachedNonce !== null) {
      resolve('0x' + cachedNonce.toString(16));
      return;
    }
    // Short-circuit cached block number (updated by WebSocket events)
    if (method === 'eth_blockNumber' && cachedBlockNumber !== null) {
      resolve('0x' + cachedBlockNumber.toString(16));
      return;
    }
    // Push the task to the shared queue, not necessarily running immediately.
    // onSuccess/onError close over THIS provider's cache vars (chainIdHex, cachedNonce)
    // so drain() updates the correct provider even when processing a shared queue.
    // Route eth_sendRawTransaction and eth_getTransactionCount through sendDelegate
    // (MEV-protected RPC if configured). Nonce queries must use the same provider
    // that submitted the TX, since private mempools (e.g., MEV Blocker) are not
    // visible to other RPCs — causing stale nonce on 'pending' tag.
    const send = (method === 'eth_sendRawTransaction' || method === 'eth_getTransactionCount')
      ? sendDelegate : originalSend;
    q.pending.push({ method, params, resolve, reject, send, onSuccess: cacheOnSuccess, onError: cacheOnError });
    scheduleDrain();
  });

  // Expose invalidation method for end-of-cycle nonce refresh
  // Called by SignalExecutor after successful txs, followed by a fresh fetch to prime cache
  provider.invalidateCachedNonce = () => { cachedNonce = null; };

  // Expose methods for block number caching (used by WebSocket block subscription)
  // setCachedBlockNumber: called when WebSocket receives new block
  // clearCachedBlockNumber: called on WebSocket disconnect to fall back to RPC
  provider.setCachedBlockNumber = (blockNum) => {
    if (typeof blockNum === 'number' && Number.isFinite(blockNum)) {
      cachedBlockNumber = blockNum;
    }
  };
  provider.clearCachedBlockNumber = () => { cachedBlockNumber = null; };

  return provider;
}
