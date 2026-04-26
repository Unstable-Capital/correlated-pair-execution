/**
 * Trading Execution Entry Point
 *
 * Initializes configuration, rate limiting, logging, and starts all trading pairs.
 * Provides an interactive REPL terminal for runtime control.
 *
 * See config/configParser.js for CLI/CSV parsing and services/pairInitializer.js for pair setup.
 *
 * Environment Variables:
 *   DRY_RUN=true         - Compute signals but skip execution
 *   DURATION_SECONDS=N   - Auto-stop after N seconds
 *
 * Interactive Commands (via REPL):
 *   pair <N>         - Switch to pair N
 *   pairs            - List all pairs
 *   signal <SIGNAL>  - Force a signal and run cycle
 *   cycle            - Run one pipeline cycle
 *   pause/resume     - Control automatic cycles
 *   status           - Show current state
 *   stop             - Stop gracefully
 *   help             - Show available commands
 */

import "dotenv/config";
import path from "path";
import fs from "fs";
import { execFileSync } from "child_process";
import { parseConfig, configToCsv } from "./config/configParser.js";
import { initializePair, formatStartTimestamp } from "./services/pairInitializer.js";
import { initializeDCPair } from "./services/dataCollection/initializeDCPair.js";
import { installConsoleIntercept, createFileStream, setGlobalStream, setGlobalStructuredLogger } from "./services/logger.js";
import { initRateLimiter } from "./services/rateLimiter.js";
import { ReplTerminal } from "./services/repl.js";
import { initIpPool, setPairBinding } from "./aggregator/ipPool.js";

let repl = null;
let isShuttingDown = false;
let wsBlockSubscriptions = [];
let wsSwapSubscriptions = [];
let shutdownSessionIndex = 0;
let shutdownGlobalLogStream = null;

