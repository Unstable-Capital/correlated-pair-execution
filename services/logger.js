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

function stringify(arg) {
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
  const line = `${ctx?.prefix ? ctx.prefix + ' ' : ''}${args.map(stringify).join(' ')}`;
  if (ctx?.stream && typeof ctx.stream.write === 'function') {
    ctx.stream.write(`[${new Date().toISOString()}] ${line}\n`);
  } else {
    original[level](line);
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

export function runWithLoggerContext({ prefix, stream }, fn) {
  return als.run({ prefix, stream }, fn);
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


