/**
 * IP Pool for Aggregator Quote Requests
 *
 * Distributes aggregator HTTP requests across floating IPs to avoid rate limiting.
 * Each pair can be bound to specific IP indices (fixed or round-robin subset),
 * or default to round-robin across the entire pool.
 *
 * No-op when QUOTE_FLOATING_IPS is unset — all functions degrade gracefully.
 */

import https from 'https';
import tls from 'tls';

// Lazy-loaded undici (only needed when pool is active)
let Agent = null;

// Module state
let pool = [];           // Array of { ip, dispatcher, httpsAgent }
let pairBindings = [];   // Array of { indices: number[], counter: number } per pair
let globalCounter = 0;   // Round-robin counter for unbound pairs

// Stats tracking: Map<"ip|adapter", { success: number, fail: number, history: Array<{ok, ts}> }>
const stats = new Map();

// Prune history entries older than 24h every N pushes
const HISTORY_PRUNE_INTERVAL = 500;
const HISTORY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Lazy-load undici Agent class. Called during initIpPool and addIp.
 */
async function ensureUndici() {
  if (Agent) return;
  const undici = await import('undici');
  Agent = undici.Agent;
}

/**
 * Initialize the IP pool from QUOTE_FLOATING_IPS env var.
 * Called once from index.js at startup.
 */
export async function initIpPool() {
  const raw = process.env.QUOTE_FLOATING_IPS;
  if (!raw || !raw.trim()) {
    return;
  }

  await ensureUndici();

  const ips = raw.split(',').map(s => s.trim()).filter(Boolean);
  for (const ip of ips) {
    pool.push(createEntry(ip));
  }

  console.log(`[IpPool] Initialized with ${pool.length} IPs: ${pool.map((e, i) => `[${i}] ${e.ip}`).join(', ')}`);
}

/**
 * Set per-pair IP binding. Pass empty array to clear binding (full-pool round-robin).
 * @param {number} pairIndex - Pair index
 * @param {number[]} indices - Array of pool indices to round-robin, or empty to clear
 */
export function setPairBinding(pairIndex, indices) {
  if (pool.length === 0) return;

  // Empty indices = clear binding (return to full-pool round-robin)
  if (indices.length === 0) {
    delete pairBindings[pairIndex];
    console.log(`[IpPool] Pair ${pairIndex} unbound (using full pool)`);
    return;
  }

  const valid = indices.filter(i => i >= 0 && i < pool.length);
  if (valid.length === 0) {
    console.warn(`[IpPool] No valid indices for pair ${pairIndex} (requested: ${indices.join(',')}), using full pool`);
    return;
  }
  pairBindings[pairIndex] = { indices: valid, counter: 0 };
  const mode = valid.length === 1 ? 'fixed' : 'round-robin';
  console.log(`[IpPool] Pair ${pairIndex} bound to indices=[${valid.join(',')}] (${mode})`);
}

/**
 * Get the next IP binding for a pair's quote request.
 * Returns { ip, dispatcher, httpsAgent } or null if no pool configured.
 *
 * @param {number} pairIndex - Pair index
 * @returns {{ ip: string, dispatcher: object, httpsAgent: object } | null}
 */
export function getNextIp(pairIndex) {
  if (pool.length === 0) return null;

  const binding = pairBindings[pairIndex];
  let entry;

  if (binding && binding.indices.length > 0) {
    const idx = binding.indices[binding.counter % binding.indices.length];
    binding.counter++;
    entry = pool[idx];
  } else {
    entry = pool[globalCounter % pool.length];
    globalCounter++;
  }

  if (!entry) return null;
  return { ip: entry.ip, dispatcher: entry.dispatcher, httpsAgent: entry.httpsAgent };
}

/**
 * Record a quote result for stats tracking.
 * @param {string} ip - IP address used
 * @param {string} adapter - Adapter name (e.g., 'ParaSwap')
 * @param {boolean} success - Whether the quote succeeded
 */
export function recordResult(ip, adapter, success) {
  const key = `${ip}|${adapter}`;
  let entry = stats.get(key);
  if (!entry) {
    entry = { success: 0, fail: 0, history: [] };
    stats.set(key, entry);
  }
  if (success) {
    entry.success++;
  } else {
    entry.fail++;
  }
  entry.history.push({ ok: success, ts: Date.now() });

  // Periodically prune old history entries to prevent unbounded growth
  if (entry.history.length % HISTORY_PRUNE_INTERVAL === 0) {
    const cutoff = Date.now() - HISTORY_MAX_AGE_MS;
    entry.history = entry.history.filter(h => h.ts >= cutoff);
  }
}

/**
 * Get IP stats for display.
 * Returns stats grouped by IP, then by adapter.
 * @returns {Array<{ ip: string, index: number, adapters: Array<{ adapter: string, total: number, success: number, fail: number, rate: number, last24h: { total: number, success: number, fail: number, rate: number } }> }>}
 */
