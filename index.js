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
import { parseConfig, configToCsv } from "./config/configParser.js";
import { initializePair, formatStartTimestamp } from "./services/pairInitializer.js";
import { initializeDCPair } from "./services/dataCollection/initializeDCPair.js";
import { installConsoleIntercept } from "./services/logger.js";
import { initRateLimiter } from "./services/rateLimiter.js";
import { LidoFetcher } from "./services/lidoFetcher.js";
import { ReplTerminal } from "./services/repl.js";

let repl = null;
let isShuttingDown = false;
let wsBlockSubscriptions = [];

async function main() {
  const config = parseConfig();

  // Store WebSocket subscriptions for shutdown (call .stop() on each)
  wsBlockSubscriptions = config.wsBlockSubscriptions || [];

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

  // DURATION_SECONDS: auto-stop after N seconds
  const durationSeconds = process.env.DURATION_SECONDS
    ? parseInt(process.env.DURATION_SECONDS, 10)
    : null;
  if (durationSeconds) {
    console.log(`[Main] Will auto-stop after ${durationSeconds} seconds`);
  }
  config.durationSeconds = durationSeconds;

  // Create run directory using program start timestamp
  const runRootDir = path.resolve(process.cwd(), formatStartTimestamp());
  try {
    fs.mkdirSync(runRootDir, { recursive: true });
  } catch {
    console.error(`[Main] Failed to create run directory: ${runRootDir}`);
    process.exit(1);
  }

  // Write resolved config CSV for reproducibility
  try {
    const csv = configToCsv(config);
    const outPath = path.join(runRootDir, `${formatStartTimestamp()}_config.csv`);
    fs.writeFileSync(outPath, csv, 'utf8');
    console.log(`[Main] Wrote resolved config CSV to ${outPath}`);
  } catch (e) {
    console.error('[Main] Failed to write resolved config CSV:', e);
    process.exit(1);
  }

  // Initialize global rolling rate limiter for RPC/WS (validated identical across pairs)
  const rlPeriodMs = Math.max(1, Math.round(rlPeriodNum * 1000));
  const rlMax = Math.max(1, rlMaxNum);
  initRateLimiter({ periodMs: rlPeriodMs, maxInPeriod: rlMax });

  // Install pair-aware console logger
  installConsoleIntercept();

  // Create shared LidoFetcher if any pair requires Lido
  let sharedLidoFetcher = null;
  const anyRequiresLido = config.requireLido.some(v => v === true);
  if (anyRequiresLido) {
    sharedLidoFetcher = new LidoFetcher({
      rpcQueueName: 'default',
      pollIntervalMs: 10 * 60 * 1000, // 10 minutes
    });
    try {
      await sharedLidoFetcher.initialize();
      console.log('[Main] Created shared LidoFetcher for all pairs');
    } catch (err) {
      console.error('[Main] Failed to initialize LidoFetcher:', err);
      process.exit(1);
    }
  }

  // Create REPL terminal (pairs will be registered as they initialize)
  repl = new ReplTerminal({
    onStop: shutdown,
  });

  // Start all trading pairs - each pair registers itself with the REPL
  const chainDisplay = pairCount === 1 ? config.chain[0] : `${pairCount} chains`;
  console.log(`[Main] Starting ${pairCount} pair(s) on ${chainDisplay}`);

  // Track which pairs initialized successfully
  const initResults = await Promise.allSettled(
    Array.from({ length: pairCount }, (_, i) => {
      const mode = config.mode?.[i] ?? 'trade';
      const registerFn = ({ executor, logStream, label }) => {
        repl.registerPair(executor, logStream, label);
      };

      if (mode === 'dataCollection') {
        const registerDCFn = ({ executor, label }) => {
          repl.registerDCExecutor(executor, label);
        };
        return initializeDCPair(config, i, runRootDir, sharedLidoFetcher, registerDCFn);
      }
      return initializePair(config, i, runRootDir, sharedLidoFetcher, registerFn);
    })
  );

  // Check for initialization failures
  const failures = initResults
    .map((result, i) => ({ result, index: i }))
    .filter(({ result }) => result.status === 'rejected');

  if (failures.length > 0) {
    for (const { result, index } of failures) {
      console.error(`[Main] Pair ${index} failed to initialize:`, result.reason);
    }
    if (failures.length === pairCount) {
      console.error('[Main] All pairs failed to initialize, exiting');
      process.exit(1);
    }
    console.warn(`[Main] ${failures.length}/${pairCount} pairs failed, continuing with successful pairs`);
  }

  // Set up duration timer if configured
  if (durationSeconds) {
    setTimeout(() => {
      console.log(`[Main] Duration limit reached (${durationSeconds}s), shutting down...`);
      shutdown();
    }, durationSeconds * 1000);
  }

  // Start interactive REPL terminal (if there are trade pairs or DC executors registered)
  if (repl.pairs.length > 0 || repl.dcExecutors.length > 0) {
    repl.start();
  } else {
    console.log('[Main] No pairs registered, REPL disabled.');
  }
}

// Graceful shutdown handler
async function shutdown() {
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
    // Stop all executors registered with REPL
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
      }

      // Stop DC executors
      for (const dc of repl.dcExecutors) {
        try {
          if (dc.executor?.stop) {
            const stopResult = dc.executor.stop();
            if (stopResult instanceof Promise) await stopResult;
          }
          if (dc.executor?.flush) await dc.executor.flush();
        } catch (err) {
          console.error('[Main] Error stopping DC executor:', err);
        }
      }

      repl.stop();
    }

    // Stop WebSocket block subscriptions
    for (const subscription of wsBlockSubscriptions) {
      if (subscription?.stop) {
        try {
          subscription.stop();
        } catch (err) {
          console.error('[Main] Error stopping WebSocket subscription:', err);
        }
      }
    }
  } finally {
    clearTimeout(forceExitTimeout);
    process.exit(0);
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

main().catch(err => {
  console.error('[Main] Fatal error:', err);
  process.exit(1);
});
