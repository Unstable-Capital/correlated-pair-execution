import { AsyncLocalStorage } from 'async_hooks';
import fs from 'fs';

const als = new AsyncLocalStorage();
let installed = false;
let quietMode = false;
let globalStream = null;
let globalStructuredLogger = null;

const original = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console)
};

/**
 * Set a global fallback file stream for messages outside ALS context.
 * Messages from WebSocket callbacks, event emitters, etc. go here instead of being lost.
 * @param {WriteStream} stream - File stream to write to
 */
export function setGlobalStream(stream) {
  globalStream = stream;
}

/**
 * Set a global fallback structured logger for events outside ALS context.
 * Used by WebSocket callbacks, event emitters, etc.
 * @param {import('./NdjsonLogger.js').NdjsonLogger} logger - Structured NDJSON logger
 */
export function setGlobalStructuredLogger(logger) {
  globalStructuredLogger = logger;
}

/**
 * Log a structured event to the pair's NDJSON file.
 * Reads structuredLogger from ALS context, falls back to globalStructuredLogger.
 * Best-effort: never throws.
 * @param {string} eventType - Event type (e.g., 'BLOCK_ARRIVAL', 'SIGNAL', 'TX_SENT')
 * @param {Object} data - Event data fields
 */
export function logStructured(eventType, data) {
  try {
    const ctx = als.getStore();
    const logger = ctx?.structuredLogger ?? globalStructuredLogger;
    if (logger) {
      const cycle = getActiveCycle();
      logger.log({ t: Date.now(), event: eventType, ...(cycle ? { cycleId: cycle.id } : {}), ...data });
    }
  } catch (_) {
    // best-effort, never throw
  }
}

/**
 * Enable quiet mode - suppresses console.log/info output (warn/error always show).
 * Logs still go to files.
 */
export function enableQuietMode() {
  quietMode = true;
}

/**
 * Disable quiet mode - console output resumes.
 */
export function disableQuietMode() {
  quietMode = false;
}

/**
 * Check if quiet mode is enabled.
 */
export function isQuietMode() {
  return quietMode;
}

/**
 * Write directly to console, bypassing quiet mode (for REPL use).
 */
export function consoleWrite(level, ...args) {
  original[level](...args);
}

/**
 * Write to a specific log stream (for REPL commands targeting a specific pair).
 * @param {WriteStream} stream - File stream to write to
 * @param {string} prefix - Optional prefix (e.g., "[Pair 0]")
 * @param {...any} args - Log arguments
 */
export function writeToStream(stream, prefix, ...args) {
  if (stream && typeof stream.write === 'function') {
    const msg = args.map(stringify).join(' ');
    const prefixStr = prefix ? `${prefix} ` : '';
    stream.write(`[${new Date().toISOString()}] ${prefixStr}${msg}\n`);
  }
}

export function stringify(arg) {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) {
    const out = {
      name: arg.name,
      message: arg.message,
      code: arg.code,
      shortMessage: arg.shortMessage,
      reason: arg.reason,
      stack: arg.stack,
    };
    // include enumerable own props (ethers errors often attach nested info)
    for (const k in arg) {
      if (!(k in out)) out[k] = arg[k];
    }
    try { return JSON.stringify(out); } catch (_) { return `${arg.name || 'Error'}: ${arg.message}`; }
  }
  try { return JSON.stringify(arg); } catch (_) { return String(arg); }
}

function write(level, ...args) {
  const ctx = als.getStore();
  const msg = args.map(stringify).join(' ');

  // Write to file stream: ALS context stream first, fall back to globalStream
  const stream = ctx?.stream ?? globalStream;
  if (stream && typeof stream.write === 'function') {
    const prefix = ctx?.prefix ? `${ctx.prefix} ` : '';
    stream.write(`[${new Date().toISOString()}] ${prefix}${msg}\n`);
  }

  // Write to console: warn/error always show, log/info suppressed in quiet mode
  const suppressConsole = quietMode && level !== 'warn' && level !== 'error';
  if (!suppressConsole) {
    const consoleLine = `${ctx?.prefix ? ctx.prefix + ' ' : ''}${msg}`;
    original[level](consoleLine);
  }
}