export function getIpStats() {
  const now = Date.now();
  const dayAgo = now - HISTORY_MAX_AGE_MS;

  // Group by IP
  const ipMap = new Map();
  for (const [key, entry] of stats) {
    const [ip, adapter] = key.split('|');
    if (!ipMap.has(ip)) ipMap.set(ip, []);

    const last24h = entry.history.filter(h => h.ts >= dayAgo);
    const s24 = last24h.filter(h => h.ok).length;
    const f24 = last24h.length - s24;

    ipMap.get(ip).push({
      adapter,
      total: entry.success + entry.fail,
      success: entry.success,
      fail: entry.fail,
      rate: entry.success + entry.fail > 0 ? entry.success / (entry.success + entry.fail) : 1,
      last24h: {
        total: last24h.length,
        success: s24,
        fail: f24,
        rate: last24h.length > 0 ? s24 / last24h.length : 1,
      },
    });
  }

  // Build result with pool index
  const result = [];
  for (let idx = 0; idx < pool.length; idx++) {
    const entry = pool[idx];
    const adapters = ipMap.get(entry.ip) || [];
    result.push({ ip: entry.ip, index: idx, adapters });
  }

  // Include stats for IPs no longer in pool
  for (const [ip, adapters] of ipMap) {
    if (!pool.some(e => e.ip === ip)) {
      result.push({ ip, index: -1, adapters });
    }
  }

  return result;
}

/**
 * Add a new IP to the pool. Returns the new index.
 * Lazy-loads undici if not already loaded (supports adding IPs via REPL
 * even when QUOTE_FLOATING_IPS was not set at startup).
 * @param {string} ip
 * @returns {Promise<number>} New pool index
 */
export async function addIp(ip) {
  await ensureUndici();
  const entry = createEntry(ip);
  pool.push(entry);
  const idx = pool.length - 1;
  console.log(`[IpPool] Added IP ${ip} at index ${idx}`);
  return idx;
}

/**
 * Remove an IP from the pool by address. Closes its agents.
 * @param {string} ip
 * @returns {boolean} Whether the IP was found and removed
 */
export function removeIp(ip) {
  const idx = pool.findIndex(e => e.ip === ip);
  if (idx === -1) return false;

  destroyEntry(pool[idx]);
  pool.splice(idx, 1);

  // Update pair bindings — remove references to deleted index, shift higher indices down
  for (let p = 0; p < pairBindings.length; p++) {
    const binding = pairBindings[p];
    if (!binding) continue;
    binding.indices = binding.indices
      .filter(i => i !== idx)
      .map(i => i > idx ? i - 1 : i);
    if (binding.indices.length === 0) {
      delete pairBindings[p];
      console.warn(`[IpPool] Pair ${p} binding cleared (last bound IP removed), using full pool`);
    }
  }

  console.log(`[IpPool] Removed IP ${ip} (was index ${idx}), pool size: ${pool.length}`);
  return true;
}

/**
 * Replace IP at an existing index. Pairs referencing that index auto-update.
 * @param {number} index - Pool index to replace
 * @param {string} newIp - New IP address
 * @returns {boolean}
 */
export function swapIp(index, newIp) {
  if (index < 0 || index >= pool.length) return false;

  const oldIp = pool[index].ip;
  destroyEntry(pool[index]);
  pool[index] = createEntry(newIp);

  console.log(`[IpPool] Swapped index ${index}: ${oldIp} → ${newIp}`);
  return true;
}

/**
 * Get pool status for REPL display.
 * @returns {{ pool: Array<{index: number, ip: string}>, bindings: Array<{pairIndex: number, indices: number[]}> }}
 */
export function getPoolStatus() {
  return {
    pool: pool.map((e, i) => ({ index: i, ip: e.ip })),
    bindings: pairBindings
      .map((b, i) => b ? { pairIndex: i, indices: b.indices } : null)
      .filter(Boolean),
  };
}

// ---- Internal helpers ----

function createEntry(ip) {
  const entry = {
    ip,
    dispatcher: null,
    httpsAgent: new https.Agent({ localAddress: ip, maxSockets: 64, family: 4 }),
  };

  if (Agent) {
    // undici's built-in connect: { localAddress } doesn't bind the socket.
    // Use a custom connector with tls.connect to force the local address.
    // Must match undici's built-in connector (lib/core/connect.js) closely:
    //   - ALPNProtocols, highWaterMark, setNoDelay, setKeepAlive, return socket
    // family:4 is required — DNS may resolve to IPv6 which can't bind to an IPv4 localAddress.
    entry.dispatcher = new Agent({
      connect: (opts, cb) => {
        const p = Number(opts.port);
        const port = Number.isFinite(p) ? p : 443;
        const socket = tls.connect({
          highWaterMark: 16384,
          host: opts.hostname,
          port,
          servername: opts.servername || opts.hostname,
          localAddress: ip,
          family: 4,
          ALPNProtocols: ['http/1.1'],
        });

        socket.setKeepAlive(true, 60e3);
        socket.setNoDelay(true);

        socket.once('secureConnect', () => {
          if (cb) { const c = cb; cb = null; c(null, socket); }
        });
        socket.on('error', (err) => {
          if (cb) { const c = cb; cb = null; c(err); }
        });

        return socket;
      },
      connections: 64,
    });
  }

  return entry;
}

function destroyEntry(entry) {
  try { entry.dispatcher?.close(); } catch (e) { console.warn('[IpPool] Error closing dispatcher:', e.message); }
  try { entry.httpsAgent?.destroy(); } catch (e) { console.warn('[IpPool] Error destroying httpsAgent:', e.message); }
}
