/**
 * Interactive REPL Terminal
 *
 * Provides an interactive command-line interface for managing the trading system.
 * Commands apply to the currently selected pair (use `pair <N>` to switch).
 *
 * Commands:
 *   pair <N>         - Switch to pair N (0-indexed)
 *   pairs            - List all pairs
 *   signal           - Display current threshold info and computed signal
 *   signal run       - Run cycle with computed signal
 *   signal run <SIG> - Run cycle with forced signal
 *   signal arm <SIG> - Arm signal to trigger on next block (manual mode)
 *   signal inject <BPS> - Inject synthetic swap at BPS offset from mean (manual mode)
 *   position         - Show position from cached provider state (no RPC calls)
  position refresh - Fetch fresh position from chain
 *   markets          - Show all available markets by category
 *   unwind [id|idx]  - Close positions in a market
 *   setmarket <role> <id> - Manually set best market for a role
 *   recompute        - Recompute best markets from current position
 *   pause            - Pause automatic event-driven cycles
 *   resume           - Resume automatic event-driven cycles
 *   quiet            - Suppress system logs (default)
 *   verbose          - Show system logs on console
 *   status           - Show current position and state
 *   config [display]              - Show current configuration
 *   config update <key> <value>   - Update a config value at runtime
 *   config restore <key|all>      - Restore config to startup value
 *   stop / exit      - Stop the system gracefully
 *   help             - Show available commands
 */

import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { ethers } from 'ethers';
import { Signal, isMeanRevertSignal } from './constants.js';
import { enableQuietMode, disableQuietMode, isQuietMode, consoleWrite, writeToStream, printRpcStats, resetRpcStats, startCycle, endCycle, printCycleAnalysis } from './logger.js';
import { CONFIG_FIELDS, getModifiableConfigs, validateConfigUpdate } from '../config/configValidation.js';
import { ActionContext } from './actions/ActionContext.js';
import { fetchPosition, fetchChainlinkEthUsd } from './utils.js';
import { getComparedQuotes } from '../aggregator/swapUtils.js';
import { getPoolStatus, getIpStats, addIp, removeIp, swapIp, setPairBinding } from '../aggregator/ipPool.js';
import { getQuote as getUniswapDirectQuote } from '../aggregator/adapters/uniswapDirect.js';
import { adapters } from '../aggregator/list.js';
import { actionToSwapDirection, TradeDirection, calculateTargetPrice } from './swap/swapConstants.js';
import { uniswapPoolAbi } from '../config/abis/index.js';
import { applyPriorityFeeFloor } from '../config/gas.js';

const VALID_SIGNALS = Object.values(Signal);

/**
 * Print to console, bypassing quiet mode.
 */
function print(...args) {
  consoleWrite('log', ...args);
}

// Command-file timeout constants (used by executeCommandFile and _executeOneCommand)
const CMD_TIMEOUT_BASE_MS = 20_000;
const CMD_TIMEOUT_MAINNET_MS = 120_000;
const CMD_TIMEOUT_DC_MS = 20_000;
const TRADE_CMD_MAX_RETRIES = 2;

// Commands safe for concurrent execution — don't read this.activePairIndex
const SAFE_COMMANDS = new Set(['help', 'h', '?', 'quiet', 'verbose', 'v', 'rpc']);

// Timestamp helper for interleaved command-file logging
const cmdTs = () => new Date().toISOString().slice(11, 23); // "HH:MM:SS.mmm"

// Wait for N real block events on an executor (for DC inject spacing).
// Promoted to module level — no `this` dependency.
function _waitForBlocks(executor, n, timeoutMs) {
  if (n <= 0) return Promise.resolve();
  return new Promise(resolve => {
    let count = 0;
    const timer = setTimeout(() => {
      executor.removeListener('newBlock', onBlock);
      resolve(); // graceful timeout — don't reject
    }, timeoutMs);
    const onBlock = () => {
      if (++count >= n) {
        clearTimeout(timer);
        executor.removeListener('newBlock', onBlock);
        resolve();
      }
    };
    executor.on('newBlock', onBlock);
  });
}

export class ReplTerminal {
  /**
   * @param {Object} options
   * @param {Function} options.onStop - Callback for graceful shutdown
   */
  constructor(options) {
    this.pairs = [];  // Array of { executor, logStream, tradeStream, label, startupConfig, structuredLogger, mode }
    this.activePairIndex = 0;
    this.onStop = options.onStop || (() => process.exit(0));
    this.rl = null;
    this.started = false;
    this.commandFileMode = false;
  }

  /**
   * Register a pair with the REPL.
   * @param {Object} options
   * @param {Object} options.executor - Executor instance
   * @param {WriteStream} [options.logStream] - Log file stream for this pair (null for DC)
   * @param {WriteStream} [options.tradeStream] - Trade log file stream (null for DC)
   * @param {string} options.label - Display label (e.g., "WETH/wstETH")
   * @param {import('./NdjsonLogger.js').NdjsonLogger} [options.structuredLogger] - Structured NDJSON logger (null for DC)
   * @param {string} [options.mode='trade'] - Pair mode: 'trade' or 'dataCollection'
   */
  registerPair({ executor, logStream = null, tradeStream = null, label, structuredLogger = null, mode = 'trade', chain = null, walletIndex = null }) {
    // Store a snapshot of startup config for restore functionality
    const startupConfig = executor?.config ? { ...executor.config } : {};
    // chain/walletIndex stored explicitly for command file filtering
    const pairChain = chain ?? executor?.config?.chain ?? executor?.chain ?? null;
    const pairWalletIndex = walletIndex ?? executor?.config?.walletIndex ?? null;
    this.pairs.push({ executor, logStream, tradeStream, label, startupConfig, structuredLogger, mode, chain: pairChain, walletIndex: pairWalletIndex });
  }

  /**
   * Get the currently active pair.
   * @returns {Object|null} { executor, logStream, label } or null
   */
  getActivePair() {
    return this.pairs[this.activePairIndex] || null;
  }

  /**
   * Log to the active pair's log file.
   */
  logToActivePair(...args) {
    const pair = this.getActivePair();
    if (pair?.logStream) {
      writeToStream(pair.logStream, `[Pair ${this.activePairIndex}]`, ...args);
    }
  }