export function installConsoleIntercept() {
  if (installed) return;
  console.log = (...args) => write('log', ...args);
  console.info = (...args) => write('info', ...args);
  console.warn = (...args) => write('warn', ...args);
  console.error = (...args) => write('error', ...args);
  installed = true;
}

export function runWithLoggerContext(ctx, fn) {
  return als.run(ctx, fn);
}

export function getLoggerContext() {
  return als.getStore();
}

export function createFileStream(filePath) {
  if (!filePath) return null;
  const dir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '.';
  try { fs.mkdirSync(dir, { recursive: true }); } catch {
    console.error(`[Logger] Failed to create directory: ${dir}`);
    process.exit(1);
  }
  return fs.createWriteStream(filePath, { flags: 'a' });
}

// ============ Stream helpers ============
export function logTrade(...args) {
  try {
    const ctx = als.getStore();
    if (ctx?.tradeStream && typeof ctx.tradeStream.write === 'function') {
      const msg = args.map(stringify).join(' ');
      ctx.tradeStream.write(`[${new Date().toISOString()}] ${msg}\n`);
    }
  } catch (_) {
    // best-effort, never throw
  }
}

// ============ RPC Timing Aggregation ============
// Aggregated stats by method (for end-of-run summaries via printRpcStats)
// Detailed per-call logging goes to CSV via logRpc()
const rpcStats = {};

function recordRpcTiming(method, ms, isError = false) {
  if (!rpcStats[method]) {
    rpcStats[method] = { count: 0, errorCount: 0, totalMs: 0, maxMs: 0, minMs: Infinity };
  }
  const s = rpcStats[method];
  s.count++;
  if (isError) s.errorCount++;
  s.totalMs += ms;
  s.maxMs = Math.max(s.maxMs, ms);
  s.minMs = Math.min(s.minMs, ms);
}

export function getRpcStats() {
  const result = {};
  for (const [method, data] of Object.entries(rpcStats)) {
    result[method] = {
      ...data,
      avgMs: data.count > 0 ? Math.round(data.totalMs / data.count) : 0,
      minMs: data.minMs === Infinity ? 0 : data.minMs,
    };
  }
  return result;
}

export function resetRpcStats() {
  for (const key of Object.keys(rpcStats)) {
    delete rpcStats[key];
  }
}

export function printRpcStats() {
  const s = getRpcStats();
  const methods = Object.keys(s).sort((a, b) => s[b].totalMs - s[a].totalMs);

  if (methods.length === 0) {
    console.log('[RPC Stats] No calls recorded');
    return;
  }

  console.log('\n[RPC Stats] Summary (sorted by total time):');
  console.log('-'.repeat(90));
  console.log(`${'Method'.padEnd(35)} ${'Count'.padStart(8)} ${'Errors'.padStart(8)} ${'Total'.padStart(10)} ${'Avg'.padStart(8)} ${'Max'.padStart(8)}`);
  console.log('-'.repeat(90));

  for (const method of methods) {
    const d = s[method];
    console.log(
      `${method.padEnd(35)} ${String(d.count).padStart(8)} ${String(d.errorCount).padStart(8)} ${(d.totalMs + 'ms').padStart(10)} ${(d.avgMs + 'ms').padStart(8)} ${(d.maxMs + 'ms').padStart(8)}`
    );
  }
  console.log('-'.repeat(90));

  const totalCalls = methods.reduce((sum, m) => sum + s[m].count, 0);
  const totalErrors = methods.reduce((sum, m) => sum + s[m].errorCount, 0);
  const totalTime = methods.reduce((sum, m) => sum + s[m].totalMs, 0);
  console.log(`${'TOTAL'.padEnd(35)} ${String(totalCalls).padStart(8)} ${String(totalErrors).padStart(8)} ${(totalTime + 'ms').padStart(10)}`);
  console.log('');
}

/**
 * Extract context from RPC params for logging.
 * @param {string} method - RPC method name
 * @param {Array} params - RPC params array
 * @returns {{ target: string, selector: string, txHash: string }}
 */
