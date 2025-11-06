import { AsyncLocalStorage } from 'async_hooks';
import fs from 'fs';

const als = new AsyncLocalStorage();
let installed = false;
const original = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console)
};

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
  if (ctx?.stream && typeof ctx.stream.write === 'function') {
    ctx.stream.write(`[${new Date().toISOString()}] ${msg}\n`); // omit ctx.prefix for files
  } else {
    const consoleLine = `${ctx?.prefix ? ctx.prefix + ' ' : ''}${msg}`; // include ctx.prefix for console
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

export function logRpc(method, ms) {
  try {
    const ctx = als.getStore();
    if (ctx?.rpcStream && typeof ctx.rpcStream.write === 'function') {
      ctx.rpcStream.write(`${method},${ms}\n`);
    }
  } catch (_) {
    // best-effort, never throw
  }
}

export function logRpcErr(method, ms, err) {
  try {
    const ctx = als.getStore();
    if (ctx?.rpcErrStream && typeof ctx.rpcErrStream.write === 'function') {
      const full = stringify(err);
      const escaped = `"${String(full).replace(/"/g, '""')}"`; // CSV-escape quotes
      ctx.rpcErrStream.write(`${method},${ms},${escaped}\n`);
    }
  } catch (_) {
    // best-effort, never throw
  }
}