async function main() {
  const config = parseConfig();

  // Store WebSocket subscriptions for shutdown (call .stop() on each)
  wsBlockSubscriptions = config.wsBlockSubscriptions || [];
  // Deduplicate swap subscriptions (multiple pairs may share the same one)
  wsSwapSubscriptions = [...new Set((config.swapSubscriptions || []).filter(Boolean))];

  // Validate config structure
  if (!config || !Array.isArray(config.chain) || config.chain.length === 0) {
    console.error('[Main] Invalid config: no pairs configured');
    process.exit(1);
  }
  const pairCount = config.chain.length;

  // Validate rate limiter config
  const rlPeriodRaw = config.rollingRateLimitPeriodSec?.[0];
  const rlMaxRaw = config.rollingRateLimitNumRequest?.[0];
  if (rlPeriodRaw === undefined || rlMaxRaw === undefined) {
    console.error('[Main] Invalid config: missing rate limiter configuration');
    process.exit(1);
  }
  const rlPeriodNum = Number(rlPeriodRaw);
  const rlMaxNum = Number(rlMaxRaw);
  if (!Number.isFinite(rlPeriodNum) || !Number.isFinite(rlMaxNum)) {
    console.error('[Main] Invalid config: rate limiter values must be finite numbers');
    process.exit(1);
  }

  // DRY_RUN mode: compute signals but skip execution
  const dryRun = process.env.DRY_RUN === 'true';
  if (dryRun) {
    console.log('[Main] DRY_RUN mode enabled - signals will be computed but actions will NOT be executed');
  }
  config.dryRun = dryRun;

  // SINGLE_CYCLE mode: exit after first complete signal cycle
  const singleCycle = process.env.SINGLE_CYCLE === 'true';
  if (singleCycle) {
    console.log('[Main] SINGLE_CYCLE mode enabled - will exit after first complete cycle');
  }
  config.singleCycle = singleCycle;

  // DURATION_SECONDS: auto-stop after N seconds
  const durationSeconds = process.env.DURATION_SECONDS
    ? parseInt(process.env.DURATION_SECONDS, 10)
    : null;
  if (durationSeconds) {
    console.log(`[Main] Will auto-stop after ${durationSeconds} seconds`);
  }
  config.durationSeconds = durationSeconds;

  // Create or resume run directory
  let runRootDir;
  let isResuming = false;
  let sessionIndex = 0;
  const timestamp = formatStartTimestamp();
  const folderName = `${timestamp}_${config.runType}`;

  if (config.resume) {
    // Attempt to resolve latest_<runType> symlink
    const symlinkPath = path.resolve(process.cwd(), `latest_${config.runType}`);
    let resolvedDir = null;
    try {
      const target = fs.readlinkSync(symlinkPath);
      resolvedDir = path.resolve(process.cwd(), target);
      if (!fs.existsSync(resolvedDir)) {
        console.warn(`[Main] --resume: target directory ${resolvedDir} does not exist, creating new folder`);
        resolvedDir = null;
      }
    } catch {
      console.warn(`[Main] --resume: symlink latest_${config.runType} not found, creating new folder`);
    }

    if (resolvedDir) {
      runRootDir = resolvedDir;
      isResuming = true;
      console.log(`[Main] Resuming into ${runRootDir}`);
    }
  }

  if (!isResuming) {
    runRootDir = path.resolve(process.cwd(), folderName);
    try {
      fs.mkdirSync(runRootDir, { recursive: true });
    } catch {
      console.error(`[Main] Failed to create run directory: ${runRootDir}`);
      process.exit(1);
    }
  }

  // Write run_info.json with git metadata and sessions array (non-fatal)
  try {
    let gitCommit = null;
    let gitDirty = null;
    try {
      gitCommit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
      const diffStat = execFileSync('git', ['diff', '--stat'], { encoding: 'utf8' }).trim();
      gitDirty = diffStat.length > 0;
    } catch { /* not a git repo or git not available */ }

    const sessionRecord = {
      startTime: new Date().toISOString(),
      timestamp,
      gitCommit,
      gitDirty,
      nodeVersion: process.version,
      ...(isResuming ? { resumed: true } : {}),
    };

    const runInfoPath = path.join(runRootDir, 'run_info.json');
    const baseRunInfo = {
      startTime: new Date().toISOString(),
      timestamp,
      runType: config.runType,
      gitCommit,
      gitDirty,
      nodeVersion: process.version,
    };

    let runInfo;
    if (isResuming) {
      // Read existing and append session
      try {
        runInfo = JSON.parse(fs.readFileSync(runInfoPath, 'utf8'));
        // Migrate: if no sessions array, wrap top-level fields as session 0
        if (!Array.isArray(runInfo.sessions)) {
          runInfo.sessions = [{
            startTime: runInfo.startTime,
            timestamp: runInfo.timestamp,
            gitCommit: runInfo.gitCommit,
            gitDirty: runInfo.gitDirty,
            nodeVersion: runInfo.nodeVersion,
          }];
        }
        sessionIndex = runInfo.sessions.length;
      } catch {
        console.warn('[Main] --resume: run_info.json corrupt or unreadable, starting fresh session tracking');
        runInfo = { ...baseRunInfo, sessions: [] };
        sessionIndex = 0;
      }
      runInfo.sessions.push(sessionRecord);
    } else {
      runInfo = { ...baseRunInfo, sessions: [sessionRecord] };
    }

    // Atomic write: .tmp then rename
    const tmpPath = runInfoPath + '.tmp';
    fs.writeFileSync(tmpPath, JSON.stringify(runInfo, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, runInfoPath);
  } catch (e) {
    console.warn('[Main] Failed to write run_info.json:', e.message);
  }

  if (isResuming) {
    console.log(`[Main] Session ${sessionIndex}`);
  }

  // Create latest_<runType> symlink (skip on resume — already points to correct folder)
  if (!isResuming) {
    try {
      const symlinkPath = path.resolve(process.cwd(), `latest_${config.runType}`);
      fs.rmSync(symlinkPath, { force: true });
      fs.symlinkSync(folderName, symlinkPath);
      console.log(`[Main] Created symlink ${symlinkPath} -> ${folderName}`);
    } catch (e) {
      console.warn('[Main] Failed to create symlink:', e.message);
    }
  }

  // Write resolved config CSV for reproducibility
  try {
    const csv = configToCsv(config);
    const csvName = isResuming
      ? `${timestamp}_session${sessionIndex}_config.csv`
      : `${folderName}_config.csv`;
    const outPath = path.join(runRootDir, csvName);
    fs.writeFileSync(outPath, csv, 'utf8');
    console.log(`[Main] Wrote resolved config CSV to ${outPath}`);
  } catch (e) {
    console.error('[Main] Failed to write resolved config CSV:', e);
    process.exit(1);
  }

  // Thread session info to config for downstream use (pairInitializer, shutdown)
  config.sessionIndex = sessionIndex;
  config.isResuming = isResuming;
  shutdownSessionIndex = sessionIndex;

  // Initialize global rolling rate limiter for RPC/WS (validated identical across pairs)
  const rlPeriodMs = Math.max(1, Math.round(rlPeriodNum * 1000));
  const rlMax = Math.max(1, rlMaxNum);
  initRateLimiter({ periodMs: rlPeriodMs, maxInPeriod: rlMax });

  // Initialize IP pool for aggregator quote distribution
  await initIpPool();
  for (let i = 0; i < pairCount; i++) {
    if (config.quoteIpIndices[i]?.length) {
      setPairBinding(i, config.quoteIpIndices[i]);
    }
  }

  // Create global fallback log stream for messages outside ALS context
  // (WebSocket callbacks, event emitters, startup messages)
  const globalLogStream = createFileStream(path.join(runRootDir, 'global.log'));
  shutdownGlobalLogStream = globalLogStream;
  setGlobalStream(globalLogStream);

  // Write session boundary marker to global.log (via stream to avoid sync/async interleaving)
  const globalSessionMarker = `${isResuming ? '\n' : ''}--- SESSION START ${new Date().toISOString()} (session ${sessionIndex}) ---\n`;
  globalLogStream.write(globalSessionMarker);

  // Install pair-aware console logger
  installConsoleIntercept();

  // Create per-chain RateFetchers if any pair requires generic detrending
  const rateFetchersByChain = new Map(); // chain -> RateFetcher
  const chainDetrendSymbols = new Map(); // chain -> Set<symbol>
  for (let i = 0; i < pairCount; i++) {
    if (config.detrend[i]) {
      const chain = config.chain[i];
      if (!chainDetrendSymbols.has(chain)) chainDetrendSymbols.set(chain, new Set());
      config.detrend[i].split(',').map(s => s.trim()).filter(Boolean)
        .forEach(s => chainDetrendSymbols.get(chain).add(s));
    }
  }
  if (chainDetrendSymbols.size > 0) {
    const { RateFetcher } = await import('./services/rateFetcher.js');
    const { getRateTokenConfig } = await import('./config/rateTokens.js');
    // Build cross-chain provider map for tokens with sourceChain overrides
    const providerByChain = new Map();
    for (let i = 0; i < pairCount; i++) {
      const c = config.chain[i];
      if (!providerByChain.has(c)) providerByChain.set(c, config.provider[i]);
    }
    for (const [chain, symbols] of chainDetrendSymbols) {
      const chainSymbols = [...symbols];
      const crossChainProviders = new Map();
      for (const sym of chainSymbols) {
        const tc = getRateTokenConfig(sym, chain);
        if (tc?.sourceChain && tc.sourceChain !== chain && providerByChain.has(tc.sourceChain)) {
          crossChainProviders.set(tc.sourceChain, providerByChain.get(tc.sourceChain));
        }
      }
      const fetcher = new RateFetcher({ tokens: chainSymbols, chain });
      fetcher._pendingCrossChainProviders = crossChainProviders.size > 0 ? crossChainProviders : null;
      rateFetchersByChain.set(chain, fetcher);
      const ccInfo = crossChainProviders.size > 0 ? ` (cross-chain providers: ${[...crossChainProviders.keys()].join(', ')})` : '';
      console.log(`[Main] Created RateFetcher for chain=${chain}, tokens=[${chainSymbols.join(', ')}]${ccInfo}`);
    }
  }

  // Create REPL terminal (pairs will be registered as they initialize)
  repl = new ReplTerminal({
    onStop: shutdown,
  });

  // Start all trading pairs - each pair registers itself with the REPL
  const chainDisplay = pairCount === 1 ? config.chain[0] : `${pairCount} chains`;
  console.log(`[Main] Starting ${pairCount} pair(s) on ${chainDisplay}`);

  // Track which pairs initialized successfully.
  // Collect results in arrays indexed by CSV row so registration order is deterministic
  // (Promise.allSettled resolves concurrently — callback order is non-deterministic).
  const pendingPairs = [];   // { index, mode, promise }
  for (let i = 0; i < pairCount; i++) {
    const mode = config.mode?.[i] ?? 'trade';
    let promise;
    if (mode === 'dataCollection') {
      // registerFn stores result for post-settle registration
      let captured = null;
      const registerDCFn = (obj) => { captured = obj; };
      const chainRateFetcher = rateFetchersByChain.get(config.chain[i]) ?? null;
      promise = initializeDCPair(config, i, runRootDir, registerDCFn, chainRateFetcher)
        .then((v) => ({ mode, captured, value: v }));
    } else {
      let captured = null;
      const registerFn = (obj) => { captured = obj; };
      const chainRateFetcher = rateFetchersByChain.get(config.chain[i]) ?? null;
      promise = initializePair(config, i, runRootDir, registerFn, chainRateFetcher)
        .then((v) => ({ mode, captured, value: v }));
    }
    pendingPairs.push({ index: i, mode, promise });
  }

  const initResults = await Promise.allSettled(pendingPairs.map(p => p.promise));

  // Register in CSV order (deterministic regardless of which RPC resolved first)
  // Build csvToReplIndex map so command files can reference pairs by CSV row index
  const failures = [];
  const csvToReplIndex = new Map(); // CSV row index → REPL pair index
  let replIdx = 0;
  for (let i = 0; i < initResults.length; i++) {
    const result = initResults[i];
    if (result.status === 'rejected') {
      failures.push({ index: i, result });
      continue;
    }
    const { mode, captured } = result.value;
    if (!captured) continue;
    if (mode === 'dataCollection') {
      repl.registerPair({ executor: captured.executor, label: captured.label, mode: 'dataCollection', chain: captured.chain, walletIndex: captured.walletIndex });
    } else {
      repl.registerPair({
        executor: captured.executor,
        logStream: captured.logStream,
        tradeStream: captured.tradeStream,
        label: captured.label,
        structuredLogger: captured.structuredLogger,
        chain: captured.chain,
        walletIndex: captured.walletIndex,
      });
    }
    csvToReplIndex.set(i, replIdx);
    replIdx++;
  }

  // Set global structured logger from first successful pair (fallback for WS callbacks outside ALS)
  for (const result of initResults) {
    if (result.status === 'fulfilled' && result.value?.captured?.structuredLogger) {
      setGlobalStructuredLogger(result.value.captured.structuredLogger);
      break;
    }
  }

  if (failures.length > 0) {
    for (const { result, index } of failures) {
      console.error(`[Main] Pair ${index} failed to initialize:`, result.reason);
    }
    if (config.runType === 'live') {
      console.error(`[Main] Live run: ${failures.length}/${pairCount} pair(s) failed to initialize, exiting`);
      process.exit(1);
    }
    if (failures.length === pairCount) {
      console.warn(`[Main] All ${pairCount} pairs failed to initialize, continuing with 0 active pairs`);
    } else {
      console.warn(`[Main] ${failures.length}/${pairCount} pairs failed, continuing with successful pairs`);
    }
  }

  // Periodic memory logging (every 5 minutes)
  setInterval(() => {
    const mem = process.memoryUsage();
    console.warn(`[Memory] rss=${(mem.rss / 1e6).toFixed(0)}MB heap=${(mem.heapUsed / 1e6).toFixed(0)}/${(mem.heapTotal / 1e6).toFixed(0)}MB external=${(mem.external / 1e6).toFixed(0)}MB arrayBuffers=${(mem.arrayBuffers / 1e6).toFixed(0)}MB`);
  }, 300_000).unref();

  // Set up duration timer if configured
  if (durationSeconds) {
    setTimeout(() => {
      console.log(`[Main] Duration limit reached (${durationSeconds}s), shutting down...`);
      shutdown();
    }, durationSeconds * 1000);
  }

  // Start interactive REPL terminal (if there are any pairs registered)
  if (repl.pairs.length > 0) {
    repl.start();
    // If command file specified, execute it instead of interactive REPL
    if (config.commandFile) {
      const cmdFilters = {};
      if (config.testChain) cmdFilters.chain = config.testChain;
      if (config.testWalletIndex != null) cmdFilters.walletIndex = config.testWalletIndex;
      if (config.testPairIndices) cmdFilters.pairIndices = config.testPairIndices;
      repl.executeCommandFile(config.commandFile, runRootDir, cmdFilters, csvToReplIndex);
    }
  } else {
    console.log('[Main] No pairs registered, REPL disabled.');
  }
}

// Graceful shutdown handler
async function shutdown(exitCode = 0) {
  // Prevent multiple shutdown calls
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  console.log('[Main] Shutting down gracefully...');

  // Set up force exit timeout (5 seconds)
  const forceExitTimeout = setTimeout(() => {
    console.error('[Main] Shutdown timeout, forcing exit');
    process.exit(1);
  }, 5000);

  try {
    // Stop all executors and flush DC state (writes session_stop to NDJSON)
    if (repl) {
      for (const pair of repl.pairs) {
        if (pair.executor?.stop) {
          try {
            const stopResult = pair.executor.stop();
            if (stopResult instanceof Promise) await stopResult;
          } catch (err) {
            console.error('[Main] Error stopping executor:', err);
          }
        }
        // Flush DC executors to write session_stop record to dc_output NDJSON
        if (pair.executor?.flush) {
          try {
            await pair.executor.flush();
          } catch (err) {
            console.error('[Main] Error flushing DC executor:', err);
          }
        }
      }

      // Write SESSION_STOP to all loggers before flushing
      const stopMarker = `--- SESSION STOP ${new Date().toISOString()} (session ${shutdownSessionIndex}) ---\n`;
      for (const pair of repl.pairs) {
        // Structured NDJSON
        if (pair.structuredLogger) {
          try {
            pair.structuredLogger.log({
              t: Date.now(),
              event: 'SESSION_STOP',
              sessionIndex: shutdownSessionIndex,
              reason: 'shutdown',
            });
          } catch (err) {
            console.error('[Main] Error writing SESSION_STOP to structured log:', err);
          }
        }
        // Text log streams
        try {
          if (pair.logStream) pair.logStream.write(stopMarker);
          if (pair.tradeStream) pair.tradeStream.write(stopMarker);
        } catch (err) {
          console.error('[Main] Error writing SESSION_STOP to text log:', err);
        }
      }

      // Write SESSION_STOP to global.log
      try {
        if (shutdownGlobalLogStream) {
          shutdownGlobalLogStream.write(stopMarker);
        }
      } catch (err) {
        console.error('[Main] Error writing SESSION_STOP to global.log:', err);
      }

      // Flush structured loggers and DC executor buffers
      for (const pair of repl.pairs) {
        try {
          if (pair.structuredLogger?.flush) await pair.structuredLogger.flush();
        } catch (err) {
          console.error('[Main] Error flushing structured logger:', err);
        }
        if (pair.mode === 'dataCollection') {
          try {
            if (pair.executor?.flush) await pair.executor.flush();
          } catch (err) {
            console.error('[Main] Error flushing DC executor:', err);
          }
        }
      }

      repl.stop();
    }

    // Stop WebSocket swap subscriptions
    for (const subscription of wsSwapSubscriptions) {
      if (subscription?.stop) {
        try {
          subscription.stop();
        } catch (err) {
          console.error('[Main] Error stopping swap WebSocket subscription:', err);
        }
      }
    }

    // Stop WebSocket block subscriptions
    for (const subscription of wsBlockSubscriptions) {
      if (subscription?.stop) {
        try {
          subscription.stop();
        } catch (err) {
          console.error('[Main] Error stopping block WebSocket subscription:', err);
        }
      }
    }
  } finally {
    clearTimeout(forceExitTimeout);
    process.exit(exitCode);
  }
}

// Handle SIGINT (Ctrl+C)
process.on('SIGINT', () => {
  console.log('\n[Main] Received SIGINT');
  shutdown();
});

// Handle SIGTERM
process.on('SIGTERM', () => {
  console.log('\n[Main] Received SIGTERM');
  shutdown();
});

// Crash-safe shutdown: catch unhandled errors so DC state (session_stop) is persisted
process.on('uncaughtException', (err) => {
  console.error('[Main] Uncaught exception:', err);
  shutdown(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Main] Unhandled rejection:', reason);
  shutdown(1);
});

main().catch(err => {
  console.error('[Main] Fatal error:', err);
  shutdown(1);
});