function extractRpcContext(method, params) {
  const result = { target: '', selector: '', txHash: '' };

  try {
    if (method === 'eth_call' || method === 'eth_sendTransaction' || method === 'eth_estimateGas') {
      const tx = params?.[0];
      if (tx?.to) {
        result.target = String(tx.to).toLowerCase();
      }
      if (tx?.data && typeof tx.data === 'string' && tx.data.length >= 10) {
        result.selector = tx.data.slice(0, 10); // 0x + 4 bytes
      }
    } else if (method === 'eth_getTransactionReceipt') {
      if (params?.[0] && typeof params[0] === 'string') {
        result.txHash = params[0];
      }
    }
  } catch (_) {
    // best-effort extraction, don't fail
  }

  return result;
}

/**
 * Log successful RPC call with timing and context.
 * @param {string} method - RPC method name
 * @param {number} ms - Duration in milliseconds
 * @param {Object} options - Additional options
 * @param {number} [options.timestamp] - Request timestamp (Date.now())
 * @param {Array} [options.params] - RPC params for context extraction
 */
export function logRpc(method, ms, { timestamp, params } = {}) {
  try {
    const ts = timestamp || Date.now();
    recordRpcTiming(method, ms, false);
    recordCycleRpc(method, ms, ts);
    const ctx = als.getStore();
    if (ctx?.rpcStream && typeof ctx.rpcStream.write === 'function') {
      const { target, selector, txHash } = extractRpcContext(method, params);
      // CSV: timestamp,method,target,selector,txHash,ms
      ctx.rpcStream.write(`${ts},${method},${target},${selector},${txHash},${ms}\n`);
    }
  } catch (_) {
    // best-effort, never throw
  }
}

/**
 * Log failed RPC call with timing, context, and error.
 * @param {string} method - RPC method name
 * @param {number} ms - Duration in milliseconds
 * @param {Error} err - The error object
 * @param {Object} options - Additional options
 * @param {number} [options.timestamp] - Request timestamp (Date.now())
 * @param {Array} [options.params] - RPC params for context extraction
 */
export function logRpcErr(method, ms, err, { timestamp, params } = {}) {
  try {
    recordRpcTiming(method, ms, true);
    const ctx = als.getStore();
    if (ctx?.rpcErrStream && typeof ctx.rpcErrStream.write === 'function') {
      const ts = timestamp || Date.now();
      const { target, selector, txHash } = extractRpcContext(method, params);
      const full = stringify(err);
      const escaped = `"${String(full).replace(/"/g, '""')}"`; // CSV-escape quotes
      // CSV: timestamp,method,target,selector,txHash,ms,err
      ctx.rpcErrStream.write(`${ts},${method},${target},${selector},${txHash},${ms},${escaped}\n`);
    }
  } catch (_) {
    // best-effort, never throw
  }
}

// ============ Cycle Profiling ============
// Track milestones and RPC calls within a trade cycle for timing analysis.
// Cycle state lives in ALS context when available (multi-pair safe for auto-runs),
// with module-level fallback for REPL/armed signal (startCycle called outside ALS).

/** @typedef {{ id: string, label: string, startTime: number, pairId: number|null, events: Array }} CycleState */

/** Module-level fallback for cycles started outside ALS (REPL, armed signal) */
let moduleCycleState = null;

/** Get the active cycle state: ALS context first, module-level fallback. */
function getActiveCycle() {
  const ctx = als.getStore();
  return ctx?.cycleState ?? moduleCycleState;
}

/** Store cycle state in ALS if available, otherwise module-level. */
function setActiveCycle(state) {
  const ctx = als.getStore();
  if (ctx) {
    ctx.cycleState = state;
  } else {
    moduleCycleState = state;
  }
}

/** Clear cycle state from wherever it was stored. */
function clearActiveCycle() {
  const ctx = als.getStore();
  if (ctx) {
    ctx.cycleState = null;
  } else {
    moduleCycleState = null;
  }
}

/**
 * Start a new cycle for profiling.
 * Stores in ALS context if available (auto-runs), otherwise module-level (REPL/armed signal).
 * @param {string} [label='CYCLE'] - Label for the cycle
 * @param {number|null} [pairId=null] - Pair index to scope cycle events (null = accept all pairs)
 * @returns {string} Cycle ID
 */
export function startCycle(label = 'CYCLE', pairId = null) {
  const cycleId = `${label}_${Date.now()}`;
  setActiveCycle({ id: cycleId, label, startTime: Date.now(), pairId, events: [] });
  logMilestone('CYCLE_START');
  return cycleId;
}

