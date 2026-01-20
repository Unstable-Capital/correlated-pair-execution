import { AsyncLocalStorage } from 'async_hooks';
import fs from 'fs';

const als = new AsyncLocalStorage();
let installed = false;
let quietMode = false;

const original = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console)
};

/**
 * Enable quiet mode - suppresses console output (logs still go to files).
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

  // Write to file stream if available in ALS context
  if (ctx?.stream && typeof ctx.stream.write === 'function') {
    const prefix = ctx?.prefix ? `${ctx.prefix} ` : '';
    ctx.stream.write(`[${new Date().toISOString()}] ${prefix}${msg}\n`);
  }

  // Write to console unless quiet mode is enabled
  if (!quietMode) {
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
    recordRpcTiming(method, ms, false);
    const ctx = als.getStore();
    if (ctx?.rpcStream && typeof ctx.rpcStream.write === 'function') {
      const ts = timestamp || Date.now();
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