  /**
   * Start the REPL terminal.
   */
  start() {
    if (this.started) return;
    this.started = true;

    // Enable quiet mode by default - suppresses system logs, keeps REPL interactive
    enableQuietMode();

    this.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: this.getPrompt(),
    });

    const tradeCount = this.pairs.filter(p => p.mode === 'trade').length;
    const dcCount = this.pairs.filter(p => p.mode === 'dataCollection').length;
    const pairLabel = this.getActivePair()?.label || 'no pairs';
    print(`\n[REPL] Interactive terminal ready (quiet mode). ${tradeCount} trade pair(s), ${dcCount} DC pair(s) loaded.`);
    if (this.pairs.length > 0) {
      print(`[REPL] Active pair: ${this.activePairIndex} (${pairLabel})`);
    }
    print('[REPL] Type "help" for commands.');
    this.rl.prompt();

    this.rl.on('line', async (line) => {
      await this.handleCommand(line.trim());
      if (!this.commandFileMode) {
        this.rl.setPrompt(this.getPrompt());
        this.rl.prompt();
      }
    });

    this.rl.on('close', () => {
      // In command-file mode, stdin EOF is expected (non-interactive) — don't shut down
      if (this.commandFileMode) return;
      print('\n[REPL] Terminal closed');
      this.onStop();
    });
  }

  /**
   * Get the prompt string showing active pair.
   */
  getPrompt() {
    const pair = this.getActivePair();
    if (pair) {
      if (pair.mode === 'dataCollection') {
        return `\n[${this.activePairIndex}:DC ${pair.label}]> `;
      }
      return `\n[${this.activePairIndex}:${pair.label}]> `;
    }
    return `\n[?]> `;
  }

  /**
   * Handle a command.
   * @param {string} input - Raw command input
   */
  async handleCommand(input) {
    if (!input) return;

    const parts = input.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const args = parts.slice(1);

    try {
      switch (cmd) {
        case 'help':
        case 'h':
        case '?':
          this.showHelp();
          break;

        case 'pair':
          this.handlePairSwitch(args);
          break;

        case 'pairs':
        case 'list':
          this.handleListPairs();
          break;

        case 'signal':
        case 's':
          await this.handleSignal(args);
          break;

        case 'position':
        case 'pos':
          await this.handlePosition(args);
          break;

        case 'status':
        case 'st':
          await this.handleStatus();
          break;

        case 'markets':
        case 'm':
          await this.handleMarkets();
          break;

        case 'unwind':
        case 'u':
          await this.handleUnwind(args);
          break;

        case 'setmarket':
        case 'sm':
          await this.handleSetMarket(args);
          break;

        case 'recompute':
        case 'rc':
          await this.handleRecompute();
          break;

        case 'config':
        case 'cfg':
          await this.handleConfig(args);
          break;

        case 'pause':
        case 'p':
          this.handlePause();
          break;

        case 'resume':
        case 'r':
          this.handleResume();
          break;

        case 'quiet':
          this.handleQuiet();
          break;

        case 'verbose':
        case 'v':
          this.handleVerbose();
          break;

        case 'rpc':
          if (args[0] === 'reset') {
            resetRpcStats();
            print('[REPL] RPC stats reset');
          } else {
            printRpcStats();
          }
          break;

        case 'quote':
        case 'qt':
          await this.handleQuote(args);
          break;

        case 'ip':
          this.handleIp(args);
          break;

        case 'stop':
        case 'exit':
        case 'quit':
        case 'q':
          print('[REPL] Stopping...');
          this.onStop();
          break;

        default:
          print(`[REPL] Unknown command: ${cmd}. Type "help" for commands.`);
      }
    } catch (error) {
      print(`[REPL] Error: ${error.message}`);
    }
  }

  /**
   * Show help message.
   */
  showHelp() {
    print(`
Available commands:
  pair <N>         - Switch to pair N (0-indexed)
  pairs            - List all available pairs
                     Aliases: list
  signal           - Display current threshold info and computed signal
  signal run       - Run cycle with computed signal
  signal run <SIG> - Run cycle with forced signal
  signal arm <SIG> - Arm signal to trigger on next block (manual mode)
  signal inject <BPS> - Inject synthetic swap at BPS offset from mean (manual mode)
                     Computes target price from mean, injects on next block
                     Pipeline computes the signal naturally (not forced)
                     Example: signal inject 5 (+5 BPS), signal inject -5 (-5 BPS)
                     Signals: ${VALID_SIGNALS.join(', ')}
                     Aliases: s
  position         - Show position from cached provider state (no RPC calls)
  position refresh - Fetch fresh position from chain
                     Aliases: pos
  markets          - Show all available markets by category
                     Displays Aave, Morpho lending, and Morpho vaults
                     with stats and marks selected best markets
                     Aliases: m
  unwind [id|idx]  - Close positions in a market
                     Without args: list positions to unwind
                     With arg: unwind by market ID or index
                     Aliases: u
  setmarket <role> <id> - Manually set best market for a role
                     Roles: token0_borrow, token1_borrow, token0_earn, token1_earn
                     Aliases: sm
  recompute        - Recompute best markets from current position
                     Use after unwinding orphan positions to restore optimal selection
                     Aliases: rc
  pause            - Pause active pair only
                     Aliases: p
  resume           - Resume active pair only
                     Aliases: r
  quiet            - Enable quiet mode (suppress system logs, default)
  verbose          - Disable quiet mode (show all system logs)
                     Aliases: v
  status           - Show status of active pair
                     Aliases: st
  config [display] - Show configuration of active pair
  config update <key> <value> - Update a config value
  config restore <key|all>    - Restore config to startup value
                     Aliases: cfg
                     Modifiable: highPercentile, lowPercentile, signalBps,
                       executionSignalBpsDiff, thresholdMethod, slippageMethod,
                       dryRun, flashLoan, approveToken
  rpc              - Show RPC call timing stats (aggregated)
  rpc reset        - Reset RPC timing stats
  (Cycle timing analysis is printed automatically after 'signal run')
  quote <SIGNAL> [adapter] [amount] - Test aggregator quote fetching
                     Fetches quotes from aggregators using production settings
                     Displays timing and slippage for each API call phase
                     Aliases: qt
  ip               - Show pool IPs and per-pair assignments
  ip add <ip>      - Add IP to pool (new index)
  ip remove <ip>   - Remove IP from pool
  ip swap <idx> <ip> - Replace IP at index (pairs auto-update)
  ip assign <pair> <indices> - Set pair's IP index rotation
  ip unassign <pair> - Return pair to full-pool round-robin
  ip stats         - Show success/failure rates by IP and adapter
  stop             - Stop the system gracefully
                     Aliases: exit, quit, q
  help             - Show this help message
                     Aliases: h, ?

Note: DC pairs are part of the regular pair index. Use 'pair <N>' to switch.
  DC pairs support: signal, signal inject, position, status, pause, resume
  DC pairs do NOT support: signal arm, signal run, markets, unwind, setmarket, recompute, config, quote

Examples:
  > pairs                 # List all pairs (trade + DC)
  > pair 1                # Switch to pair 1
  > signal                # Show current threshold info
  > signal run            # Run cycle with computed signal (trade only)
  > signal run TOKEN1_BUY # Run cycle with forced signal (trade only)
  > signal arm TOKEN0_BUY # Arm signal, triggers on next block (trade only)
  > signal inject 5       # Inject +5 BPS from mean (active pair only)
  > signal inject -5      # Inject -5 BPS from mean
  > position              # Show position (active pair only)
  > position refresh      # Fetch fresh from chain (trade only)
  > markets               # Show all available markets (trade only)
  > unwind                # List positions to unwind (trade only)
  > unwind 0              # Unwind first position
  > setmarket             # Show current market selections
  > setmarket token0_borrow morpho:base:0x...  # Change borrow market for token0
  > recompute             # Recompute best markets after unwinding positions
  > pause                 # Pause active pair only
  > quote TOKEN0_BUY      # Test quotes for TOKEN0_BUY signal (all + UniswapDirect)
  > quote TOKEN0_BUY uniswap 0.5   # UniswapDirect only, 0.5 from-token
  > quote TOKEN0_BUY paraswap 0.5  # ParaSwap only, 0.5 from-token
  > ip                    # Show pool IPs and pair assignments
  > ip stats              # Show success/failure rates by IP and adapter
  > ip swap 2 192.0.2.10    # Replace IP at index 2
  > ip assign 2 1,2,3     # Set pair 2 to rotate indices 1,2,3
`);
  }

  /**
   * Handle pair switch command.
   * @param {string[]} args - Command arguments
   */
  handlePairSwitch(args) {
    if (args.length === 0) {
      print(`[REPL] Usage: pair <N>`);
      print(`       Current: ${this.activePairIndex}`);
      return;
    }

    const index = parseInt(args[0], 10);
    if (isNaN(index) || index < 0 || index >= this.pairs.length) {
      print(`[REPL] Invalid pair index: ${args[0]}`);
      print(`       Valid range: 0-${this.pairs.length - 1}`);
      return;
    }

    this.activePairIndex = index;
    const pair = this.getActivePair();
    print(`[REPL] Switched to pair ${index} (${pair?.label || 'unknown'}) [${pair?.mode}]`);
  }

  /**
   * Handle list pairs command.
   */
  handleListPairs() {
    if (this.pairs.length === 0) {
      print('[REPL] No pairs registered');
      return;
    }
    print('[REPL] Pairs:');
    for (let i = 0; i < this.pairs.length; i++) {
      const pair = this.pairs[i];
      const active = i === this.activePairIndex ? ' (active)' : '';
      const paused = pair.executor?.isPaused?.() ? ' [PAUSED]' : '';
      if (pair.mode === 'dataCollection') {
        const e = pair.executor;
        const combos = e.dcWindowBlocks.length * e.dcBpsValues.length;
        print(`  ${i}: [DC] ${pair.label} (${e.dcWindowBlocks.length} windows x ${e.dcBpsValues.length} BPS = ${combos} combos)${active}${paused}`);
      } else {
        print(`  ${i}: ${pair.label}${active}${paused}`);
      }
    }
  }

  /**
   * Handle signal command - display threshold info and optionally run cycle.
   *
   * Usage:
   *   signal              - Display current threshold info only
   *   signal run          - Run cycle with computed signal
   *   signal run <SIGNAL> - Run cycle with forced signal
   *   signal arm <SIGNAL> - Arm signal to trigger on next block (manual mode)
   *
   * @param {string[]} args - Command arguments
   */
  async handleSignal(args) {
    const pair = this.getActivePair();
    if (!pair) {
      print('[REPL] No active pair');
      return;
    }

    // Check subcommand
    const subcommand = args[0]?.toLowerCase();

    // Display threshold info — skip for inject (shown post-inject)
    if (!subcommand || subcommand === 'run' || subcommand === 'arm') {
      if (pair.mode === 'dataCollection') {
        this.displayDCThresholds();
      } else {
        const thresholdInfo = pair.executor?.getThresholdInfo?.();
        this.displayThresholdInfo(thresholdInfo, pair);
      }
    }

    // Handle 'arm' subcommand (for manual signal mode)
    if (subcommand === 'arm') {
      if (pair.mode === 'dataCollection') {
        print('\n[REPL] signal arm is not supported for DC pairs - use signal inject <BPS>');
        return;
      }

      const signalArg = args[1]?.toUpperCase();
      // Allow arm without signal (uses computed signal)
      const signalToArm = signalArg && VALID_SIGNALS.includes(signalArg) ? signalArg : null;

      if (signalArg && !signalToArm) {
        print(`\n[REPL] Invalid signal: ${signalArg}`);
        print(`       Valid signals: ${VALID_SIGNALS.join(', ')}`);
        print(`       Or omit signal to use computed signal`);
        return;
      }
      if (!pair.executor?.armSignal) {
        print(`\n[REPL] Error: executor does not support armSignal`);
        return;
      }
      if (!pair.executor.isPaused()) {
        print(`\n[REPL] Error: armSignal only works in manual signal mode`);
        return;
      }
      // Listen for pipeline completion to display position (one-shot)
      pair.executor.once('armedSignalComplete', (result) => {
        if (result?.positionData) {
          this.displayPositionData(pair, result.positionData, result.position);
        } else if (result?.position) {
          print(`\n[REPL] Position after armed signal: ${result.position}`);
        }
      });
      pair.executor.armSignal(signalToArm);
      if (signalToArm) {
        print(`\n[REPL] Armed signal: ${signalToArm} - will trigger on next block`);
      } else {
        print(`\n[REPL] Armed for computed signal - will trigger on next block`);
      }
      return;
    }

    // Handle 'inject' subcommand
    if (subcommand === 'inject') {
      const bpsArg = args[1];
      if (bpsArg === undefined) {
        print('\n[REPL] Usage: signal inject <BPS>');
        print('       Injects a synthetic swap at <BPS> offset from mean');
        print('       Example: signal inject 5   (+5 BPS above mean)');
        print('       Example: signal inject -5  (-5 BPS below mean)');
        return;
      }

      const bpsDiff = Number(bpsArg);
      if (!Number.isFinite(bpsDiff)) {
        print(`\n[REPL] Invalid BPS value: ${bpsArg}`);
        return;
      }

      if (pair.mode === 'dataCollection') {
        // DC inject
        const result = await pair.executor.injectSignal(bpsDiff);
        if (result) {
          this.displayDCInjectResults(pair.label, result, bpsDiff, pair.executor.injectLogger.outputPath);
          if (result.cycleResult) {
            printCycleAnalysis(result.cycleResult);
          }
        } else {
          print(`\n[DC: ${pair.label}] Inject failed (insufficient data)`);
        }
      } else {
        // Trade pair inject
        if (!pair.executor?.injectSignal) {
          print('\n[REPL] Error: executor does not support injectSignal');
        } else if (!pair.executor.isPaused()) {
          print('\n[REPL] Error: injectSignal only works in manual signal mode');
          print('       Use "pause" first, then "signal inject <BPS>"');
        } else {
          const onComplete = (result) => {
            if (result?.positionData) {
              this.displayPositionData(pair, result.positionData, result.position);
            } else if (result?.position) {
              print(`\n[REPL] Position after injected signal: ${result.position}`);
            }
          };
          pair.executor.once('injectedSignalComplete', onComplete);
          const info = pair.executor.injectSignal(bpsDiff);
          if (!info) {
            pair.executor.removeListener('injectedSignalComplete', onComplete);
          } else {
            const sign = bpsDiff >= 0 ? '+' : '';
            print(`\n[REPL] Signal inject armed: ${sign}${bpsDiff} BPS from mean`);
            print(`       Target midPrice: ${info.targetMidPrice.toFixed(8)}`);
            print(`       Mean midPrice:  ${info.meanMidPrice.toFixed(8)}`);
            print(`       Expected signal: ${info.expectedSignal}`);
            print(`       Waiting for next block to inject...`);
          }
        }
      }
      return;
    }

    if (subcommand === 'run') {
      if (pair.mode === 'dataCollection') {
        print('\n[REPL] signal run is not supported for DC pairs - use signal inject <BPS>');
        return;
      }

      // Parse optional forced signal
      const forcedSignal = args[1]?.toUpperCase() || null;
      if (forcedSignal && !VALID_SIGNALS.includes(forcedSignal)) {
        print(`\n[REPL] Invalid signal: ${forcedSignal}`);
        print(`       Valid signals: ${VALID_SIGNALS.join(', ')}`);
        return;
      }

      const thresholdInfo = pair.executor?.getThresholdInfo?.();
      let result = null;
      startCycle('SIGNAL_RUN');

      try {
        if (forcedSignal) {
          print(`\n[REPL] Running cycle with FORCED signal: ${forcedSignal}`);
          this.logToActivePair(`[REPL] Running cycle with forced signal: ${forcedSignal}`);
          if (pair.executor?.runPipelineWithSignal) {
            result = await pair.executor.runPipelineWithSignal(forcedSignal);
          }
        } else {
          const computedSignal = thresholdInfo?.computedSignal || 'UNKNOWN';
          print(`\n[REPL] Running cycle with COMPUTED signal: ${computedSignal}`);
          this.logToActivePair(`[REPL] Running cycle with computed signal: ${computedSignal}`);
          if (pair.executor?.runPipeline) {
            result = await pair.executor.runPipeline();
          }
        }
      } finally {
        const cycleResult = endCycle();
        print('[REPL] Cycle complete');
        this.logToActivePair('[REPL] Cycle complete');
        if (cycleResult) {
          printCycleAnalysis(cycleResult);
        }
      }

      if (result?.positionData) {
        this.displayPositionData(pair, result.positionData, result.position);
      } else if (result?.action === 'NO_ACTION') {
        print(`\n[REPL] Position: ${result.position} (unchanged, used cached data)`);
      } else {
        print('\n[REPL] No position data returned from pipeline');
      }
      return;
    }

    if (subcommand && subcommand !== 'run') {
      print(`\n[REPL] Unknown subcommand: ${args[0]}`);
      print('       Usage: signal | signal run [SIGNAL] | signal arm [SIGNAL] | signal inject <BPS>');
    }
  }

  /**
   * Display threshold info in a readable format.
   * Mode-specific display: BPS mode shows bps diff, Percentile mode shows percentile.
   * @param {Object|null} info - Threshold info from executor
   * @param {Object} pair - Active pair
   */
  displayThresholdInfo(info, pair) {
    const cfg = pair.executor?.config || {};
    const isDetrended = !!(cfg.detrendSymbols?.token0 || cfg.detrendSymbols?.token1);
    const valueLabel = isDetrended ? 'Detrended Ratio' : 'Mid Price';
    const method = cfg.thresholdMethod || 'percentile';

    print(`\n[REPL] Signal Analysis for ${pair.label}:`);
    print('─'.repeat(60));

    // Show threshold method and config at top
    if (method === 'bps') {
      print(`  Threshold Method: BPS (signalBps=${cfg.signalBps})`);
    } else {
      print(`  Threshold Method: Percentile (high=${cfg.highPercentile}%, low=${cfg.lowPercentile}%)`);
    }

    // Show executionSignalBpsDiff
    print(`  Execution: executionSignalBpsDiff=${cfg.executionSignalBpsDiff}`);
    print('');

    if (!info) {
      print('  Unable to compute thresholds (insufficient data?)');
      print('─'.repeat(60));
      return;
    }

    const { thresholds, currentValue, currentValuePercentile, computedSignal, relativePosition } = info;

    // Format numbers
    const fmt = (n) => n?.toFixed(8) ?? 'N/A';

    // Thresholds with mode-specific labels
    if (method === 'bps') {
      print(`  Thresholds:`);
      print(`    High (+${cfg.signalBps}bps): ${fmt(thresholds.thresholdHigh)}`);
      print(`    Mean:              ${fmt(thresholds.mu)}`);
      print(`    Low  (-${cfg.signalBps}bps): ${fmt(thresholds.thresholdLow)}`);
    } else {
      print(`  Thresholds:`);
      print(`    High (${cfg.highPercentile}%): ${fmt(thresholds.thresholdHigh)}`);
      print(`    Mean:         ${fmt(thresholds.mu)}`);
      print(`    Low  (${cfg.lowPercentile}%):  ${fmt(thresholds.thresholdLow)}`);
    }

    // Current value with mode-specific metric
    print(`\n  Current ${valueLabel}: ${fmt(currentValue)}`);

    if (method === 'bps') {
      // Calculate current BPS diff from mean
      const currentBpsDiff = thresholds.mu > 0
        ? ((currentValue - thresholds.mu) / thresholds.mu) * 10000
        : 0;
      const bpsSign = currentBpsDiff >= 0 ? '+' : '';
      print(`    BPS from Mean: ${bpsSign}${currentBpsDiff.toFixed(2)} bps`);
    } else {
      // Show percentile in percentile mode
      if (currentValuePercentile != null) {
        print(`    Percentile: ${currentValuePercentile.toFixed(1)}%`);
      }
    }

    // Visual position indicator
    const positionBar = this.renderPositionBar(relativePosition, method, cfg);
    print(`    Position:   ${positionBar}`);

    // Computed signal
    print(`\n  Computed Signal: ${computedSignal}`);

    print('─'.repeat(60));
  }

  /**
   * Render a visual bar showing position relative to thresholds.
   * @param {number} relativePosition - % from mean to threshold (-100 to +100+)
   * @param {string} method - Threshold method ('bps' or 'percentile')
   * @param {Object} cfg - Config object
   * @returns {string}
   */
  renderPositionBar(relativePosition, method, cfg) {
    const barWidth = 40;
    const midPoint = Math.floor(barWidth / 2);

    // Clamp to displayable range (-150% to +150%)
    const clamped = Math.max(-150, Math.min(150, relativePosition));
    const normalized = (clamped + 150) / 300; // 0 to 1
    const position = Math.floor(normalized * barWidth);

    let bar = '';
    for (let i = 0; i < barWidth; i++) {
      if (i === position) {
        bar += '●';
      } else if (i === midPoint) {
        bar += '|';
      } else {
        bar += '-';
      }
    }

    // Mode-specific label
    let label;
    if (method === 'bps') {
      // Show how many bps toward the threshold
      const signalBps = cfg.signalBps || 0;
      const bpsToThreshold = Math.abs(relativePosition / 100 * signalBps);
      if (relativePosition >= 0) {
        label = `${bpsToThreshold.toFixed(1)}/${signalBps} bps → HIGH`;
      } else {
        label = `${bpsToThreshold.toFixed(1)}/${signalBps} bps → LOW`;
      }
    } else {
      // Show percentage toward threshold
      if (relativePosition >= 0) {
        label = `${relativePosition.toFixed(0)}% → HIGH`;
      } else {
        label = `${Math.abs(relativePosition).toFixed(0)}% → LOW`;
      }
    }

    return `[${bar}] ${label}`;
  }

  /**
   * Handle pause command - pause automatic cycles.
   */
  handlePause() {
    const pair = this.getActivePair();
    if (!pair) { print('[REPL] No active pair'); return; }
    if (pair.executor?.pause) pair.executor.pause();
    const modeLabel = pair.mode === 'dataCollection' ? 'DC ' : '';
    print(`[REPL] Paused ${modeLabel}pair ${this.activePairIndex} (${pair.label})`);
    this.logToActivePair('[REPL] Paused');
  }

  /**
   * Handle resume command - resume automatic cycles.
   */
  handleResume() {
    const pair = this.getActivePair();
    if (!pair) { print('[REPL] No active pair'); return; }
    if (pair.executor?.resume) pair.executor.resume();
    const modeLabel = pair.mode === 'dataCollection' ? 'DC ' : '';
    print(`[REPL] Resumed ${modeLabel}pair ${this.activePairIndex} (${pair.label})`);
    this.logToActivePair('[REPL] Resumed');
  }

  /**
   * Handle quiet command - enable quiet mode.
   */
  handleQuiet() {
    enableQuietMode();
    print('[REPL] Quiet mode enabled - system logs suppressed');
  }

  /**
   * Handle verbose command - disable quiet mode.
   */
  handleVerbose() {
    disableQuietMode();
    print('[REPL] Verbose mode enabled - showing all system logs');
  }

  /**
   * Handle position command - display current position.
   * Usage:
   *   position         - Show position using cached provider state (no RPC calls)
   *   position refresh - Fetch fresh position from chain (invalidates caches first)
   *
   * @param {string[]} [args] - Command arguments
   */
  async handlePosition(args = []) {
    const pair = this.getActivePair();

    if (!pair) {
      print('[REPL] No active pair');
      return;
    }

    // DC pairs show virtual positions
    if (pair.mode === 'dataCollection') {
      this.displayDCPositions();
      return;
    }

    const cfg = pair.executor?.config || {};
    const signalExecutor = pair.executor?.signalExecutor;
    const lendingProviderManager = cfg.lendingProviderManager;

    if (!signalExecutor || !lendingProviderManager) {
      print('[REPL] Position not available for this pair');
      return;
    }

    const refresh = args[0]?.toLowerCase() === 'refresh';

    if (refresh) {
      print(`[REPL] Fetching fresh position from chain...`);
      signalExecutor.invalidateCaches(cfg);
    } else {
      print(`[REPL] Position (from cached provider state, use 'position refresh' for fresh):`);
    }

    try {
      // Get position data via SignalExecutor (uses cache-aware getPosition on lower layers)
      const pos = await signalExecutor.getPositionData(cfg);

      // Compute position state
      const positionState = signalExecutor._determinePositionState(pos, cfg);

      // Get token symbols
      const t0Symbol = cfg.tokenService?.getSymbol?.('token0') || 'token0';
      const t1Symbol = cfg.tokenService?.getSymbol?.('token1') || 'token1';
      const t0Price = pos.token0?.usdPrice;
      const t1Price = pos.token1?.usdPrice;

      // Wallet balances
      print(`\n  Wallet:`);
      print(`    ${t0Symbol}: ${this.formatAmount(pos.token0?.wallet)} ($${this.formatUsd(pos.token0?.wallet, t0Price)})`);
      print(`    ${t1Symbol}: ${this.formatAmount(pos.token1?.wallet)} ($${this.formatUsd(pos.token1?.wallet, t1Price)})`);

      // Build market breakdown for display
      const context = { userAddress: cfg.signer?.address };
      const markets = this._buildMarketBreakdown(lendingProviderManager, context);

      // Build market-to-roles mapping (a market can serve up to 4 roles)
      const marketRoles = new Map(); // marketId -> { roles: [], position: {...} }

      const addRole = (marketInfo, role) => {
        if (!marketInfo?.id) return;
        if (!marketRoles.has(marketInfo.id)) {
          marketRoles.set(marketInfo.id, { roles: [], position: marketInfo.position });
        }
        marketRoles.get(marketInfo.id).roles.push(role);
      };

      // token0_BORROW = market where token0 is borrowed (token1 is collateral) = bestBorrow.token0
      // token1_BORROW = market where token1 is borrowed (token0 is collateral) = bestBorrow.token1
      addRole(markets.bestBorrow?.token0, `${t0Symbol}_BORROW`);
      addRole(markets.bestBorrow?.token1, `${t1Symbol}_BORROW`);
      addRole(markets.bestEarning?.token0, `${t0Symbol}_EARN`);
      addRole(markets.bestEarning?.token1, `${t1Symbol}_EARN`);

      // Display markets grouped by ID
      print(`\n  Best Markets:`);
      if (marketRoles.size === 0) {
        print(`    (no markets selected)`);
      }

      for (const [marketId, { roles, position: mktPos }] of marketRoles) {
        print(`    ${marketId} [${roles.join(', ')}]:`);

        // Show token0 position if relevant
        const t0Collateral = Number(mktPos?.token0?.collateral || 0);
        const t0Debt = Number(mktPos?.token0?.debt || 0);
        const t0Asset = Number(mktPos?.token0?.asset || 0);
        if (t0Collateral > 0 || t0Debt > 0 || t0Asset > 0) {
          if (t0Collateral > 0) {
            print(`      ${t0Symbol} Collateral: ${this.formatAmount(t0Collateral)} ($${this.formatUsd(t0Collateral, t0Price)})`);
          }
          if (t0Debt > 0) {
            print(`      ${t0Symbol} Debt:       ${this.formatAmount(t0Debt)} ($${this.formatUsd(t0Debt, t0Price)})`);
          }
          if (t0Asset > 0) {
            print(`      ${t0Symbol} Asset:      ${this.formatAmount(t0Asset)} ($${this.formatUsd(t0Asset, t0Price)})`);
          }
        }

        // Show token1 position if relevant
        const t1Collateral = Number(mktPos?.token1?.collateral || 0);
        const t1Debt = Number(mktPos?.token1?.debt || 0);
        const t1Asset = Number(mktPos?.token1?.asset || 0);
        if (t1Collateral > 0 || t1Debt > 0 || t1Asset > 0) {
          if (t1Collateral > 0) {
            print(`      ${t1Symbol} Collateral: ${this.formatAmount(t1Collateral)} ($${this.formatUsd(t1Collateral, t1Price)})`);
          }
          if (t1Debt > 0) {
            print(`      ${t1Symbol} Debt:       ${this.formatAmount(t1Debt)} ($${this.formatUsd(t1Debt, t1Price)})`);
          }
          if (t1Asset > 0) {
            print(`      ${t1Symbol} Asset:      ${this.formatAmount(t1Asset)} ($${this.formatUsd(t1Asset, t1Price)})`);
          }
        }

        // If no non-zero positions, show zeros
        if (t0Collateral === 0 && t0Debt === 0 && t0Asset === 0 &&
            t1Collateral === 0 && t1Debt === 0 && t1Asset === 0) {
          print(`      (no position)`);
        }
      }

      // Display orphan markets (positions not in best markets)
      const nonZeroMarketIds = new Set(lendingProviderManager.nonZeroMarketIds || []);
      const bestMarketIds = new Set([...marketRoles.keys()]);
      const orphanMarketIds = [...nonZeroMarketIds].filter(id => !bestMarketIds.has(id));

      if (orphanMarketIds.length > 0) {
        print(`\n  ⚠️  Orphan Markets (positions not in best markets):`);
        for (const marketId of orphanMarketIds) {
          const provider = lendingProviderManager.providerMap[marketId];
          if (!provider) continue;

          print(`    ${marketId} [${provider.marketType}]:`);
          try {
            const orphanPos = provider.readPosition();
            let hasData = false;

            // Show token0 position if relevant
            const t0Collateral = Number(orphanPos?.token0?.collateral || 0);
            const t0Debt = Number(orphanPos?.token0?.debt || 0);
            const t0Asset = Number(orphanPos?.token0?.asset || 0);
            if (t0Collateral > 0 || t0Debt > 0 || t0Asset > 0) {
              hasData = true;
              if (t0Collateral > 0) {
                print(`      ${t0Symbol} Collateral: ${this.formatAmount(t0Collateral)} ($${this.formatUsd(t0Collateral, t0Price)})`);
              }
              if (t0Debt > 0) {
                print(`      ${t0Symbol} Debt:       ${this.formatAmount(t0Debt)} ($${this.formatUsd(t0Debt, t0Price)})`);
              }
              if (t0Asset > 0) {
                print(`      ${t0Symbol} Asset:      ${this.formatAmount(t0Asset)} ($${this.formatUsd(t0Asset, t0Price)})`);
              }
            }

            // Show token1 position if relevant
            const t1Collateral = Number(orphanPos?.token1?.collateral || 0);
            const t1Debt = Number(orphanPos?.token1?.debt || 0);
            const t1Asset = Number(orphanPos?.token1?.asset || 0);
            if (t1Collateral > 0 || t1Debt > 0 || t1Asset > 0) {
              hasData = true;
              if (t1Collateral > 0) {
                print(`      ${t1Symbol} Collateral: ${this.formatAmount(t1Collateral)} ($${this.formatUsd(t1Collateral, t1Price)})`);
              }
              if (t1Debt > 0) {
                print(`      ${t1Symbol} Debt:       ${this.formatAmount(t1Debt)} ($${this.formatUsd(t1Debt, t1Price)})`);
              }
              if (t1Asset > 0) {
                print(`      ${t1Symbol} Asset:      ${this.formatAmount(t1Asset)} ($${this.formatUsd(t1Asset, t1Price)})`);
              }
            }

            if (!hasData) {
              print(`      (position detected but values are zero)`);
            }
          } catch (err) {
            print(`      (position unavailable: ${err.message})`);
          }
        }
        print(`    → Use 'setmarket <id>' then 'unwind' to close orphan positions`);
      }

      // Aggregated totals with breakdown
      print(`\n  Aggregated Totals:`);
      print(`    ${t0Symbol}:`);
      print(`      Wallet:     ${this.formatAmount(pos.token0?.wallet)} ($${this.formatUsd(pos.token0?.wallet, t0Price)})`);
      print(`      Collateral: ${this.formatAmount(pos.token0?.collateral)} ($${this.formatUsd(pos.token0?.collateral, t0Price)})`);
      print(`      Asset:      ${this.formatAmount(pos.token0?.asset)} ($${this.formatUsd(pos.token0?.asset, t0Price)})`);
      print(`      Debt:       ${this.formatAmount(pos.token0?.debt)} ($${this.formatUsd(pos.token0?.debt, t0Price)})`);
      print(`      Net:        ${this.formatAmount(pos.token0?.wallet + pos.token0?.collateral + pos.token0?.asset - pos.token0?.debt)} ($${this.formatUsd(1, pos.token0?.usdNet)})`);

      print(`    ${t1Symbol}:`);
      print(`      Wallet:     ${this.formatAmount(pos.token1?.wallet)} ($${this.formatUsd(pos.token1?.wallet, t1Price)})`);
      print(`      Collateral: ${this.formatAmount(pos.token1?.collateral)} ($${this.formatUsd(pos.token1?.collateral, t1Price)})`);
      print(`      Asset:      ${this.formatAmount(pos.token1?.asset)} ($${this.formatUsd(pos.token1?.asset, t1Price)})`);
      print(`      Debt:       ${this.formatAmount(pos.token1?.debt)} ($${this.formatUsd(pos.token1?.debt, t1Price)})`);
      print(`      Net:        ${this.formatAmount(pos.token1?.wallet + pos.token1?.collateral + pos.token1?.asset - pos.token1?.debt)} ($${this.formatUsd(1, pos.token1?.usdNet)})`);

      const totalNet = (pos.token0?.usdNet || 0) + (pos.token1?.usdNet || 0);
      print(`    Total Net: $${this.formatUsd(1, totalNet)}`);

      print(`\n  Position: ${positionState || 'UNKNOWN'}`);

      this.logToActivePair(refresh ? '[REPL] Position fetched (fresh)' : '[REPL] Position displayed (cached)');
    } catch (error) {
      print(`[REPL] Failed to get position: ${error.message}`);
    }
  }

  /**
   * Build market breakdown for display from LendingProviderManager.
   * @private
   * @param {Object} lendingProviderManager - Provider manager
   * @param {Object} [context] - Context with userAddress
   * @returns {Object} Market breakdown with position data per market
   */
  _buildMarketBreakdown(lendingProviderManager, context) {
    const bestMarkets = lendingProviderManager.bestMarkets || {};
    const providerMap = lendingProviderManager.providerMap || {};

    const getMarketPosition = (marketInfo) => {
      if (!marketInfo?.id) return null;
      const provider = providerMap[marketInfo.id];
      let position = null;
      if (provider?.hasCachedPosition?.()) {
        try {
          position = provider.readPosition();
        } catch {
          // Cache incomplete
        }
      }
      return {
        id: marketInfo.id,
        position,
      };
    };

    return {
      bestBorrow: {
        token0: getMarketPosition(bestMarkets.bestBorrow?.token0),
        token1: getMarketPosition(bestMarkets.bestBorrow?.token1),
      },
      bestEarning: {
        token0: getMarketPosition(bestMarkets.bestEarning?.token0),
        token1: getMarketPosition(bestMarkets.bestEarning?.token1),
      },
    };
  }

  /**
   * Display position data from pipeline result (no RPC fetch needed).
   * This is a lighter version of handlePosition() for post-action display.
   * @param {Object} pair - Active pair
   * @param {Object} positionData - Position data from checkPosition()
   * @param {string} positionState - Position state string
   */
  displayPositionData(pair, positionData, positionState) {
    const cfg = pair.executor?.config || {};
    const t0Symbol = cfg.tokenService?.getSymbol?.('token0') || 'token0';
    const t1Symbol = cfg.tokenService?.getSymbol?.('token1') || 'token1';
    const t0Price = positionData?.token0?.usdPrice;
    const t1Price = positionData?.token1?.usdPrice;

    print(`\n[REPL] Position (from pipeline result):`);

    // Aggregated totals
    print(`  ${t0Symbol}:`);
    print(`    Wallet:     ${this.formatAmount(positionData?.token0?.wallet)} ($${this.formatUsd(positionData?.token0?.wallet, t0Price)})`);
    print(`    Collateral: ${this.formatAmount(positionData?.token0?.collateral)} ($${this.formatUsd(positionData?.token0?.collateral, t0Price)})`);
    print(`    Asset:      ${this.formatAmount(positionData?.token0?.asset)} ($${this.formatUsd(positionData?.token0?.asset, t0Price)})`);
    print(`    Debt:       ${this.formatAmount(positionData?.token0?.debt)} ($${this.formatUsd(positionData?.token0?.debt, t0Price)})`);
    print(`    Net:        $${this.formatUsd(1, positionData?.token0?.usdNet)}`);

    print(`  ${t1Symbol}:`);
    print(`    Wallet:     ${this.formatAmount(positionData?.token1?.wallet)} ($${this.formatUsd(positionData?.token1?.wallet, t1Price)})`);
    print(`    Collateral: ${this.formatAmount(positionData?.token1?.collateral)} ($${this.formatUsd(positionData?.token1?.collateral, t1Price)})`);
    print(`    Asset:      ${this.formatAmount(positionData?.token1?.asset)} ($${this.formatUsd(positionData?.token1?.asset, t1Price)})`);
    print(`    Debt:       ${this.formatAmount(positionData?.token1?.debt)} ($${this.formatUsd(positionData?.token1?.debt, t1Price)})`);
    print(`    Net:        $${this.formatUsd(1, positionData?.token1?.usdNet)}`);

    const totalNet = (positionData?.token0?.usdNet || 0) + (positionData?.token1?.usdNet || 0);
    print(`  Total Net: $${this.formatUsd(1, totalNet)}`);

    print(`\n  Position: ${positionState || 'UNKNOWN'}`);

    this.logToActivePair('[REPL] Position displayed from pipeline result');
  }

  /**
   * Format token amount for display.
   * Shows "dust" when amount is non-zero but rounds to zero.
   */
  formatAmount(amount) {
    if (amount == null) return '0.000000';
    const num = Number(amount);
    if (isNaN(num)) return '0.000000';
    const formatted = num.toFixed(6);
    // Show "dust" if non-zero amount rounds to zero
    if (num !== 0 && formatted === '0.000000') {
      return 'dust';
    }
    return formatted;
  }

  /**
   * Format USD value for display.
   * Shows "dust" when value is non-zero but rounds to zero.
   */
  formatUsd(amount, price) {
    if (amount == null || price == null) return '0.00';
    const num = Number(amount) * Number(price);
    if (isNaN(num)) return '0.00';
    const formatted = num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    // Show "dust" if non-zero value rounds to zero
    if (num !== 0 && formatted === '0.00') {
      return 'dust';
    }
    return formatted;
  }

  /**
   * Handle status command.
   */
  async handleStatus() {
    const pair = this.getActivePair();
    if (!pair) { print('[REPL] No active pair'); return; }

    if (pair.mode === 'dataCollection') {
      const e = pair.executor;
      const combos = e.dcWindowBlocks.length * e.dcBpsValues.length;
      const dispT0 = e.dcDisplayAmountsToken0?.join(',') ?? 'none';
      const dispT1 = e.dcDisplayAmountsToken1?.join(',') ?? 'none';
      const qBlocks = e.dcQuoteBlocksDefault ?? 1;
      const pendingQ = e._pendingQuoteBlocks?.length ?? 0;
      print(`[REPL] Status for DC pair ${this.activePairIndex} (${pair.label}):`);
      print(`  Cycles: ${e.cycleCount} | Records: ${e.totalRecordsLogged} | ${e.dcWindowBlocks.length}x${e.dcBpsValues.length}=${combos} combos`);
      print(`  Amounts T0: [${dispT0}] T1: [${dispT1}]`);
      print(`  Quote blocks: ${qBlocks} | Pending: ${pendingQ}`);
      print(`  Paused: ${e.isPaused() ? 'YES' : 'NO'}`);
    } else {
      print(`[REPL] Status for pair ${this.activePairIndex} (${pair.label}):`);
      print(`  Cycles run: ${pair.executor?.cycleCount ?? 0}`);
      print(`  Paused: ${pair.executor?.isPaused?.() ? 'YES' : 'NO'}`);
      print(`  Quiet mode: ${isQuietMode() ? 'ON' : 'OFF'}`);
    }
  }

  /**
   * Handle markets command - display all available markets by category.
   */
  async handleMarkets() {
    const pair = this.getActivePair();
    if (!pair) {
      print('[REPL] No active pair');
      return;
    }
    if (pair.mode === 'dataCollection') {
      print('[REPL] This command is only available for trade pairs');
      return;
    }

    const lendingProviderManager = pair.executor?.config?.lendingProviderManager;
    if (!lendingProviderManager) {
      print('[REPL] Lending provider manager not available');
      return;
    }

    const providerMap = lendingProviderManager.providerMap || {};
    const bestMarkets = lendingProviderManager.bestMarkets || {};
    const cfg = pair.executor?.config || {};
    const t0Symbol = cfg.tokenService?.getSymbol?.('token0') || 'token0';
    const t1Symbol = cfg.tokenService?.getSymbol?.('token1') || 'token1';
    const userAddress = cfg.signer?.address;
    const context = { userAddress, tokenService: cfg.tokenService };

    // Get non-zero market IDs (includes orphans)
    const nonZeroMarketIds = new Set(lendingProviderManager.nonZeroMarketIds || []);

    // Build set of best market IDs for marking
    const bestMarketIds = new Set();
    if (bestMarkets.bestBorrow?.token0?.id) bestMarketIds.add(bestMarkets.bestBorrow.token0.id);
    if (bestMarkets.bestBorrow?.token1?.id) bestMarketIds.add(bestMarkets.bestBorrow.token1.id);
    if (bestMarkets.bestEarning?.token0?.id) bestMarketIds.add(bestMarkets.bestEarning.token0.id);
    if (bestMarkets.bestEarning?.token1?.id) bestMarketIds.add(bestMarkets.bestEarning.token1.id);

    // Helper to get user position string for a provider
    const getUserPositionStr = (provider) => {
      if (!userAddress) return '';
      try {
        const pos = provider.readPosition();
        const parts = [];
        for (const slot of ['token0', 'token1']) {
          const data = pos[slot];
          if (!data) continue;
          const collateral = Number(data.collateral || 0);
          const debt = Number(data.debt || 0);
          const asset = Number(data.asset || 0);
          const symbol = slot === 'token0' ? t0Symbol : t1Symbol;
          if (collateral > 0) parts.push(`${symbol} collateral=${collateral.toFixed(4)}`);
          if (debt > 0) parts.push(`${symbol} debt=${debt.toFixed(4)}`);
          if (asset > 0) parts.push(`${symbol} asset=${asset.toFixed(4)}`);
        }
        return parts.length > 0 ? `  📍 YOUR POSITION: ${parts.join(', ')}` : '';
      } catch {
        return '';
      }
    };

    // Build map of marketId -> roles for selected markets
    // bestBorrow.token0 = market for borrowing token0 (token1 is collateral)
    // bestBorrow.token1 = market for borrowing token1 (token0 is collateral)
    const selectedRoles = {};
    if (bestMarkets.bestBorrow?.token0?.id) {
      const id = bestMarkets.bestBorrow.token0.id;
      selectedRoles[id] = selectedRoles[id] || [];
      selectedRoles[id].push(`${t0Symbol}_BORROW`);
    }
    if (bestMarkets.bestBorrow?.token1?.id) {
      const id = bestMarkets.bestBorrow.token1.id;
      selectedRoles[id] = selectedRoles[id] || [];
      selectedRoles[id].push(`${t1Symbol}_BORROW`);
    }
    if (bestMarkets.bestEarning?.token0?.id) {
      const id = bestMarkets.bestEarning.token0.id;
      selectedRoles[id] = selectedRoles[id] || [];
      selectedRoles[id].push(`${t0Symbol}_EARN`);
    }
    if (bestMarkets.bestEarning?.token1?.id) {
      const id = bestMarkets.bestEarning.token1.id;
      selectedRoles[id] = selectedRoles[id] || [];
      selectedRoles[id].push(`${t1Symbol}_EARN`);
    }

    // Group providers by type
    const lendingProviders = [];
    const earningProviders = [];
    const bothProviders = [];

    for (const [id, provider] of Object.entries(providerMap)) {
      const isSelected = bestMarketIds.has(id);
      const hasPosition = nonZeroMarketIds.has(id);
      const isOrphan = hasPosition && !isSelected;
      const roles = selectedRoles[id] || [];

      if (provider.marketType === 'lending') {
        lendingProviders.push({ id, provider, isSelected, hasPosition, isOrphan, roles });
      } else if (provider.marketType === 'earning') {
        earningProviders.push({ id, provider, isSelected, hasPosition, isOrphan, roles });
      } else if (provider.marketType === 'both') {
        bothProviders.push({ id, provider, isSelected, hasPosition, isOrphan, roles });
      }
    }

    print(`\n[REPL] Available Markets for ${pair.label}`);
    print('═'.repeat(100));

    // Display Aave (both) markets
    if (bothProviders.length > 0) {
      print('\n  Aave (Lending + Earning):');
      print('  ' + '─'.repeat(96));

      for (const { id, provider, isSelected, hasPosition, isOrphan, roles } of bothProviders) {
        const marker = isOrphan ? '⚠️' : (isSelected ? '★' : ' ');
        const roleStr = roles.length > 0 ? ` [${roles.join(', ')}]` : '';
        const orphanStr = isOrphan ? ' [ORPHAN - has position but not selected]' : '';

        print(`  ${marker} ${id}${roleStr}${orphanStr}`);

        // Show user position if any
        const posStr = getUserPositionStr(provider);
        if (posStr) print(`     ${posStr}`);

        // Token0 stats
        const t0Data = provider.tokenData?.token0;
        if (t0Data) {
          const supply = Number(t0Data.totalSupply || 0);
          const borrow = Number(t0Data.totalBorrow || 0);
          const supplyApy = (Number(t0Data.supplyApy || 0) * 100).toFixed(2);
          const borrowApy = (Number(t0Data.borrowApy || 0) * 100).toFixed(2);
          const utilization = supply > 0 ? ((borrow / supply) * 100).toFixed(1) : '0.0';
          print(`      ${t0Symbol}: Supply=${supply.toFixed(2)}, Borrow=${borrow.toFixed(2)}, Util=${utilization}%, SupplyAPY=${supplyApy}%, BorrowAPY=${borrowApy}%`);
        }

        // Token1 stats
        const t1Data = provider.tokenData?.token1;
        if (t1Data) {
          const supply = Number(t1Data.totalSupply || 0);
          const borrow = Number(t1Data.totalBorrow || 0);
          const supplyApy = (Number(t1Data.supplyApy || 0) * 100).toFixed(2);
          const borrowApy = (Number(t1Data.borrowApy || 0) * 100).toFixed(2);
          const utilization = supply > 0 ? ((borrow / supply) * 100).toFixed(1) : '0.0';
          print(`      ${t1Symbol}: Supply=${supply.toFixed(2)}, Borrow=${borrow.toFixed(2)}, Util=${utilization}%, SupplyAPY=${supplyApy}%, BorrowAPY=${borrowApy}%`);
        }
      }
    }

    // Display Morpho Lending markets
    if (lendingProviders.length > 0) {
      print('\n  Morpho Lending Markets:');
      print('  ' + '─'.repeat(96));

      // Group by collateral token
      const t0Lending = lendingProviders.filter(p => p.provider.collateralSlot === 'token0');
      const t1Lending = lendingProviders.filter(p => p.provider.collateralSlot === 'token1');

      if (t0Lending.length > 0) {
        print(`\n    ${t0Symbol} Collateral → Borrow ${t1Symbol}:`);
        for (const { id, provider, isSelected, hasPosition, isOrphan, roles } of t0Lending) {
          const marker = isOrphan ? '⚠️' : (isSelected ? '★' : ' ');
          const roleStr = roles.length > 0 ? ` [${roles.join(', ')}]` : '';
          const orphanStr = isOrphan ? ' [ORPHAN]' : '';
          // Use marketData for display (stored from loadMorphoPools)
          const marketData = provider.marketData || {};
          // lltv comes as "86.00%" string
          const lltvStr = marketData.lltv || 'N/A';
          const loanDecimals = provider.marketMetrics?.loanDecimals || 18;
          const totalSupplyWei = BigInt(marketData.totalSupplyAssets || 0);
          const totalBorrowWei = BigInt(marketData.totalBorrowAssets || 0);
          // Show in token amounts (loan token = t1Symbol for t0Lending)
          const totalSupply = Number(totalSupplyWei) / Math.pow(10, loanDecimals);
          const totalBorrow = Number(totalBorrowWei) / Math.pow(10, loanDecimals);
          const utilization = totalSupply > 0 ? (totalBorrow / totalSupply) * 100 : 0;
          // borrowApy comes as "5.00%" string already formatted
          const borrowApyStr = marketData.borrowApy || '0.00%';

          print(`    ${marker} ${id}${roleStr}${orphanStr}`);
          // Show user position if any
          const posStr = getUserPositionStr(provider);
          if (posStr) print(`       ${posStr}`);
          print(`        LLTV=${lltvStr}, Supply=${totalSupply.toFixed(2)} ${t1Symbol}, Borrow=${totalBorrow.toFixed(2)} ${t1Symbol}, Util=${utilization.toFixed(1)}%, BorrowAPY=${borrowApyStr}`);
        }
      }

      if (t1Lending.length > 0) {
        print(`\n    ${t1Symbol} Collateral → Borrow ${t0Symbol}:`);
        for (const { id, provider, isSelected, hasPosition, isOrphan, roles } of t1Lending) {
          const marker = isOrphan ? '⚠️' : (isSelected ? '★' : ' ');
          const roleStr = roles.length > 0 ? ` [${roles.join(', ')}]` : '';
          const orphanStr = isOrphan ? ' [ORPHAN]' : '';
          // Use marketData for display (stored from loadMorphoPools)
          const marketData = provider.marketData || {};
          // lltv comes as "86.00%" string
          const lltvStr = marketData.lltv || 'N/A';
          const loanDecimals = provider.marketMetrics?.loanDecimals || 18;
          const totalSupplyWei = BigInt(marketData.totalSupplyAssets || 0);
          const totalBorrowWei = BigInt(marketData.totalBorrowAssets || 0);
          // Show in token amounts (loan token = t0Symbol for t1Lending)
          const totalSupply = Number(totalSupplyWei) / Math.pow(10, loanDecimals);
          const totalBorrow = Number(totalBorrowWei) / Math.pow(10, loanDecimals);
          const utilization = totalSupply > 0 ? (totalBorrow / totalSupply) * 100 : 0;
          // borrowApy comes as "5.00%" string already formatted
          const borrowApyStr = marketData.borrowApy || '0.00%';

          print(`    ${marker} ${id}${roleStr}${orphanStr}`);
          // Show user position if any
          const posStr = getUserPositionStr(provider);
          if (posStr) print(`       ${posStr}`);
          print(`        LLTV=${lltvStr}, Supply=${totalSupply.toFixed(2)} ${t0Symbol}, Borrow=${totalBorrow.toFixed(2)} ${t0Symbol}, Util=${utilization.toFixed(1)}%, BorrowAPY=${borrowApyStr}`);
        }
      }
    }

    // Display Morpho Earning (Vault) markets
    if (earningProviders.length > 0) {
      print('\n  Morpho Earning Vaults:');
      print('  ' + '─'.repeat(96));

      // Group by asset token
      const t0Earning = earningProviders.filter(p => p.provider.assetSlot === 'token0');
      const t1Earning = earningProviders.filter(p => p.provider.assetSlot === 'token1');

      if (t0Earning.length > 0) {
        print(`\n    ${t0Symbol} Vaults:`);
        for (const { id, provider, isSelected, hasPosition, isOrphan, roles } of t0Earning) {
          const marker = isOrphan ? '⚠️' : (isSelected ? '★' : ' ');
          const roleStr = roles.length > 0 ? ` [${roles.join(', ')}]` : '';
          const orphanStr = isOrphan ? ' [ORPHAN]' : '';
          const vault = provider.vault || {};
          const state = vault.state || {};
          const totalAssets = state.totalAssets ? Number(state.totalAssets) / 1e18 : 0;
          const apy = (Number(state.weeklyNetApy || 0) * 100).toFixed(2);
          const name = vault.name || 'Unknown';

          print(`    ${marker} ${id}${roleStr}${orphanStr}`);
          // Show user position if any
          const posStr = getUserPositionStr(provider);
          if (posStr) print(`       ${posStr}`);
          print(`        Name="${name}", TVL=${totalAssets.toFixed(2)} ${t0Symbol}, APY=${apy}%`);
        }
      }

      if (t1Earning.length > 0) {
        print(`\n    ${t1Symbol} Vaults:`);
        for (const { id, provider, isSelected, hasPosition, isOrphan, roles } of t1Earning) {
          const marker = isOrphan ? '⚠️' : (isSelected ? '★' : ' ');
          const roleStr = roles.length > 0 ? ` [${roles.join(', ')}]` : '';
          const orphanStr = isOrphan ? ' [ORPHAN]' : '';
          const vault = provider.vault || {};
          const state = vault.state || {};
          const totalAssets = state.totalAssets ? Number(state.totalAssets) / 1e18 : 0;
          const apy = (Number(state.weeklyNetApy || 0) * 100).toFixed(2);
          const name = vault.name || 'Unknown';

          print(`    ${marker} ${id}${roleStr}${orphanStr}`);
          // Show user position if any
          const posStr = getUserPositionStr(provider);
          if (posStr) print(`       ${posStr}`);
          print(`        Name="${name}", TVL=${totalAssets.toFixed(2)} ${t1Symbol}, APY=${apy}%`);
        }
      }
    }

    // Count orphan markets
    const orphanCount = [...nonZeroMarketIds].filter(id => !bestMarketIds.has(id)).length;

    print('\n' + '═'.repeat(100));
    print(`  ★ = Selected best market (${bestMarketIds.size} total)`);
    if (orphanCount > 0) {
      print(`  ⚠️ = ORPHAN market with position (${orphanCount} total) - use 'setmarket' then 'unwind' to close`);
    }
    print('');
  }

  /**
   * Handle unwind command - close all positions in a specific market.
   * Uses existing infrastructure: stateMachine._getMultiMarketAction() + actionRegistry.execute()
   * @param {string[]} args - Command arguments [marketId or index]
   */
  async handleUnwind(args) {
    const pair = this.getActivePair();
    if (!pair) {
      print('[REPL] No active pair');
      return;
    }
    if (pair.mode === 'dataCollection') {
      print('[REPL] This command is only available for trade pairs');
      return;
    }

    const lendingProviderManager = pair.executor?.config?.lendingProviderManager;
    const signalExecutor = pair.executor?.signalExecutor;
    if (!lendingProviderManager || !signalExecutor) {
      print('[REPL] Required components not available');
      return;
    }

    const cfg = pair.executor?.config || {};
    const t0Symbol = cfg.tokenService?.getSymbol?.('token0') || 'token0';
    const t1Symbol = cfg.tokenService?.getSymbol?.('token1') || 'token1';
    const context = { userAddress: cfg.signer?.address };

    // Get providers with non-zero positions
    const nonZeroProviders = lendingProviderManager.getNonZeroProviders(context);

    if (nonZeroProviders.length === 0) {
      print('[REPL] No positions to unwind');
      return;
    }

    // If no argument provided, list available positions
    if (args.length === 0) {
      this._displayUnwindablePositions(nonZeroProviders, t0Symbol, t1Symbol, context);
      return;
    }

    // Find the market to unwind
    const target = args[0];
    let targetProvider = null;

    // Try to find by index first
    const index = parseInt(target, 10);
    if (!isNaN(index) && index >= 0 && index < nonZeroProviders.length) {
      targetProvider = nonZeroProviders[index];
    } else {
      // Try to find by market ID (partial match)
      targetProvider = nonZeroProviders.find(p =>
        p.id === target || p.id.includes(target)
      );
    }

    if (!targetProvider) {
      print(`[REPL] Market not found: ${target}`);
      print('Use "unwind" without arguments to see available positions');
      return;
    }

    print(`\n[REPL] Unwinding ${targetProvider.id}...`);
    this.logToActivePair(`[REPL] Unwinding ${targetProvider.id}`);

    try {
      // Build marketToUnwind object for the state machine
      const marketToUnwind = this._buildMarketToUnwind(targetProvider, context);
      if (!marketToUnwind) {
        throw new Error('Could not determine how to unwind this market');
      }

      // Use existing state machine to determine action
      const action = signalExecutor.stateMachine._getMultiMarketAction(marketToUnwind);
      print(`[REPL] Executing ${action}...`);

      // Build action context (similar to SignalExecutor._executeAction)
      const targetLtvs = lendingProviderManager.getActiveMarketTargetLtv();
      const actionContext = new ActionContext({
        tokenService: cfg.tokenService,
        signer: cfg.signer,
        lendingProviderManager,
        chain: cfg.chain,
        approveToken: cfg.approveToken ?? false,
        signalPrice: null,
        cfg,
        getPosition: async () => {
          return await fetchPosition({
            tokenService: cfg.tokenService,
            userAddress: cfg.signer.address,
            providers: lendingProviderManager.getBestMarkets(),
            signer: cfg.signer,
            lendingProviderManager,
          });
        },
        determinePosition: () => {
          const providers = lendingProviderManager.getNonZeroProviders(context);
          return signalExecutor.stateMachine.determinePosition(providers, {});
        },
      });

      // Execute via existing action registry
      await signalExecutor.actionRegistry.execute(action, actionContext);

      print('[REPL] Unwind complete');
      this.logToActivePair('[REPL] Unwind complete');

      // Show updated position
      await this.handlePosition();
    } catch (error) {
      print(`[REPL] Unwind failed: ${error.message}`);
      this.logToActivePair(`[REPL] Unwind failed: ${error.message}`);
    }
  }

  /**
   * Build marketToUnwind object from a provider.
   * For 'both' (Aave), determines effective marketType from position state.
   * @private
   * @param {Object} provider - Provider instance
   * @param {Object} [context] - Context with userAddress
   */
  _buildMarketToUnwind(provider, context) {
    let pos = {};
    if (provider.hasCachedPosition?.()) {
      try {
        pos = provider.readPosition();
      } catch {
        // Cache incomplete
      }
    }
    const marketType = provider.marketType;

    if (marketType === 'lending') {
      return {
        marketId: provider.id,
        token: provider.collateralSlot,
        marketType: 'lending',
      };
    }

    if (marketType === 'earning') {
      return {
        marketId: provider.id,
        token: provider.assetSlot,
        marketType: 'earning',
      };
    }

    if (marketType === 'both') {
      // Aave - determine effective type from position
      const t0Debt = Number(pos.token0?.debt || 0);
      const t1Debt = Number(pos.token1?.debt || 0);
      const t0Collateral = Number(pos.token0?.collateral || 0);
      const t1Collateral = Number(pos.token1?.collateral || 0);
      const t0Asset = Number(pos.token0?.asset || 0);
      const t1Asset = Number(pos.token1?.asset || 0);

      // Has debt → treat as lending (deleverage)
      if (t0Debt > 0 || t1Debt > 0) {
        let collateralSlot;
        if (t0Collateral > 0 && t1Debt > 0) {
          collateralSlot = 'token0';
        } else if (t1Collateral > 0 && t0Debt > 0) {
          collateralSlot = 'token1';
        } else {
          return null; // Unexpected state
        }
        return {
          marketId: provider.id,
          token: collateralSlot,
          marketType: 'lending',
        };
      }

      // No debt, has assets → treat as earning (withdraw)
      if (t0Asset > 0) {
        return {
          marketId: provider.id,
          token: 'token0',
          marketType: 'earning',
        };
      }
      if (t1Asset > 0) {
        return {
          marketId: provider.id,
          token: 'token1',
          marketType: 'earning',
        };
      }
    }

    return null;
  }

  /**
   * Display positions available to unwind.
   * @private
   * @param {Object[]} providers - Providers to display
   * @param {string} t0Symbol - Token0 symbol
   * @param {string} t1Symbol - Token1 symbol
   * @param {Object} [context] - Context with userAddress
   */
  _displayUnwindablePositions(providers, t0Symbol, t1Symbol, context) {
    print('\n[REPL] Positions available to unwind:');
    print('─'.repeat(80));

    providers.forEach((provider, idx) => {
      const id = provider.id;
      const marketType = provider.marketType;
      let pos = {};
      if (provider.hasCachedPosition?.()) {
        try {
          pos = provider.readPosition();
        } catch {
          // Cache incomplete
        }
      }

      print(`\n  [${idx}] ${id} (${marketType})`);

      if (marketType === 'lending') {
        const collateralSlot = provider.collateralSlot;
        const loanSlot = collateralSlot === 'token0' ? 'token1' : 'token0';
        const collSymbol = collateralSlot === 'token0' ? t0Symbol : t1Symbol;
        const loanSymbol = loanSlot === 'token0' ? t0Symbol : t1Symbol;

        const collateral = Number(pos[collateralSlot]?.collateral || 0);
        const debt = Number(pos[loanSlot]?.debt || 0);

        print(`      Collateral: ${collateral.toFixed(6)} ${collSymbol}`);
        print(`      Debt: ${debt.toFixed(6)} ${loanSymbol}`);
        print(`      → deleverage ${collateralSlot}`);
      } else if (marketType === 'earning') {
        const assetSlot = provider.assetSlot;
        const assetSymbol = assetSlot === 'token0' ? t0Symbol : t1Symbol;
        const asset = Number(pos[assetSlot]?.asset || 0);

        print(`      Asset: ${asset.toFixed(6)} ${assetSymbol}`);
        print(`      → withdraw ${assetSlot}`);
      } else if (marketType === 'both') {
        const t0Collateral = Number(pos.token0?.collateral || 0);
        const t0Debt = Number(pos.token0?.debt || 0);
        const t0Asset = Number(pos.token0?.asset || 0);
        const t1Collateral = Number(pos.token1?.collateral || 0);
        const t1Debt = Number(pos.token1?.debt || 0);
        const t1Asset = Number(pos.token1?.asset || 0);

        if (t0Collateral > 0) print(`      ${t0Symbol} Collateral: ${t0Collateral.toFixed(6)}`);
        if (t0Debt > 0) print(`      ${t0Symbol} Debt: ${t0Debt.toFixed(6)}`);
        if (t0Asset > 0) print(`      ${t0Symbol} Asset: ${t0Asset.toFixed(6)}`);
        if (t1Collateral > 0) print(`      ${t1Symbol} Collateral: ${t1Collateral.toFixed(6)}`);
        if (t1Debt > 0) print(`      ${t1Symbol} Debt: ${t1Debt.toFixed(6)}`);
        if (t1Asset > 0) print(`      ${t1Symbol} Asset: ${t1Asset.toFixed(6)}`);

        // Show what action would be taken
        if (t0Debt > 0 || t1Debt > 0) {
          const slot = (t0Collateral > 0 && t1Debt > 0) ? 'token0' : 'token1';
          print(`      → deleverage ${slot}`);
        } else if (t0Asset > 0 || t1Asset > 0) {
          const slot = t0Asset > 0 ? 'token0' : 'token1';
          print(`      → withdraw ${slot}`);
        }
      }
    });

    print('\n' + '─'.repeat(80));
    print('Usage: unwind <index>     (e.g., unwind 0)');
    print('       unwind <marketId>  (partial match supported)');
    print('');
  }

  /**
   * Handle setmarket command - manually override best market selection.
   * @param {string[]} args - Command arguments [role, marketId]
   */
  async handleSetMarket(args) {
    const pair = this.getActivePair();
    if (!pair) {
      print('[REPL] No active pair');
      return;
    }
    if (pair.mode === 'dataCollection') {
      print('[REPL] This command is only available for trade pairs');
      return;
    }

    const lendingProviderManager = pair.executor?.config?.lendingProviderManager;
    if (!lendingProviderManager) {
      print('[REPL] Lending provider manager not available');
      return;
    }

    const cfg = pair.executor?.config || {};
    const t0Symbol = cfg.tokenService?.getSymbol?.('token0') || 'token0';
    const t1Symbol = cfg.tokenService?.getSymbol?.('token1') || 'token1';
    const bestMarkets = lendingProviderManager.bestMarkets || {};
    const providerMap = lendingProviderManager.providerMap || {};

    // Valid roles
    // For borrowing: token0_borrow = borrow token0 (token1 collateral) = bestBorrow.token0 = TOKEN0_BORROW
    // For earning: token0_earn means "earn on token0" = TOKEN0_EARNING
    const roleMap = {
      'token0_borrow': { category: 'bestBorrow', slot: 'token0' }, // borrow token0 (token1 collateral)
      'token1_borrow': { category: 'bestBorrow', slot: 'token1' }, // borrow token1 (token0 collateral)
      'token0_earn': { category: 'bestEarning', slot: 'token0' },
      'token1_earn': { category: 'bestEarning', slot: 'token1' },
      [`${t0Symbol.toLowerCase()}_borrow`]: { category: 'bestBorrow', slot: 'token0' },
      [`${t1Symbol.toLowerCase()}_borrow`]: { category: 'bestBorrow', slot: 'token1' },
      [`${t0Symbol.toLowerCase()}_earn`]: { category: 'bestEarning', slot: 'token0' },
      [`${t1Symbol.toLowerCase()}_earn`]: { category: 'bestEarning', slot: 'token1' },
    };

    // If no argument provided, show usage
    if (args.length < 2) {
      print('\n[REPL] Set Market - Override best market selection');
      print('─'.repeat(80));
      print('\nUsage: setmarket <role> <marketId>');
      print('\nRoles:');
      print(`  token0_borrow / ${t0Symbol.toLowerCase()}_borrow  - Borrow ${t0Symbol} (${t1Symbol} collateral)`);
      print(`  token1_borrow / ${t1Symbol.toLowerCase()}_borrow  - Borrow ${t1Symbol} (${t0Symbol} collateral)`);
      print(`  token0_earn / ${t0Symbol.toLowerCase()}_earn  - Earning market for ${t0Symbol}`);
      print(`  token1_earn / ${t1Symbol.toLowerCase()}_earn  - Earning market for ${t1Symbol}`);

      print('\nCurrent selections:');
      // token0_borrow = borrow token0 (token1 collateral) = bestBorrow.token0
      print(`  ${t0Symbol}_BORROW: ${bestMarkets.bestBorrow?.token0?.id || 'none'} (borrow ${t0Symbol}, ${t1Symbol} collateral)`);
      print(`  ${t1Symbol}_BORROW: ${bestMarkets.bestBorrow?.token1?.id || 'none'} (borrow ${t1Symbol}, ${t0Symbol} collateral)`);
      print(`  ${t0Symbol}_EARN: ${bestMarkets.bestEarning?.token0?.id || 'none'}`);
      print(`  ${t1Symbol}_EARN: ${bestMarkets.bestEarning?.token1?.id || 'none'}`);

      print('\nExample: setmarket token0_borrow morpho:base:0x...');
      print('Note: Use "markets" to see available market IDs');
      print('Warning: If current market has positions, unwind first!');
      print('');
      return;
    }

    const role = args[0].toLowerCase();
    const marketId = args[1];

    // Validate role
    const roleInfo = roleMap[role];
    if (!roleInfo) {
      print(`[REPL] Invalid role: ${role}`);
      print(`Valid roles: ${Object.keys(roleMap).slice(0, 4).join(', ')}`);
      return;
    }

    // Find the target provider
    let targetProvider = null;
    for (const [id, provider] of Object.entries(providerMap)) {
      if (id === marketId || id.includes(marketId)) {
        targetProvider = provider;
        break;
      }
    }

    if (!targetProvider) {
      print(`[REPL] Market not found: ${marketId}`);
      print('Use "markets" to see available market IDs');
      return;
    }

    // Validate that the market can fulfill the role
    const { category, slot } = roleInfo;
    const isLending = category === 'bestBorrow';
    const isEarning = category === 'bestEarning';

    if (isLending) {
      // Check if provider supports lending for this slot
      if (targetProvider.marketType === 'earning') {
        print(`[REPL] ${targetProvider.id} is an earning-only market, cannot be used for lending`);
        return;
      }
      // For Morpho lending markets, collateralSlot must be the OPPOSITE of slot (the borrowed token)
      // e.g., token0_borrow (borrow token0) needs collateralSlot='token1'
      // For Aave (marketType='both'), either direction works
      const requiredCollateral = slot === 'token0' ? 'token1' : 'token0';
      if (targetProvider.marketType === 'lending' && targetProvider.collateralSlot !== requiredCollateral) {
        print(`[REPL] ${targetProvider.id} uses ${targetProvider.collateralSlot} as collateral`);
        print(`       To borrow ${slot}, you need a market with ${requiredCollateral} as collateral`);
        return;
      }
    }

    if (isEarning) {
      // Check if provider supports earning for this slot
      if (targetProvider.marketType === 'lending') {
        print(`[REPL] ${targetProvider.id} is a lending-only market, cannot be used for earning`);
        return;
      }
      if (targetProvider.marketType === 'earning' && targetProvider.assetSlot !== slot) {
        print(`[REPL] ${targetProvider.id} does not support ${slot} earning (it's ${targetProvider.assetSlot})`);
        return;
      }
    }

    // Check if current market has positions
    const currentMarketId = bestMarkets[category]?.[slot]?.id;
    if (currentMarketId && currentMarketId !== targetProvider.id) {
      const currentProvider = providerMap[currentMarketId];
      if (currentProvider?.hasNonZeroPosition?.()) {
        print(`[REPL] Warning: Current market ${currentMarketId} has positions!`);
        print('You should unwind the position first with: unwind');
        print('');
        print('Proceeding with market switch anyway...');
      }
    }

    // Get stats for the target provider to set in bestMarkets
    let marketStats;
    if (isLending) {
      // Get lending stats - getTargetLtv/getTradingLtv expect the COLLATERAL slot, not borrowed
      // slot = borrowed token, collateralSlot = opposite
      const collateralSlot = slot === 'token0' ? 'token1' : 'token0';
      const targetLtv = targetProvider.getTargetLtv?.(collateralSlot) || 0.8;
      const tradingLtv = targetProvider.getTradingLtv?.(collateralSlot) || 0.7;
      marketStats = {
        id: targetProvider.id,
        tradingLtv,
        targetLtv,
        totalLiquidity: 0, // Would need to recalculate
      };
    } else {
      // Get earning stats
      const vault = targetProvider.vault || {};
      const state = vault.state || {};
      marketStats = {
        id: targetProvider.id,
        tvlToken: 0,
        tvlUsd: 0,
        apy: Number(state.weeklyNetApy || 0),
      };
    }

    // Update bestMarkets
    if (!lendingProviderManager.bestMarkets[category]) {
      lendingProviderManager.bestMarkets[category] = {};
    }
    lendingProviderManager.bestMarkets[category][slot] = marketStats;

    // Update provider marketRoles
    lendingProviderManager._updateProviderMarketRoles?.();

    // For borrowing, slot IS the borrowed token (not collateral)
    // e.g., token0_borrow (borrow token0) uses slot='token0'
    let roleLabel;
    if (isLending) {
      const borrowedSymbol = slot === 'token0' ? t0Symbol : t1Symbol;
      roleLabel = `${borrowedSymbol}_BORROW`;
    } else {
      roleLabel = `${slot === 'token0' ? t0Symbol : t1Symbol}_EARN`;
    }
    print(`[REPL] Updated ${roleLabel} to ${targetProvider.id}`);
    this.logToActivePair(`[REPL] Set ${roleLabel} = ${targetProvider.id}`);

    // Show updated selections
    // token0_borrow = borrow token0 (token1 collateral) = bestBorrow.token0
    print('\nUpdated selections:');
    print(`  ${t0Symbol}_BORROW: ${lendingProviderManager.bestMarkets.bestBorrow?.token0?.id || 'none'} (borrow ${t0Symbol}, ${t1Symbol} collateral)`);
    print(`  ${t1Symbol}_BORROW: ${lendingProviderManager.bestMarkets.bestBorrow?.token1?.id || 'none'} (borrow ${t1Symbol}, ${t0Symbol} collateral)`);
    print(`  ${t0Symbol}_EARN: ${lendingProviderManager.bestMarkets.bestEarning?.token0?.id || 'none'}`);
    print(`  ${t1Symbol}_EARN: ${lendingProviderManager.bestMarkets.bestEarning?.token1?.id || 'none'}`);
    print('');
  }

  /**
   * Handle recompute command - recompute best markets based on current position.
   * Use this after unwinding orphan positions to restore optimal market selection.
   */
  async handleRecompute() {
    const pair = this.getActivePair();
    if (!pair) {
      print('[REPL] No active pair');
      return;
    }
    if (pair.mode === 'dataCollection') {
      print('[REPL] This command is only available for trade pairs');
      return;
    }

    const cfg = pair.executor?.config || {};
    const lendingProviderManager = cfg.lendingProviderManager;
    const tokenService = cfg.tokenService;
    const userAddress = cfg.signer?.address;

    if (!lendingProviderManager) {
      print('[REPL] Lending provider manager not available');
      return;
    }

    if (!tokenService || !userAddress) {
      print('[REPL] Required context not available (tokenService/userAddress)');
      return;
    }

    const t0Symbol = tokenService.getSymbol?.('token0') || 'token0';
    const t1Symbol = tokenService.getSymbol?.('token1') || 'token1';

    print('\n[REPL] Recomputing best markets...');

    // Show current selections before
    print('\nCurrent selections:');
    print(`  ${t0Symbol}_BORROW: ${lendingProviderManager.bestMarkets?.bestBorrow?.token0?.id || 'none'}`);
    print(`  ${t1Symbol}_BORROW: ${lendingProviderManager.bestMarkets?.bestBorrow?.token1?.id || 'none'}`);
    print(`  ${t0Symbol}_EARN: ${lendingProviderManager.bestMarkets?.bestEarning?.token0?.id || 'none'}`);
    print(`  ${t1Symbol}_EARN: ${lendingProviderManager.bestMarkets?.bestEarning?.token1?.id || 'none'}`);

    try {
      const result = lendingProviderManager.recomputeBestMarkets({ tokenService, userAddress });

      if (!result.success) {
        print(`\n[REPL] Recompute failed: ${result.error}`);
        return;
      }

      print('\nRecomputed selections:');
      print(`  ${t0Symbol}_BORROW: ${lendingProviderManager.bestMarkets?.bestBorrow?.token0?.id || 'none'}`);
      print(`  ${t1Symbol}_BORROW: ${lendingProviderManager.bestMarkets?.bestBorrow?.token1?.id || 'none'}`);
      print(`  ${t0Symbol}_EARN: ${lendingProviderManager.bestMarkets?.bestEarning?.token0?.id || 'none'}`);
      print(`  ${t1Symbol}_EARN: ${lendingProviderManager.bestMarkets?.bestEarning?.token1?.id || 'none'}`);

      print('\n[REPL] Best markets recomputed successfully');
      this.logToActivePair('[REPL] Best markets recomputed');
    } catch (error) {
      print(`\n[REPL] Recompute failed: ${error.message}`);
    }
  }

  /**
   * Handle config command with subcommands.
   * @param {string[]} args - Command arguments
   */
  async handleConfig(args) {
    const pair = this.getActivePair();
    if (!pair) {
      print('[REPL] No active pair');
      return;
    }
    if (pair.mode === 'dataCollection') {
      print('[REPL] This command is only available for trade pairs');
      return;
    }

    const subcommand = args[0]?.toLowerCase();

    if (!subcommand || subcommand === 'display') {
      this.handleConfigDisplay(pair);
    } else if (subcommand === 'update') {
      this.handleConfigUpdate(pair, args.slice(1));
    } else if (subcommand === 'restore') {
      this.handleConfigRestore(pair, args.slice(1));
    } else {
      print(`[REPL] Unknown config subcommand: ${subcommand}`);
      print('  Usage:');
      print('    config [display]              - Show current configuration');
      print('    config update <key> <value>   - Update a config value');
      print('    config restore <key>          - Restore config to startup value');
      print('    config restore all            - Restore all configs to startup values');
    }
  }

  /**
   * Display current configuration.
   */
  handleConfigDisplay(pair) {
    const cfg = pair.executor?.config || {};
    const startupCfg = pair.startupConfig || {};

    print(`\n[REPL] Configuration for pair ${this.activePairIndex} (${pair.label}):`);
    print('');

    // Group configs by modifiable status
    const modifiable = getModifiableConfigs();

    print('  Modifiable (use "config update <key> <value>"):');
    for (const key of modifiable) {
      const currentVal = cfg[key];
      const startupVal = startupCfg[key];
      const changed = currentVal !== startupVal ? ' (modified)' : '';
      const displayVal = currentVal ?? 'N/A';
      print(`    ${key}: ${displayVal}${changed}`);
    }

    print('');
    print('  Fixed at startup:');
    print(`    chain: ${cfg.chain || 'unknown'}`);
    print(`    strategyType: ${cfg.strategyType || 'unknown'}`);
    print(`    windowBlocks: ${cfg.windowBlocks ?? 'N/A'}`);
    print(`    timeWindowDays: ${cfg.timeWindowDays ?? 'N/A'}`);
    print(`    binSize: ${cfg.binSize ?? 'N/A'}`);
    print(`    safetyMarginPercent: ${cfg.safetyMarginPercent ?? 'N/A'}`);
    print(`    roundingMarginPercent: ${cfg.roundingMarginPercent ?? 'N/A'}`);
    print(`    targetNumTrades: ${cfg.targetNumTrades ?? 'N/A'}`);
  }

  /**
   * Update a config value.
   */
  handleConfigUpdate(pair, args) {
    if (args.length < 2) {
      print('[REPL] Usage: config update <key> <value>');
      print('  Modifiable configs: ' + getModifiableConfigs().join(', '));
      return;
    }

    const key = args[0];
    const value = args.slice(1).join(' ');
    const cfg = pair.executor?.config;

    if (!cfg) {
      print('[REPL] No config available');
      return;
    }

    // Validate and update
    const result = validateConfigUpdate(key, value, cfg);
    if (!result.valid) {
      print(`[REPL] Error: ${result.error}`);
      return;
    }

    const oldValue = cfg[key];
    cfg[key] = result.value;

    print(`[REPL] Updated ${key}: ${oldValue} -> ${result.value}`);
    this.logToActivePair(`[REPL] Config updated: ${key} = ${result.value} (was: ${oldValue})`);
  }

  /**
   * Restore config to startup value.
   */
  handleConfigRestore(pair, args) {
    if (args.length === 0) {
      print('[REPL] Usage: config restore <key>');
      print('       config restore all - restore all modifiable configs');
      print('  Modifiable configs: ' + getModifiableConfigs().join(', '));
      return;
    }

    const key = args[0].toLowerCase();
    const cfg = pair.executor?.config;
    const startupCfg = pair.startupConfig || {};

    if (!cfg) {
      print('[REPL] No config available');
      return;
    }

    if (key === 'all') {
      // Restore all modifiable configs
      const modifiable = getModifiableConfigs();
      let restored = 0;
      for (const k of modifiable) {
        if (startupCfg[k] !== undefined && cfg[k] !== startupCfg[k]) {
          cfg[k] = startupCfg[k];
          print(`  Restored ${k}: ${cfg[k]}`);
          restored++;
        }
      }
      if (restored === 0) {
        print('[REPL] No configs needed restoring');
      } else {
        print(`[REPL] Restored ${restored} config(s) to startup values`);
        this.logToActivePair(`[REPL] Restored ${restored} config(s) to startup values`);
      }
      return;
    }

    // Restore single config
    const field = CONFIG_FIELDS[key];
    if (!field) {
      print(`[REPL] Unknown config: ${key}`);
      return;
    }

    if (!field.modifiable) {
      print(`[REPL] ${key} is not modifiable`);
      return;
    }

    if (startupCfg[key] === undefined) {
      print(`[REPL] No startup value stored for ${key}`);
      return;
    }

    const oldValue = cfg[key];
    cfg[key] = startupCfg[key];

    if (oldValue === cfg[key]) {
      print(`[REPL] ${key} already at startup value: ${cfg[key]}`);
    } else {
      print(`[REPL] Restored ${key}: ${oldValue} -> ${cfg[key]}`);
      this.logToActivePair(`[REPL] Config restored: ${key} = ${cfg[key]} (was: ${oldValue})`);
    }
  }

  /**
   * Handle quote command - test aggregator quote fetching.
   *
   * Usage:
   *   quote <SIGNAL>               - Quote all adapters for the given signal
   *   quote <SIGNAL> <adapter>     - Quote specific adapter
   *   quote <SIGNAL> <amount>      - Quote with specific amount (in from-token units)
   *   quote <SIGNAL> <adapter> <amount>
   *
   * @param {string[]} args - Command arguments
   */
  async handleQuote(args) {
    const pair = this.getActivePair();
    if (!pair) {
      print('[REPL] No active pair');
      return;
    }
    if (pair.mode === 'dataCollection') {
      print('[REPL] This command is only available for trade pairs');
      return;
    }

    const cfg = pair.executor?.config || {};
    const thresholdInfo = pair.executor?.getThresholdInfo?.();

    if (!thresholdInfo?.thresholds?.mu) {
      print('[REPL] Unable to get threshold info (insufficient data?)');
      return;
    }

    // Parse arguments: quote <SIGNAL> [adapter] [amount]
    if (args.length === 0) {
      this._showQuoteHelp(cfg);
      return;
    }

    const signalArg = args[0]?.toUpperCase();
    if (!VALID_SIGNALS.includes(signalArg)) {
      print(`[REPL] Invalid signal: ${args[0]}`);
      print(`       Valid signals: ${VALID_SIGNALS.join(', ')}`);
      return;
    }

    // Parse optional adapter and amount
    let adapterFilter = null;
    let testAmount = 0.1; // Default test amount (in from token units)

    let uniswapOnly = false;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      const num = parseFloat(arg);
      if (!isNaN(num) && num > 0) {
        testAmount = num;
      } else if (arg.toLowerCase() === 'uniswap' || arg.toLowerCase() === 'uniswapdirect') {
        uniswapOnly = true;
      } else {
        // Check if it's an adapter name
        const matchedAdapter = adapters.find(a =>
          a.name.toLowerCase() === arg.toLowerCase()
        );
        if (matchedAdapter) {
          adapterFilter = matchedAdapter.name;
        } else {
          print(`[REPL] Unknown adapter: ${arg}`);
          print(`       Available: ${adapters.map(a => a.name).join(', ')}, UniswapDirect`);
          return;
        }
      }
    }

    // Derive action from signal (simplified - assumes NEUTRAL position)
    // TOKEN0_BUY -> LONG_TOKEN0, TOKEN1_BUY -> LONG_TOKEN1
    // TOKEN0_MEAN_REVERT -> CLOSE_LONG_TOKEN0, TOKEN1_MEAN_REVERT -> CLOSE_LONG_TOKEN1
    const action = this._signalToAction(signalArg);
    const swapDirection = actionToSwapDirection(action);

    if (!swapDirection) {
      print(`[REPL] Could not determine swap direction for signal: ${signalArg}`);
      return;
    }

    // Determine from/to tokens based on swap direction
    const tokenService = cfg.tokenService;
    const t0Symbol = tokenService?.getSymbol?.('token0') || 'token0';
    const t1Symbol = tokenService?.getSymbol?.('token1') || 'token1';

    let fromToken, toToken, fromSlot, toSlot;
    if (swapDirection === TradeDirection.TOKEN1_TO_TOKEN0) {
      fromSlot = 'token1';
      toSlot = 'token0';
      fromToken = tokenService.getAddress('token1');
      toToken = tokenService.getAddress('token0');
    } else {
      fromSlot = 'token0';
      toSlot = 'token1';
      fromToken = tokenService.getAddress('token0');
      toToken = tokenService.getAddress('token1');
    }

    const fromSymbol = tokenService.getSymbol(fromSlot);
    const toSymbol = tokenService.getSymbol(toSlot);
    const fromDecimals = tokenService.getDecimals(fromSlot);
    const toDecimals = tokenService.getDecimals(toSlot);

    // Calculate amount in wei
    const amount = ethers.parseUnits(testAmount.toString(), fromDecimals).toString();

    // meanMidPrice is already Lido-adjusted by getThresholdInfo
    const meanPrice = thresholdInfo.meanMidPrice ?? thresholdInfo.thresholds.mu;
    const isMeanRevert = isMeanRevertSignal(signalArg);
    const signalBps = cfg.signalBps || 0;
    const executionSignalBpsDiff = cfg.executionSignalBpsDiff ?? 0;
    const thresholdMethod = cfg.thresholdMethod || 'bps';
    const slippageMethod = cfg.slippageMethod || 'adaptive';

    // Calculate target price using production logic
    const { targetPrice, effectiveBps } = calculateTargetPrice({
      meanPrice,
      executionSignalBpsDiff,
      swapDirection,
      isMeanRevert,
      thresholdMethod,
      signalBps,
      signalThresholdPrice: thresholdInfo.thresholds?.thresholdLow ?? thresholdInfo.thresholds?.thresholdHigh,
    });

    // Display header
    print(`\n[Quote Test] ${signalArg} → ${action} (${swapDirection})`);
    print('═'.repeat(100));
    print(`  Input:    ${testAmount} ${fromSymbol} → ${toSymbol}`);
    print(`  Mean:     ${meanPrice.toFixed(10)}`);

    if (slippageMethod === 'targetBps') {
      // Show target in token1/token0 terms (matches trading logic)
      // For TOKEN1_TO_TOKEN0: target = mean * (1 - effectiveBps/10000), so target is -effectiveBps from mean
      // For TOKEN0_TO_TOKEN1: target = mean * (1 + effectiveBps/10000), so target is +effectiveBps from mean
      const targetBpsToken1Token0 = swapDirection === TradeDirection.TOKEN1_TO_TOKEN0
        ? -effectiveBps  // negate because formula uses (1 - bpsFactor)
        : effectiveBps;
      const targetBpsSign = targetBpsToken1Token0 >= 0 ? '+' : '';

      // In token1/token0 terms, the meet-target condition is:
      // TOKEN1_TO_TOKEN0: quote t1/t0 <= target (lower = more token0 output)
      // TOKEN0_TO_TOKEN1: quote t1/t0 >= target (higher = more token1 output)
      const compareOp = swapDirection === TradeDirection.TOKEN1_TO_TOKEN0 ? '<=' : '>=';

      print(`  Target:   ${compareOp} ${targetBpsSign}${targetBpsToken1Token0?.toFixed(2) ?? '?'}bps from mean = ${targetPrice?.toFixed(10) ?? 'N/A'}`);
      print(`  Slippage: targetBps mode`);
    } else {
      print(`  Slippage: adaptive mode`);
    }
    print('─'.repeat(100));

    // Start cycle for timing capture
    startCycle('QUOTE_TEST');

    try {
      const provider = cfg.signer?.provider;

      // Get USD prices from cached position for gas cost bps calculation
      const aggregatedPos = cfg.lendingProviderManager?.readAggregatedPosition?.({ userAddress: cfg.signer?.address });
      const fromPriceUsd = aggregatedPos?.[fromSlot]?.usdPrice ? Number(aggregatedPos[fromSlot].usdPrice) : null;
      const toPriceUsd = aggregatedPos?.[toSlot]?.usdPrice ? Number(aggregatedPos[toSlot].usdPrice) : null;

      // Fire gas data promises in parallel with quote fetching
      const gasFetchPromise = provider ? applyPriorityFeeFloor(provider.getFeeData(), cfg.chain) : null;
      const nativeTokenPriceUsdPromise = provider ? fetchChainlinkEthUsd(provider, cfg.chain) : null;

      // Build meta for quote comparison
      const meta = {
        fromDecimals,
        toDecimals,
        fromSymbol,
        toSymbol,
        fromPriceUsd,
        toPriceUsd,
        swapDirection,
        poolAddress: cfg.poolAddress,
        quoteNetGas: true,
        gasFetchPromise,
        nativeTokenPriceUsdPromise,
      };

      // Fire slot0 mid price + UniswapDirect quote in parallel with aggregator quotes
      const uniswapStartMs = Date.now();
      const slot0Promise = (cfg.poolAddress && provider)
        ? new ethers.Contract(cfg.poolAddress, uniswapPoolAbi, provider).slot0()
            .then(r => ({ data: r, durationMs: Date.now() - uniswapStartMs }))
            .catch(err => {
              print(`[REPL] slot0 failed: ${err.message}`);
              return null;
            })
        : Promise.resolve(null);
      const uniswapPromise = (cfg.poolAddress && provider && !adapterFilter)
        ? getUniswapDirectQuote(cfg.chain, fromToken, toToken, amount, { provider, poolAddress: cfg.poolAddress })
            .catch(err => {
              print(`[REPL] UniswapDirect quote failed: ${err.message}`);
              return null;
            })
        : Promise.resolve(null);

      let result, uniswapRaw, slot0Result;
      if (uniswapOnly) {
        // UniswapDirect only — skip aggregator quotes
        if (!cfg.poolAddress || !provider) {
          print('[REPL] UniswapDirect requires poolAddress and provider');
          endCycle();
          return;
        }
        [uniswapRaw, slot0Result] = await Promise.all([
          getUniswapDirectQuote(cfg.chain, fromToken, toToken, amount, { provider, poolAddress: cfg.poolAddress }),
          slot0Promise,
        ]);
        result = { quotes: [], gasPrice: 0n };
      } else {
        // Call getComparedQuotes - this uses all the production slippage logic
        [result, uniswapRaw, slot0Result] = await Promise.all([
          getComparedQuotes({
            chain: cfg.chain,
            fromToken,
            toToken,
            amount,
            userAddress: cfg.signer?.address,
            provider,
            protocols: adapterFilter ? [adapterFilter] : null,
            slippage: null, // Let it use baseline
            meta,
            logComparison: false, // We'll log our own format
            minQuotes: Infinity, // REPL: wait for all adapters
            slippageMethod,
            meanPrice,
            executionSignalBpsDiff,
            thresholdMethod,
            signalBps,
            signalThresholdPrice: thresholdInfo.thresholds?.thresholdLow ?? thresholdInfo.thresholds?.thresholdHigh,
            action,
            signal: signalArg,
            pairIndex: cfg.pairIndex ?? this.activePairIndex,
          }),
          uniswapPromise,
          slot0Promise,
        ]);
      }

      // Calculate pool mid price from slot0 sqrtPriceX96 (token1/token0 terms)
      let poolMidPrice = null;
      let slot0DurationMs = null;
      if (slot0Result) {
        const sqrtPriceX96 = slot0Result.data.sqrtPriceX96 ?? slot0Result.data[0];
        const sqrtRatio = Number(sqrtPriceX96) / Math.pow(2, 96);
        poolMidPrice = Math.pow(sqrtRatio, 2);
        slot0DurationMs = slot0Result.durationMs;
      }

      // Merge UniswapDirect quote into results for display
      if (uniswapRaw) {
        const uniQuote = {
          protocol: 'UniswapDirect',
          amountReturned: BigInt(uniswapRaw.amountReturned),
          estimatedGas: BigInt(uniswapRaw.estimatedGas || '0'),
          gasCostWei: BigInt(uniswapRaw.estimatedGas || '0') * (result.gasPrice || 0n),
          quotedSlippage: 0,
          historicalSlippage: null,
          fetchDurationMs: Date.now() - uniswapStartMs,
        };
        result.quotes.push(uniQuote);
      }

      const cycleResult = endCycle();

      // Display results
      this._displayQuoteResults(result.quotes, meta, cycleResult, targetPrice, slippageMethod, meanPrice, amount, result.gasPrice, result.nativeTokenPriceUsd, poolMidPrice, slot0DurationMs);

    } catch (error) {
      endCycle();
      print(`[REPL] Quote failed: ${error.message}`);
    }
  }

  /**
   * Display quote results with timing analysis.
   * @private
   */
  _displayQuoteResults(quotes, meta, cycleResult, targetPrice, slippageMethod, meanPrice, inputAmount, gasPrice = 0n, nativeTokenPriceUsd = null, poolMidPrice = null, slot0DurationMs = null) {
    const events = cycleResult?.events || [];

    // Group events by adapter
    const adapterEvents = new Map();
    for (const event of events) {
      if (!event.name) continue;
      // Extract adapter name from event (e.g., "ParaSwap" from FETCH_PRICE event)
      const adapterName = event.name;
      if (!adapterEvents.has(adapterName)) {
        adapterEvents.set(adapterName, { price: null, build: null });
      }
      if (event.type === 'FETCH_PRICE') {
        adapterEvents.get(adapterName).price = event;
      } else if (event.type === 'FETCH_BUILD') {
        adapterEvents.get(adapterName).build = event;
      }
    }

    // Sort quotes by descending output (amountReturned)
    const sortedQuotes = [...quotes].sort((a, b) => {
      const aVal = BigInt(a.amountReturned?.toString() || '0');
      const bVal = BigInt(b.amountReturned?.toString() || '0');
      if (bVal > aVal) return 1;
      if (bVal < aVal) return -1;
      return 0;
    });

    // Header — include IP column if any quote has usedIp
    const hasIps = quotes.some(q => q.usedIp);
    const ipHdr = hasIps ? ` ${'IP'.padEnd(16)}` : '';
    print(`\n  ${'Adapter'.padEnd(12)} ${'Price'.padStart(8)} ${'Build'.padStart(8)}${ipHdr} ${'Slip1'.padStart(10)} ${'Slip2'.padStart(10)} ${'BpsMean'.padStart(9)} ${'BpsTarget'.padStart(10)} ${'Gross'.padStart(14)} ${'Gas'.padStart(20)} ${'Net'.padStart(10)}`);
    print('  ' + '─'.repeat(hasIps ? 157 : 139));

    // Display each quote with timing
    for (const quote of sortedQuotes) {
      const adapterName = quote.protocol;
      const timing = adapterEvents.get(adapterName) || {};

      // UniswapDirect doesn't go through the cycle event system — use fetchDurationMs
      const priceMs = adapterName === 'UniswapDirect' ? (quote.fetchDurationMs ?? '-') : (timing.price?.durationMs ?? '-');
      const buildMs = timing.build?.durationMs ?? '-';

      // Slip1 = baseline slippage (used in first call for KyberSwap/ParaSwap, or locked for Odos)
      // Convert percentage to bps (0.20% → 20.00bps)
      const slip1Bps = quote.baselineSlippage != null ? (quote.baselineSlippage * 100).toFixed(2) : null;
      const slip1 = slip1Bps != null ? slip1Bps + 'bps' : '-';

      // Calculate quote price from input/output
      const quoteOutputNum = Number(ethers.formatUnits(quote.amountReturned.toString(), meta.toDecimals));
      const inputNum = Number(ethers.formatUnits(inputAmount, meta.fromDecimals));
      const quotePrice = inputNum > 0 ? quoteOutputNum / inputNum : null;

      // Slip2 = calculated slippage for second call (targetBps mode)
      // This is the slippage calculated as buffer between quote price and target price
      // For Odos, slip2 = slip1 (slippage locked in first call)
      let slip2 = '-';
      if (slippageMethod === 'targetBps' && quote.quotedSlippage != null) {
        const slip2Bps = (quote.quotedSlippage * 100).toFixed(2);
        slip2 = slip2Bps + 'bps';
      }

      // For Odos, slippage is locked in first call (no second call), so slip2 = slip1
      if (adapterName === 'Odos') {
        slip2 = slip1;
      } else if (adapterName === 'UniswapDirect') {
        slip2 = '-';
      }

      // Calculate quote price in token1/token0 terms (same frame as Target)
      // For TOKEN1_TO_TOKEN0: quotePrice = token0/token1, so invert to get token1/token0
      // For TOKEN0_TO_TOKEN1: quotePrice = token1/token0, already in correct frame
      const quotePriceT1T0 = quotePrice
        ? (meta.swapDirection === TradeDirection.TOKEN1_TO_TOKEN0 ? 1 / quotePrice : quotePrice)
        : null;

      // Calculate bps diff from mean (in token1/token0 terms)
      // Positive = quote price above mean, Negative = quote price below mean
      let bpsMean = '-';
      let bpsMeanNum = null;
      if (meanPrice && quotePriceT1T0) {
        bpsMeanNum = ((quotePriceT1T0 - meanPrice) / meanPrice) * 10000;
        bpsMean = (bpsMeanNum >= 0 ? '+' : '') + bpsMeanNum.toFixed(2);
      }

      // Calculate bps diff from target (BpsTarget = BpsMean - TargetBps)
      let bpsTarget = '-';
      if (targetPrice && quotePriceT1T0) {
        const bpsTargetNum = ((quotePriceT1T0 - targetPrice) / targetPrice) * 10000;
        bpsTarget = (bpsTargetNum >= 0 ? '+' : '') + bpsTargetNum.toFixed(2);
      }

      // Calculate gross output (token amount), gas cost, and net output (USD)
      const grossCol = quoteOutputNum.toFixed(6);
      let gasCol = '-';
      let netCol = '-';
      const grossUsd = meta.toPriceUsd ? quoteOutputNum * meta.toPriceUsd : null;
      if (nativeTokenPriceUsd && grossUsd != null && quote.estimatedGas > 0n && gasPrice > 0n) {
        const gasCostWei = quote.estimatedGas * gasPrice;
        const gasCostEth = Number(gasCostWei) / 1e18;
        const gasCostUsd = gasCostEth * nativeTokenPriceUsd;
        const gasBps = grossUsd > 0 ? (gasCostUsd / grossUsd) * 10000 : 0;
        const gasUsdStr = gasCostUsd < 0.01 ? gasCostUsd.toFixed(4) : gasCostUsd.toFixed(2);
        gasCol = `$${gasUsdStr} (${gasBps.toFixed(2)}bps)`;
        netCol = `$${(grossUsd - gasCostUsd).toFixed(2)}`;
      } else if (grossUsd != null) {
        netCol = `$${grossUsd.toFixed(2)}`;
      }

      const ipCol = hasIps ? ` ${(quote.usedIp || '-').padEnd(16)}` : '';
      print(`  ${adapterName.padEnd(12)} ${String(priceMs === '-' ? priceMs : priceMs + 'ms').padStart(8)} ${String(buildMs === '-' ? buildMs : buildMs + 'ms').padStart(8)}${ipCol} ${slip1.padStart(10)} ${slip2.padStart(10)} ${bpsMean.padStart(9)} ${bpsTarget.padStart(10)} ${grossCol.padStart(14)} ${gasCol.padStart(20)} ${netCol.padStart(10)}`);
    }

    // Display PoolMid row (not a real quote — just on-chain mid price from slot0)
    if (poolMidPrice && meanPrice) {
      const midPriceMs = slot0DurationMs ?? '-';
      const midBpsMeanNum = ((poolMidPrice - meanPrice) / meanPrice) * 10000;
      const midBpsMean = (midBpsMeanNum >= 0 ? '+' : '') + midBpsMeanNum.toFixed(2);
      let midBpsTarget = '-';
      if (targetPrice) {
        const midBpsTargetNum = ((poolMidPrice - targetPrice) / targetPrice) * 10000;
        midBpsTarget = (midBpsTargetNum >= 0 ? '+' : '') + midBpsTargetNum.toFixed(2);
      }
      const midIpCol = hasIps ? ` ${'-'.padEnd(16)}` : '';
      print(`  ${'PoolMid'.padEnd(12)} ${String(midPriceMs === '-' ? midPriceMs : midPriceMs + 'ms').padStart(8)} ${'-'.padStart(8)}${midIpCol} ${'-'.padStart(10)} ${'-'.padStart(10)} ${midBpsMean.padStart(9)} ${midBpsTarget.padStart(10)} ${'-'.padStart(14)} ${'-'.padStart(20)} ${'-'.padStart(10)}`);
    }

    print('  ' + '─'.repeat(hasIps ? 157 : 139));
    print(`  Slip1 = baseline slippage, Slip2 = calculated slippage (quote-to-target buffer)`);
    print(`  BpsMean/BpsTarget = bps from mean/target in token1/token0 terms (BpsTarget = BpsMean - Target)`);

    // Show failed adapters
    const failedEvents = events.filter(e => e.type === 'FETCH_FAIL');
    if (failedEvents.length > 0) {
      print('');
      for (const e of failedEvents) {
        print(`  ⚠ ${e.name} (${e.durationMs}ms)`);
      }
    }
    print('');
  }

  /**
   * Show help for quote command.
   * @private
   */
  _showQuoteHelp(cfg) {
    const t0Symbol = cfg.tokenService?.getSymbol?.('token0') || 'token0';
    const t1Symbol = cfg.tokenService?.getSymbol?.('token1') || 'token1';

    print(`\n[REPL] Quote - Test aggregator quote fetching`);
    print('─'.repeat(80));
    print('\nUsage: quote <SIGNAL> [adapter] [amount]');
    print('\nSignals:');
    print(`  TOKEN0_BUY         - Buy ${t0Symbol} (swap ${t1Symbol} → ${t0Symbol})`);
    print(`  TOKEN1_BUY         - Buy ${t1Symbol} (swap ${t0Symbol} → ${t1Symbol})`);
    print(`  TOKEN0_MEAN_REVERT - Mean revert to ${t0Symbol}`);
    print(`  TOKEN1_MEAN_REVERT - Mean revert to ${t1Symbol}`);
    print('\nAdapters:');
    print(`  ${adapters.map(a => a.name).join(', ')}, UniswapDirect`);
    print('\nExamples:');
    print('  > quote TOKEN0_BUY              # All adapters + UniswapDirect, 0.1 from-token');
    print('  > quote TOKEN0_BUY paraswap     # ParaSwap only');
    print('  > quote TOKEN0_BUY uniswap      # UniswapDirect only (pool quote)');
    print('  > quote TOKEN0_BUY 0.5          # All adapters + UniswapDirect, 0.5 from-token');
    print('  > quote TOKEN1_MEAN_REVERT kyberswap 0.2');
    print('\nCurrent Config:');
    print(`  slippageMethod: ${cfg.slippageMethod || 'adaptive'}`);
    print(`  signalBps: ${cfg.signalBps || 0}`);
    print(`  executionSignalBpsDiff: ${cfg.executionSignalBpsDiff ?? 0}`);
    print(`  thresholdMethod: ${cfg.thresholdMethod || 'percentile'}`);
    print('');
  }

  /**
   * Convert signal to action (simplified, assumes NEUTRAL position).
   * @private
   */
  _signalToAction(signal) {
    switch (signal) {
      case Signal.TOKEN0_BUY:
        return 'LONG_TOKEN0';
      case Signal.TOKEN1_BUY:
        return 'LONG_TOKEN1';
      case Signal.TOKEN0_MEAN_REVERT:
        return 'CLOSE_LONG_TOKEN0';
      case Signal.TOKEN1_MEAN_REVERT:
        return 'CLOSE_LONG_TOKEN1';
      default:
        return null;
    }
  }

  /**
   * Display threshold info for all DC executor combos.
   */
  displayDCThresholds() {
    const fmt = (n) => n?.toFixed(8) ?? 'N/A';
    const pair = this.getActivePair();
    if (!pair || pair.mode !== 'dataCollection') return;

    const e = pair.executor;
    print(`\n[REPL] DC Signal Analysis for ${pair.label} (pair ${this.activePairIndex}):`);
    print('─'.repeat(90));
    print(`  ${'window'.padEnd(10)} ${'bps'.padEnd(6)} ${'mean'.padEnd(14)} ${'high'.padEnd(14)} ${'low'.padEnd(14)} ${'value'.padEnd(14)} ${'signal'.padEnd(22)}`);

    for (const w of e.dcWindowBlocks) {
      for (const bps of e.dcBpsValues) {
        const info = e.getThresholdInfo(w, bps);
        if (info) {
          print(`  ${String(w).padEnd(10)} ${String(bps).padEnd(6)} ${fmt(info.thresholds?.mu).padEnd(14)} ${fmt(info.thresholds?.thresholdHigh).padEnd(14)} ${fmt(info.thresholds?.thresholdLow).padEnd(14)} ${fmt(info.currentValue).padEnd(14)} ${info.computedSignal}`);
        } else {
          print(`  ${String(w).padEnd(10)} ${String(bps).padEnd(6)} (insufficient data)`);
        }
      }
    }
    print('─'.repeat(90));
  }

  displayDCPositions() {
    const pair = this.getActivePair();
    if (!pair || pair.mode !== 'dataCollection') return;

    const e = pair.executor;
    print(`\n[REPL] Virtual Positions for ${pair.label} (pair ${this.activePairIndex}):`);
    print(`  ${'window'.padEnd(10)} ${'bps'.padEnd(6)} ${'position'.padEnd(18)} ${'last_signal'.padEnd(22)} ${'block'.padEnd(12)}`);
    for (const w of e.dcWindowBlocks) {
      for (const bps of e.dcBpsValues) {
        const pos = e.virtualPositionTracker.getPosition(w, bps);
        print(`  ${String(w).padEnd(10)} ${String(bps).padEnd(6)} ${(pos.position || 'NEUTRAL').padEnd(18)} ${(pos.lastSignal || '-').padEnd(22)} ${(pos.lastSignalBlock != null ? String(pos.lastSignalBlock) : '-').padEnd(12)}`);
      }
    }
  }

  /**
   * Display DC inject results as a unified post-inject table for a single DC executor.
   * Shows ALL combos (not just triggered) with post-inject threshold data, action, and position.
   * @param {string} label - DC executor label
   * @param {Object} result - Result from injectSignal()
   * @param {number} bpsDiff - BPS offset that was injected
   * @param {string} ndjsonPath - Path to the inject NDJSON file
   */
  displayDCInjectResults(label, result, bpsDiff, ndjsonPath) {
    const fmt = (n) => n?.toFixed(8) ?? 'N/A';
    const sign = bpsDiff >= 0 ? '+' : '';

    if (result.targetMidPrice != null) {
      print(`\n[DC: ${label}] Injected ${sign}${bpsDiff} BPS from mean -> midPrice=${result.targetMidPrice.toFixed(8)} (refMean=${result.meanMidPrice.toFixed(8)})`);
    } else {
      print(`\n[DC: ${label}] Injected ${sign}${bpsDiff} BPS from mean (insufficient data)`);
      return;
    }

    // Build set of triggered combos for quick lookup
    const triggeredSet = new Set(
      result.triggeredCombos.map(c => `${c.windowBlocks}|${c.signalBps}`)
    );

    print(`  ${result.triggeredCombos.length}/${result.totalCombos} combo positions changed`);
    print('─'.repeat(120));
    print(`  ${'window'.padEnd(8)} ${'bps'.padEnd(5)} ${'mean'.padEnd(14)} ${'high'.padEnd(14)} ${'low'.padEnd(14)} ${'value'.padEnd(14)} ${'signal'.padEnd(20)} ${'action'.padEnd(32)} ${'position'}`);

    for (const combo of (result.allCombos || [])) {
      const isTriggered = triggeredSet.has(`${combo.windowBlocks}|${combo.signalBps}`);
      const positionStr = isTriggered
        ? `${combo.previousPosition}->${combo.newPosition}`
        : combo.newPosition;
      const marker = isTriggered ? '★ ' : '  ';

      print(`${marker}${String(combo.windowBlocks).padEnd(8)} ${String(combo.signalBps).padEnd(5)} ${fmt(combo.mu).padEnd(14)} ${fmt(combo.thresholdHigh).padEnd(14)} ${fmt(combo.thresholdLow).padEnd(14)} ${fmt(combo.currentValue).padEnd(14)} ${combo.signal.padEnd(20)} ${combo.action.padEnd(32)} ${positionStr}`);
    }
    print('─'.repeat(120));

    // Quote fetches are fire-and-forget — they log to NDJSON when complete.
    // Display a summary of what was scheduled.
    if (result.triggeredCombos?.length > 0) {
      // Collect unique directions from triggered combos
      const dirs = new Set(result.triggeredCombos.filter(c => c.swapDirection).map(c => c.swapDirection));
      if (dirs.size > 0) {
        print(`  Quotes: fire-and-forget (${dirs.size} direction(s) → NDJSON)`);
      }
    }

    print(`  Cycle: ${result.cycleMs}ms`);

    // Print raw NDJSON records appended to file
    if (result.ndjsonRecords?.length > 0) {
      print(`\n  NDJSON -> ${ndjsonPath}`);
      for (const rec of result.ndjsonRecords) {
        print(`  ${JSON.stringify(rec)}`);
      }
    }
  }

  /**
   * Execute a single command from a command file, without depending on this.activePairIndex.
   * Used internally by executeCommandFile for parallel group execution.
   *
   * @param {Object} entry - The command entry from the JSON array
   * @param {number} i - Original index in the command array
   * @param {number} totalCount - Total command count
   * @param {Object} pair - The resolved pair object
   * @param {number} pairIndex - The resolved REPL pair index
   * @param {number} csvPairIndex - The original CSV pair index
   * @param {Set} failedPairs - Per-group set of failed CSV pair indices
   * @returns {Promise<Object>} Result object
   */
  async _executeOneCommand(entry, i, totalCount, pair, pairIndex, csvPairIndex, failedPairs) {
    const ts = cmdTs;
    const { command } = entry;
    const cmdLower = command.toLowerCase();
    const isSignalArm = cmdLower.startsWith('signal arm');
    const isSignalInject = cmdLower.startsWith('signal inject');

    // Skip signal commands for pairs that have already had a failure
    if ((isSignalArm || isSignalInject) && csvPairIndex != null && failedPairs.has(csvPairIndex)) {
      print(`[CommandFile] [${i + 1}/${totalCount}] [${ts()}] SKIPPED: pair ${csvPairIndex} had a prior failure — "${command}" (${entry._comment ?? ''})`);
      return { index: i, command, pair: pairIndex, csvPairIndex, skipped: true, reason: `pair ${csvPairIndex} aborted after earlier failure` };
    }

    print(`\n[CommandFile] [${i + 1}/${totalCount}] [${ts()}] pair=${pairIndex} cmd="${command}"`);

    if (isSignalArm || isSignalInject) {
      // Common validation
      if (!pair.executor.isPaused()) {
        if (csvPairIndex != null) failedPairs.add(csvPairIndex);
        return { index: i, command, pair: pairIndex, csvPairIndex, success: false, error: 'Executor not paused (manualSignal must be true)' };
      }

      if (isSignalArm) {
        const armParts = command.split(/\s+/);
        const signalArg = armParts[2]?.toUpperCase() ?? null;
        const signalToArm = signalArg && VALID_SIGNALS.includes(signalArg) ? signalArg : null;
        if (signalArg && !signalToArm) {
          if (csvPairIndex != null) failedPairs.add(csvPairIndex);
          return { index: i, command, pair: pairIndex, csvPairIndex, success: false, error: `Invalid signal: ${signalArg}` };
        }
        if (!pair.executor?.armSignal) {
          if (csvPairIndex != null) failedPairs.add(csvPairIndex);
          return { index: i, command, pair: pairIndex, csvPairIndex, success: false, error: 'Executor does not support armSignal' };
        }

        // Signal arm: single attempt, no retry
        const pairChain = pair.chain ?? '';
        const timeoutMs = (pairChain === 'base' || pairChain === 'arbitrum') ? CMD_TIMEOUT_BASE_MS : CMD_TIMEOUT_MAINNET_MS;
        try {
          const result = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              pair.executor.removeListener('armedSignalComplete', onComplete);
              reject(new Error(`Timed out after ${timeoutMs / 1000}s`));
            }, timeoutMs);
            const onComplete = (res) => { clearTimeout(timer); resolve(res); };
            pair.executor.once('armedSignalComplete', onComplete);
            pair.executor.armSignal(signalToArm);
            print(`[CommandFile] [${ts()}] Armed${signalToArm ? ` signal: ${signalToArm}` : ' for computed signal'} — waiting for next block...`);
          });
          const txConfirmed = result != null && result.successfulTxHashes?.length > 0;
          return {
            index: i, command, pair: pairIndex, label: pair.label, csvPairIndex,
            success: result != null, action: result?.action ?? null, position: result?.position ?? null,
            txConfirmed, txHashes: result?.successfulTxHashes ?? [],
            error: result == null ? 'Pipeline returned no result' : null,
          };
        } catch (err) {
          if (csvPairIndex != null) failedPairs.add(csvPairIndex);
          console.error(`[CommandFile] [${ts()}] Command ${i} failed: ${err.message}`);
          return { index: i, command, pair: pairIndex, label: pair.label, csvPairIndex, success: false, error: err.message, txConfirmed: false, txFailed: true };
        }
      }

      // signal inject <BPS>
      const injectParts = command.split(/\s+/);
      const bpsArg = injectParts[2];
      const bpsDiff = Number(bpsArg);
      if (!Number.isFinite(bpsDiff)) {
        if (csvPairIndex != null) failedPairs.add(csvPairIndex);
        return { index: i, command, pair: pairIndex, csvPairIndex, success: false, error: `Invalid BPS value: ${bpsArg}` };
      }
      if (!pair.executor?.injectSignal) {
        if (csvPairIndex != null) failedPairs.add(csvPairIndex);
        return { index: i, command, pair: pairIndex, csvPairIndex, success: false, error: 'Executor does not support injectSignal' };
      }

      // DC pairs: arm + wait for block trigger (two-phase)
      if (pair.mode === 'dataCollection') {
        const sign = bpsDiff >= 0 ? '+' : '';
        const info = pair.executor.injectSignal(bpsDiff, { armOnly: true });
        if (!info) {
          print(`[CommandFile] [${i + 1}/${totalCount}] [${ts()}] pair=${pairIndex} DC inject ${sign}${bpsDiff} BPS — insufficient data, skipping`);
          return {
            index: i, command, pair: pairIndex, label: pair.label,
            csvPairIndex,
            success: false, action: null,
            error: 'Insufficient data for DC signal injection',
          };
        }
        print(`[CommandFile] [${i + 1}/${totalCount}] [${ts()}] pair=${pairIndex} Armed DC inject ${sign}${bpsDiff} BPS — expected: ${info.expectedSignal}, waiting for block trigger...`);
        const pairChainDC = pair.chain ?? '';
        const blocksToWait = (pairChainDC === 'base' || pairChainDC === 'arbitrum') ? 3 : 2;
        const dcTimeoutMs = CMD_TIMEOUT_DC_MS + blocksToWait * 15000;
        await _waitForBlocks(pair.executor, blocksToWait, dcTimeoutMs);
        return {
          index: i, command, pair: pairIndex, label: pair.label,
          csvPairIndex,
          success: true, action: info.expectedSignal, error: null,
        };
      }

      // Trade inject: retry loop
      const pairChain = pair.chain ?? '';
      const timeoutMs = (pairChain === 'base' || pairChain === 'arbitrum') ? CMD_TIMEOUT_BASE_MS : CMD_TIMEOUT_MAINNET_MS;
      const maxAttempts = 1 + TRADE_CMD_MAX_RETRIES;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const tradeInfo = pair.executor.injectSignal(bpsDiff);
        if (!tradeInfo) {
          const sign = bpsDiff >= 0 ? '+' : '';
          print(`[CommandFile] [${ts()}] pair=${pairIndex} inject ${sign}${bpsDiff} BPS — insufficient data, skipping`);
          if (csvPairIndex != null) failedPairs.add(csvPairIndex);
          return {
            index: i, command, pair: pairIndex, label: pair.label,
            csvPairIndex,
            success: false, action: null, position: null,
            error: 'Insufficient data for signal injection',
          };
        }
        const retryLabel = attempt > 1 ? ` (retry ${attempt - 1}/${TRADE_CMD_MAX_RETRIES})` : '';

        try {
          const result = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              pair.executor.removeListener('injectedSignalComplete', onComplete);
              reject(new Error(`Timed out after ${timeoutMs / 1000}s`));
            }, timeoutMs);
            const onComplete = (res) => { clearTimeout(timer); resolve(res); };
            pair.executor.once('injectedSignalComplete', onComplete);
            const sign = bpsDiff >= 0 ? '+' : '';
            print(`[CommandFile] [${ts()}] Injected ${sign}${bpsDiff} BPS — expected signal: ${tradeInfo.expectedSignal}, waiting for next block...${retryLabel}`);
          });

          const txConfirmed = result != null && result.successfulTxHashes.length > 0;
          if (result == null) {
            print(`[CommandFile] [${ts()}] Command ${i} pipeline completed with no result (quote rejection or no signal)${retryLabel}`);
            if (attempt < maxAttempts) {
              print(`[CommandFile] [${ts()}] Retrying command ${i}...`);
              continue;
            }
          } else if (!txConfirmed && result.action && result.action !== 'NO_ACTION' && attempt < maxAttempts) {
            print(`[CommandFile] [${ts()}] Action ${result.action} but no TX confirmed for command ${i}, retrying...`);
            continue;
          }
          return {
            index: i, command, pair: pairIndex, label: pair.label,
            csvPairIndex,
            success: result != null,
            action: result?.action ?? null,
            position: result?.position ?? null,
            txConfirmed,
            txHashes: result?.successfulTxHashes ?? [],
            error: result == null ? 'Pipeline returned no result' : null,
            attempts: attempt,
          };
        } catch (err) {
          console.error(`[CommandFile] [${ts()}] Command ${i} failed: ${err.message}${retryLabel}`);
          if (attempt < maxAttempts) {
            print(`[CommandFile] [${ts()}] Retrying command ${i}...`);
            continue;
          }
          if (csvPairIndex != null) failedPairs.add(csvPairIndex);
          return {
            index: i, command, pair: pairIndex, label: pair.label,
            csvPairIndex,
            success: false, error: err.message,
            txConfirmed: false, txFailed: true,
            attempts: attempt,
          };
        }
      }
    } else {
      // Non-signal command handling — classify by safety for parallel execution
      const cmdParts = command.split(/\s+/);
      const cmdName = cmdParts[0].toLowerCase();

      // Pair-targeted commands: handle directly without this.activePairIndex
      if (cmdName === 'pause' || cmdName === 'p') {
        if (pair.executor?.pause) pair.executor.pause();
        const modeLabel = pair.mode === 'dataCollection' ? 'DC ' : '';
        print(`[CommandFile] [${ts()}] Paused ${modeLabel}pair ${pairIndex} (${pair.label})`);
        if (pair.logStream) writeToStream(pair.logStream, `[Pair ${pairIndex}]`, '[REPL] Paused');
        return { index: i, command, pair: pairIndex, csvPairIndex, success: true };
      }
      if (cmdName === 'resume' || cmdName === 'r') {
        if (pair.executor?.resume) pair.executor.resume();
        const modeLabel = pair.mode === 'dataCollection' ? 'DC ' : '';
        print(`[CommandFile] [${ts()}] Resumed ${modeLabel}pair ${pairIndex} (${pair.label})`);
        if (pair.logStream) writeToStream(pair.logStream, `[Pair ${pairIndex}]`, '[REPL] Resumed');
        return { index: i, command, pair: pairIndex, csvPairIndex, success: true };
      }

      // Safe non-pair commands (don't read this.activePairIndex)
      if (SAFE_COMMANDS.has(cmdName)) {
        try {
          await this.handleCommand(command);
          return { index: i, command, pair: pairIndex, csvPairIndex, success: true };
        } catch (err) {
          console.error(`[CommandFile] [${ts()}] Command ${i} failed: ${err.message}`);
          return { index: i, command, pair: pairIndex, csvPairIndex, success: false, error: err.message };
        }
      }

      // ip (read-only forms only: no args or 'stats')
      if (cmdName === 'ip') {
        const ipSub = cmdParts[1]?.toLowerCase();
        if (!ipSub || ipSub === 'stats') {
          try {
            await this.handleCommand(command);
            return { index: i, command, pair: pairIndex, csvPairIndex, success: true };
          } catch (err) {
            console.error(`[CommandFile] [${ts()}] Command ${i} failed: ${err.message}`);
            return { index: i, command, pair: pairIndex, csvPairIndex, success: false, error: err.message };
          }
        }
      }

      // All other commands rejected in parallel mode
      return { index: i, command, pair: pairIndex, csvPairIndex, success: false, error: 'Command not supported in parallel command-file mode' };
    }
  }

  /**
   * Execute a JSON command file for automated test runs.
   *
   * Commands are grouped by (chain, walletIndex) and executed in parallel across groups.
   * Commands within the same group remain serial to preserve nonce ordering.
   * Results are collected in original JSON order regardless of execution order.
   *
   * @param {string} filePath - Path to JSON command file
   * @param {string} [runDir] - Run directory for writing the test report
   * @param {Object} [filters] - Optional filters to restrict which commands run
   * @param {string} [filters.chain] - Only run commands for pairs on this chain
   * @param {number} [filters.walletIndex] - Only run commands for pairs with this wallet index
   */
  async executeCommandFile(filePath, runDir, filters = {}, csvToReplIndex = null) {
    this.commandFileMode = true;

    let commands;
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      commands = JSON.parse(raw);
    } catch (err) {
      console.error(`[CommandFile] Failed to read command file ${filePath}: ${err.message}`);
      process.exit(1);
    }

    if (!Array.isArray(commands) || commands.length === 0) {
      console.error('[CommandFile] Command file must be a non-empty JSON array');
      process.exit(1);
    }

    print(`\n[CommandFile] Executing ${commands.length} command(s) from ${path.basename(filePath)}`);

    const startedAt = new Date().toISOString();

    // Count expected signal inject commands per CSV pair (excluding skip=true)
    const expectedInjects = new Map();
    for (const entry of commands) {
      const cmd = typeof entry.command === 'string' ? entry.command.toLowerCase() : '';
      if (entry.pair != null && cmd.startsWith('signal inject') && !entry.skip) {
        expectedInjects.set(entry.pair, (expectedInjects.get(entry.pair) ?? 0) + 1);
      }
    }
    const pairModeMap = new Map();
    const pairLabelMap = new Map();

    // --- Pre-processing phase: resolve pairs and group by (chain, walletIndex) ---
    const results = new Array(commands.length); // pre-allocated, indexed by original position
    const groupMap = new Map(); // groupKey → [{ originalIndex, entry, pair, pairIndex, csvPairIndex }]

    for (let i = 0; i < commands.length; i++) {
      const entry = commands[i];
      const { pair: csvPairIndex, command, skip } = entry;

      // Comment-only entries (no pair, no command — just _comment metadata)
      if (csvPairIndex == null && !command) {
        results[i] = { index: i, skipped: true, reason: 'comment-only' };
        continue;
      }

      // Translate CSV row index to REPL pair index (handles failed pair gaps)
      let pairIndex = csvPairIndex;
      if (csvPairIndex != null && csvToReplIndex) {
        const mapped = csvToReplIndex.get(csvPairIndex);
        if (mapped == null) {
          print(`[CommandFile] [${i + 1}/${commands.length}] SKIPPED: pair ${csvPairIndex} failed to initialize`);
          results[i] = { index: i, command, pair: csvPairIndex, skipped: true, reason: 'pair failed to initialize' };
          continue;
        }
        pairIndex = mapped;
      }

      // Skip entries marked with "skip": true (allows commenting out commands in JSON)
      if (skip) {
        print(`[CommandFile] [${i + 1}/${commands.length}] SKIPPED: ${command} (${entry._comment ?? 'skip=true'})`);
        results[i] = { index: i, command, skipped: true };
        continue;
      }

      // Apply pair index filter (uses CSV pair index, before REPL mapping)
      if (filters.pairIndices && csvPairIndex != null && !filters.pairIndices.has(csvPairIndex)) {
        print(`[CommandFile] [${i + 1}/${commands.length}] FILTERED: pair=${csvPairIndex} (not in --command-pairs)`);
        results[i] = { index: i, command, pair: csvPairIndex, skipped: true, reason: 'pair filter' };
        continue;
      }

      // Apply chain/wallet filters if specified
      if (pairIndex != null && (filters.chain || filters.walletIndex != null)) {
        const pairData = this.pairs[pairIndex];
        if (pairData) {
          const pairChain = pairData.chain ?? pairData.executor?.config?.chain ?? null;
          const pairWallet = pairData.walletIndex;
          if (filters.chain && pairChain !== filters.chain) {
            print(`[CommandFile] [${i + 1}/${commands.length}] FILTERED: pair=${pairIndex} (chain=${pairChain}, want ${filters.chain})`);
            results[i] = { index: i, command, pair: pairIndex, skipped: true, reason: `chain filter: ${filters.chain}` };
            continue;
          }
          if (filters.walletIndex != null && pairWallet !== filters.walletIndex) {
            print(`[CommandFile] [${i + 1}/${commands.length}] FILTERED: pair=${pairIndex} (wallet=${pairWallet}, want ${filters.walletIndex})`);
            results[i] = { index: i, command, pair: pairIndex, skipped: true, reason: `wallet filter: ${filters.walletIndex}` };
            continue;
          }
        }
      }

      if (command == null || typeof command !== 'string') {
        console.error(`[CommandFile] Command ${i}: missing or invalid "command" field`);
        results[i] = { index: i, command: String(command), success: false, error: 'Invalid command field' };
        continue;
      }

      // Resolve pair object
      const pair = pairIndex != null ? this.pairs[pairIndex] : null;
      if (!pair) {
        console.error(`[CommandFile] Command ${i}: no pair resolved (pairIndex=${pairIndex})`);
        results[i] = { index: i, command, success: false, error: 'No pair resolved' };
        continue;
      }

      if (csvPairIndex != null && !pairModeMap.has(csvPairIndex)) {
        pairModeMap.set(csvPairIndex, pair.mode ?? 'trade');
        pairLabelMap.set(csvPairIndex, pair.label ?? `pair_${csvPairIndex}`);
      }

      // Compute group key and add to group
      const groupKey = `${pair.chain}|${pair.walletIndex}`;
      if (!groupMap.has(groupKey)) groupMap.set(groupKey, []);
      groupMap.get(groupKey).push({ originalIndex: i, entry, pair, pairIndex, csvPairIndex });
    }

    // --- Parallel group execution ---
    print(`[CommandFile] Groups: ${groupMap.size} (${[...groupMap.keys()].join(', ')})`);

    const groupFailedPairsList = [];
    const groupPromises = [];
    for (const [, groupCommands] of groupMap) {
      const groupFailedPairs = new Set();
      groupFailedPairsList.push(groupFailedPairs);
      const groupPromise = (async () => {
        for (const cmd of groupCommands) {
          try {
            const result = await this._executeOneCommand(
              cmd.entry, cmd.originalIndex, commands.length,
              cmd.pair, cmd.pairIndex, cmd.csvPairIndex,
              groupFailedPairs,
            );
            results[cmd.originalIndex] = result;
          } catch (err) {
            console.error(`[CommandFile] Unexpected error in command ${cmd.originalIndex}: ${err.message}`);
            results[cmd.originalIndex] = { index: cmd.originalIndex, command: cmd.entry.command, pair: cmd.pairIndex, success: false, error: err.message };
          }
        }
      })();
      groupPromises.push(groupPromise);
    }
    await Promise.all(groupPromises);

    // Merge per-group failedPairs for the report
    const failedPairs = new Set();
    for (const gfp of groupFailedPairsList) {
      for (const p of gfp) failedPairs.add(p);
    }

    // --- Build per-pair stats ---
    const denseResults = results.filter(r => r != null);
    const pairAborted = denseResults.filter(r => r.skipped && r.reason?.includes('aborted after earlier failure')).length;

    const pairStats = {};
    for (const [csvPairIdx, count] of expectedInjects) {
      pairStats[csvPairIdx] = {
        label: pairLabelMap.get(csvPairIdx) ?? `pair_${csvPairIdx}`,
        mode: pairModeMap.get(csvPairIdx) ?? 'trade',
        commands: count,
        succeeded: 0,
        failed: 0,
        txConfirmed: 0,
        txFailed: 0,
      };
    }

    for (const r of denseResults) {
      const rCmd = typeof r.command === 'string' ? r.command.toLowerCase() : '';
      if (!rCmd.startsWith('signal inject')) continue;
      if (r.skipped) continue;
      const pid = r.csvPairIndex ?? r.pair;
      if (pid == null || !pairStats[pid]) continue;
      const ps = pairStats[pid];
      if (r.success) ps.succeeded++;
      else ps.failed++;
      if (r.txConfirmed) ps.txConfirmed++;
      if (r.txFailed) ps.txFailed++;
    }

    const pairsWithIncompleteTrading = [];
    for (const [pidStr, ps] of Object.entries(pairStats)) {
      const pid = Number(pidStr);
      if (ps.mode === 'dataCollection') {
        ps.pairResult = 'exempt';
      } else if (ps.txConfirmed >= ps.commands) {
        ps.pairResult = 'complete';
      } else {
        ps.pairResult = 'incomplete';
        pairsWithIncompleteTrading.push(pid);
      }
    }

    const totalTxConfirmed = Object.values(pairStats).reduce((s, ps) => s + ps.txConfirmed, 0);
    const totalTxFailed = Object.values(pairStats).reduce((s, ps) => s + ps.txFailed, 0);

    // --- Write test report ---
    const report = {
      commandFile: path.basename(filePath),
      startedAt,
      completedAt: new Date().toISOString(),
      totalCommands: commands.length,
      skipped: denseResults.filter(r => r.skipped).length,
      pairAborted,
      succeeded: denseResults.filter(r => !r.skipped && r.success).length,
      failed: denseResults.filter(r => !r.skipped && !r.success).length,
      failedPairs: [...failedPairs],
      pairStats,
      summary: {
        totalTxConfirmed,
        totalTxFailed,
        pairsWithIncompleteTrading,
      },
      results: denseResults,
    };

    const reportDir = runDir ?? process.cwd();
    const reportPath = path.join(reportDir, '_test_report.json');
    try {
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
      print(`\n[CommandFile] Report written to ${reportPath}`);
    } catch (err) {
      console.error(`[CommandFile] Failed to write report: ${err.message}`);
    }

    // Summary
    const abortedMsg = pairAborted > 0 ? `, ${pairAborted} pair-aborted` : '';
    print(`\n[CommandFile] Done: ${report.succeeded}/${report.totalCommands} succeeded, ${report.failed} failed${abortedMsg}`);
    print(`[CommandFile] TX summary: ${totalTxConfirmed} confirmed, ${totalTxFailed} failed`);

    if (pairsWithIncompleteTrading.length > 0) {
      print(`[CommandFile] Pairs with incomplete trading: ${pairsWithIncompleteTrading.join(', ')}`);
    }
    if (report.failed > 0 && pairsWithIncompleteTrading.length === 0) {
      console.warn(`[CommandFile] WARNING: ${report.failed} command(s) failed, but all trade pairs completed`);
    }
    if (report.failed > 0) {
      print('[CommandFile] Failed commands:');
      for (const r of denseResults.filter(r => !r.skipped && !r.success)) {
        print(`  [${r.index}] "${r.command}" — ${r.error}`);
      }
    }
    if (failedPairs.size > 0) {
      print(`[CommandFile] Pairs with failures (remaining commands skipped): ${[...failedPairs].join(', ')}`);
    }

    // Exit with appropriate code via shutdown (flushes loggers, stops WS, then exits)
    const exitCode = pairsWithIncompleteTrading.length > 0 ? 1 : 0;
    this.onStop(exitCode);
  }

  /**
   * Stop the REPL terminal.
   */
  stop() {
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    this.started = false;
  }

  /**
   * Handle ip command and subcommands.
   */
  handleIp(args) {
    const sub = args[0]?.toLowerCase();

    if (!sub) {
      // Show pool status and per-pair assignments
      const status = getPoolStatus();
      if (status.pool.length === 0) {
        print('[REPL] IP pool not configured (QUOTE_FLOATING_IPS not set)');
        return;
      }
      print(`\nPool: ${status.pool.map(e => `[${e.index}] ${e.ip}`).join('  ')}`);
      for (let i = 0; i < this.pairs.length; i++) {
        const pair = this.pairs[i];
        const binding = status.bindings.find(b => b.pairIndex === i);
        const mode = binding
          ? (binding.indices.length === 1 ? 'fixed' : 'round-robin')
          : 'all';
        const indices = binding ? `[${binding.indices.join(',')}]` : '[all]';
        print(`  Pair ${i} (${pair.label}, ${pair.mode}): indices=${indices} (${mode})`);
      }
      print('');
      return;
    }

    switch (sub) {
      case 'add': {
        const ip = args[1];
        if (!ip) { print('[REPL] Usage: ip add <ip>'); return; }
        addIp(ip).then(idx => print(`[REPL] Added IP ${ip} at index ${idx}`)).catch(e => print(`[REPL] Failed to add IP ${ip}: ${e.message}`));
        break;
      }
      case 'remove': {
        const ip = args[1];
        if (!ip) { print('[REPL] Usage: ip remove <ip>'); return; }
        if (removeIp(ip)) {
          print(`[REPL] Removed IP ${ip}`);
        } else {
          print(`[REPL] IP ${ip} not found in pool`);
        }
        break;
      }
      case 'swap': {
        const idx = parseInt(args[1], 10);
        const newIp = args[2];
        if (!Number.isFinite(idx) || !newIp) { print('[REPL] Usage: ip swap <index> <newIp>'); return; }
        if (swapIp(idx, newIp)) {
          print(`[REPL] Swapped index ${idx} to ${newIp}`);
        } else {
          print(`[REPL] Invalid index ${idx}`);
        }
        break;
      }
      case 'assign': {
        const pairArg = args[1];
        const indicesArg = args[2];
        if (!pairArg || !indicesArg) { print('[REPL] Usage: ip assign <pair> <indices>  (e.g., ip assign 2 1,2,3 or ip assign pair2 1,2,3)'); return; }
        const pairIdx = parseInt(pairArg.replace(/^pair/i, ''), 10);
        if (!Number.isFinite(pairIdx) || pairIdx < 0 || pairIdx >= this.pairs.length) {
          print(`[REPL] Invalid pair: ${pairArg}`);
          return;
        }
        const indices = indicesArg.split(',').map(s => parseInt(s.trim(), 10)).filter(Number.isFinite);
        setPairBinding(pairIdx, indices);
        print(`[REPL] Pair ${pairIdx} assigned to indices [${indices.join(',')}]`);
        break;
      }
      case 'unassign': {
        const pairArg = args[1];
        if (!pairArg) { print('[REPL] Usage: ip unassign <pair>'); return; }
        const pairIdx = parseInt(pairArg.replace(/^pair/i, ''), 10);
        if (!Number.isFinite(pairIdx) || pairIdx < 0 || pairIdx >= this.pairs.length) {
          print(`[REPL] Invalid pair: ${pairArg}`);
          return;
        }
        setPairBinding(pairIdx, []);
        print(`[REPL] Pair ${pairIdx} unassigned (using full pool)`);
        break;
      }
      case 'stats': {
        const ipStats = getIpStats();
        if (ipStats.length === 0) {
          print('[REPL] No IP stats recorded yet');
          return;
        }
        print(`\n${'IP'.padEnd(18)} ${'Idx'.padStart(4)} ${'Adapter'.padEnd(12)} ${'All'.padStart(6)} ${'OK'.padStart(6)} ${'Fail'.padStart(6)} ${'Rate'.padStart(7)}   ${'24h'.padStart(6)} ${'OK'.padStart(6)} ${'Fail'.padStart(6)} ${'Rate'.padStart(7)}`);
        print('─'.repeat(100));
        for (const entry of ipStats) {
          const idxStr = entry.index >= 0 ? String(entry.index) : '-';
          if (entry.adapters.length === 0) {
            print(`  ${entry.ip.padEnd(16)} ${idxStr.padStart(4)}   (no data)`);
            continue;
          }
          for (let j = 0; j < entry.adapters.length; j++) {
            const a = entry.adapters[j];
            const ipCol = j === 0 ? entry.ip.padEnd(16) : ''.padEnd(16);
            const idxCol = j === 0 ? idxStr.padStart(4) : ''.padStart(4);
            const rateStr = (a.rate * 100).toFixed(1) + '%';
            const rate24Str = (a.last24h.rate * 100).toFixed(1) + '%';
            print(`  ${ipCol} ${idxCol} ${a.adapter.padEnd(12)} ${String(a.total).padStart(6)} ${String(a.success).padStart(6)} ${String(a.fail).padStart(6)} ${rateStr.padStart(7)}   ${String(a.last24h.total).padStart(6)} ${String(a.last24h.success).padStart(6)} ${String(a.last24h.fail).padStart(6)} ${rate24Str.padStart(7)}`);
          }
        }
        print('');
        break;
      }
      default:
        print(`[REPL] Unknown ip subcommand: ${sub}`);
        print('  Usage: ip                    - Show pool and pair assignments');
        print('         ip add <ip>           - Add IP to pool');
        print('         ip remove <ip>        - Remove IP from pool');
        print('         ip swap <idx> <ip>    - Replace IP at index');
        print('         ip assign <pair> <indices> - Set pair IP rotation (e.g., ip assign 2 1,2,3)');
        print('         ip unassign <pair>    - Return pair to full-pool round-robin');
        print('         ip stats             - Show success/failure rates by IP and adapter');
    }
  }
}