/**
 * End the current cycle and return results.
 * Sinks full cycle data to structured NDJSON via CYCLE_ANALYSIS event.
 * @returns {{ id: string, label: string, events: Array, durationMs: number } | null}
 */
export function endCycle() {
  const state = getActiveCycle();
  if (!state) return null;
  logMilestone('CYCLE_END');
  const result = {
    id: state.id,
    label: state.label,
    events: [...state.events],
    durationMs: Date.now() - state.startTime,
  };
  clearActiveCycle();
  logStructured('CYCLE_ANALYSIS', {
    id: result.id,
    label: result.label,
    durationMs: result.durationMs,
    events: result.events,
  });
  return result;
}

/**
 * Log a milestone event within the current cycle.
 * @param {string} name - Milestone name (e.g., 'SIGNAL_DETERMINED', 'ACTION_DETERMINED', 'ETHERS_TX_SENT')
 * @param {Object} [metadata={}] - Additional metadata to include
 */
export function logMilestone(name, metadata = {}) {
  const state = getActiveCycle();
  if (!state) return;
  const now = Date.now();
  state.events.push({
    type: 'MILESTONE',
    name,
    timestamp: now,
    elapsed: now - state.startTime,
    ...metadata,
  });
}

/**
 * Log a block arrival within the current cycle.
 * Called from executor's newBlock handler.
 * Skips the event if pairId doesn't match the active cycle's pairId
 * (prevents cross-pair block contamination in multi-chain setups).
 * @param {number} blockNumber
 * @param {number|null} [pairId=null] - Pair index of the block source
 */
export function logBlockArrival(blockNumber, pairId = null) {
  const state = getActiveCycle();
  if (!state) return;
  // Filter blocks from other pairs (both must be non-null to filter)
  if (pairId != null && state.pairId != null && pairId !== state.pairId) return;
  const now = Date.now();
  state.events.push({
    type: 'BLOCK',
    name: String(blockNumber),
    timestamp: now,
    elapsed: now - state.startTime,
  });
}

/**
 * Log an aggregator's price/route fetch (request #1).
 * @param {string} adapterName - Aggregator name
 * @param {number} durationMs - Time for the price request
 * @param {number} startedAt - Timestamp when price fetch started (for elapsed time)
 */
export function logFetchPrice(adapterName, durationMs, startedAt) {
  const state = getActiveCycle();
  if (!state) return;
  state.events.push({
    type: 'FETCH_PRICE',
    name: adapterName,
    timestamp: startedAt,
    elapsed: startedAt - state.startTime,
    durationMs,
  });
}

/**
 * Log an aggregator's build/assemble fetch (request #2).
 * @param {string} adapterName - Aggregator name
 * @param {number} durationMs - Time for the build request
 * @param {number} startedAt - Timestamp when build fetch started (for elapsed time)
 */
export function logFetchBuild(adapterName, durationMs, startedAt) {
  const state = getActiveCycle();
  if (!state) return;
  state.events.push({
    type: 'FETCH_BUILD',
    name: adapterName,
    timestamp: startedAt,
    elapsed: startedAt - state.startTime,
    durationMs,
  });
}

/**
 * Log aggregator quote result with price and BPS from mean.
 * Called after quote validation in getComparedQuotes.
 * @param {string} adapterName - Aggregator name
 * @param {number} quotePrice - Quote price for display (in token1/token0 terms)
 * @param {number} bpsFromMean - Pre-calculated BPS from mean (handles direction)
 * @param {number} displayBaseBps - Signed base BPS for display (signal threshold, direction-aware)
 * @param {number|null} displayAdjustBps - Signed adjustment BPS for display (execution tolerance), null if not in targetBps mode
 * @param {boolean} wantsHighPrice - True if price should be >= target, false if <= target
 * @param {boolean} meetsTarget - Whether quote meets the target
 */
export function logQuoteResult(adapterName, quotePrice, bpsFromMean, displayBaseBps, displayAdjustBps, wantsHighPrice, meetsTarget) {
  const state = getActiveCycle();
  if (!state) return;
  const now = Date.now();
  state.events.push({
    type: 'FETCH_COMPLETE',
    name: adapterName,
    timestamp: now,
    elapsed: now - state.startTime,
    quotePrice,
    bpsFromMean,
    displayBaseBps,
    displayAdjustBps,
    wantsHighPrice,
    meetsTarget,
  });
}

/**
 * Log an aggregator fetch timeout within the current cycle.
 * @param {string} adapterName - Aggregator name (e.g., 'kyberswap', 'paraswap', 'odos')
 * @param {number} durationMs - Time from fetch start to timeout
 * @param {number} startedAt - Timestamp when fetch started (for elapsed time)
 */
export function logFetchTimeout(adapterName, durationMs, startedAt) {
  const state = getActiveCycle();
  if (!state) return;
  state.events.push({
    type: 'FETCH_TIMEOUT',
    name: adapterName,
    timestamp: startedAt,
    elapsed: startedAt - state.startTime,
    durationMs,
  });
}

/**
 * Log a fetch failure (error, not timeout).
 * @param {string} adapterName - Aggregator name
 * @param {number} durationMs - Time until failure
 * @param {string} [error] - Optional error message
 * @param {number} startedAt - Timestamp when fetch started (for elapsed time)
 */
export function logFetchFail(adapterName, durationMs, error = null, startedAt = null) {
  const state = getActiveCycle();
  if (!state) return;
  const timestamp = startedAt ?? Date.now();
  state.events.push({
    type: 'FETCH_FAIL',
    name: adapterName + (error ? `: ${error.slice(0, 50)}` : ''),
    timestamp,
    elapsed: timestamp - state.startTime,
    durationMs,
  });
}

/**
 * Log quote fetch complete with ranking.
 * @param {string[]} ranking - Array of adapter names in rank order (best first)
 * @param {number} pending - Number of adapters still pending
 */
export function logQuoteFetchComplete(ranking, pending = 0) {
  const state = getActiveCycle();
  if (!state) return;
  const now = Date.now();
  const rankingStr = ranking.length > 0 ? ` [${ranking.join(', ')}]` : '';
  const pendingStr = pending > 0 ? ` (+${pending} pending)` : '';
  state.events.push({
    type: 'MILESTONE',
    name: `QUOTE_FETCH_COMPLETE${rankingStr}${pendingStr}`,
    timestamp: now,
    elapsed: now - state.startTime,
  });
}

/**
 * Record an RPC call in the current cycle (called from logRpc).
 * @param {string} method - RPC method name
 * @param {number} ms - Duration in milliseconds
 * @param {number} timestamp - Request start timestamp
 */
function recordCycleRpc(method, ms, timestamp) {
  const state = getActiveCycle();
  if (!state) return;
  state.events.push({
    type: 'RPC',
    name: method,
    timestamp,
    elapsed: timestamp - state.startTime,
    durationMs: ms,
  });
}

/**
 * Get the current cycle state (for testing/debugging).
 * Checks ALS context first, falls back to module-level.
 * @returns {{ id: string, label: string, startTime: number, eventCount: number } | null}
 */
export function getCurrentCycle() {
  const state = getActiveCycle();
  if (!state) return null;
  return {
    id: state.id,
    label: state.label,
    startTime: state.startTime,
    eventCount: state.events.length,
  };
}

/**
 * Print cycle analysis with timeline and critical path metrics.
 * Uses consoleWrite to bypass quiet mode so output is always visible.
 * @param {Object} [cycleResult] - Result from endCycle(), or uses last ended cycle events
 * @param {Function} [printFn] - Optional print function (for testing)
 */
export function printCycleAnalysis(cycleResult, printFn = null) {
  const events = cycleResult?.events ?? getActiveCycle()?.events ?? [];
  const durationMs = cycleResult?.durationMs;
  const label = cycleResult?.label ?? 'CYCLE';

  // Use consoleWrite to bypass quiet mode, or custom print function for testing
  const print = printFn ?? ((...args) => consoleWrite('log', ...args));

  if (events.length === 0) {
    print('[Cycle Analysis] No events recorded');
    return;
  }

  print(`\n[Cycle Analysis] ${label}`);
  print('='.repeat(100));

  // Timeline header
  print(`${'Elapsed'.padStart(10)} ${'Duration'.padStart(10)} ${'Type'.padEnd(14)} ${'Name'}`);
  print('-'.repeat(100));

  // Sort events by elapsed time for correct timeline display
  const sortedEvents = [...events].sort((a, b) => a.elapsed - b.elapsed);

  // Print events in chronological order
  for (const event of sortedEvents) {
    // Skip 0ms FETCH_BUILD events (quote-only mode, no build phase)
    if (event.type === 'FETCH_BUILD' && event.durationMs === 0) continue;

    const elapsed = `${event.elapsed}ms`.padStart(10);
    const hasDuration = event.type === 'RPC' || event.type === 'FETCH_PRICE' || event.type === 'FETCH_BUILD' || event.type === 'FETCH_TIMEOUT' || event.type === 'FETCH_FAIL';
    const duration = hasDuration ? `${event.durationMs}ms`.padStart(10) : ''.padStart(10);
    const type = event.type.padEnd(14);

    // Special formatting for FETCH_COMPLETE events
    if (event.type === 'FETCH_COMPLETE') {
      const bpsSign = event.bpsFromMean >= 0 ? '+' : '';
      const bpsStr = `${bpsSign}${event.bpsFromMean.toFixed(2)}bps`;
      const priceStr = event.quotePrice.toFixed(10);

      // Build target breakdown string: "target >= Xbps = baseBps + adjustBps"
      // wantsHighPrice: true = price >= target, false = price <= target
      let targetStr = '';
      if (event.displayAdjustBps != null) {
        const baseBps = event.displayBaseBps ?? 0;
        const adjustBps = event.displayAdjustBps;
        const totalTarget = baseBps + adjustBps;
        const compareOp = event.wantsHighPrice ? '>=' : '<=';
        const adjustSign = adjustBps >= 0 ? '+' : '';
        const resultStr = event.meetsTarget ? '✓' : '❌';
        targetStr = `, target ${compareOp} ${totalTarget}bps = ${baseBps}bps ${adjustSign}${adjustBps}bps ${resultStr}`;
      }

      print(`${elapsed} ${duration} ${type} ${event.name}: ${priceStr} (${bpsStr}${targetStr})`);
    } else {
      print(`${elapsed} ${duration} ${type} ${event.name}`);
    }
  }

  print('-'.repeat(100));

  // Calculate critical path metrics
  const milestones = events.filter(e => e.type === 'MILESTONE');
  const rpcs = events.filter(e => e.type === 'RPC');

  const actionDetermined = milestones.find(m => m.name === 'ACTION_DETERMINED');
  const firstTxSent = milestones.find(m => m.name === 'ETHERS_TX_SENT');

  print('\n[Critical Path Metrics]');

  if (actionDetermined && firstTxSent) {
    const criticalPathMs = firstTxSent.elapsed - actionDetermined.elapsed;
    const criticalRpcs = rpcs.filter(r => r.elapsed >= actionDetermined.elapsed && r.elapsed <= firstTxSent.elapsed);
    print(`  ACTION_DETERMINED → ETHERS_TX_SENT: ${criticalPathMs}ms`);
    print(`  RPC calls in critical path: ${criticalRpcs.length}`);
    if (criticalRpcs.length > 0) {
      const rpcTime = criticalRpcs.reduce((sum, r) => sum + r.durationMs, 0);
      print(`  Total RPC time in critical path: ${rpcTime}ms`);
    }
  } else {
    print('  (ACTION_DETERMINED or ETHERS_TX_SENT milestone not found)');
  }

  // RPC summary
  print('\n[RPC Summary]');
  print(`  Total RPC calls: ${rpcs.length}`);
  if (rpcs.length > 0) {
    const totalRpcTime = rpcs.reduce((sum, r) => sum + r.durationMs, 0);
    print(`  Total RPC time: ${totalRpcTime}ms`);

    // Group by method
    const byMethod = {};
    for (const rpc of rpcs) {
      if (!byMethod[rpc.name]) byMethod[rpc.name] = { count: 0, totalMs: 0 };
      byMethod[rpc.name].count++;
      byMethod[rpc.name].totalMs += rpc.durationMs;
    }
    print('  By method:');
    for (const [method, data] of Object.entries(byMethod).sort((a, b) => b[1].count - a[1].count)) {
      print(`    ${method}: ${data.count} calls, ${data.totalMs}ms total`);
    }
  }

  if (durationMs) {
    print(`\n  Total cycle duration: ${durationMs}ms`);
  }

  print('');
}
