import "dotenv/config";
import { ethers } from "ethers";
import path from "path";
import fs from "fs";
import os from "os";
import { fetchHistorical, fetchHistoricalByBlock } from "./services/fetchHistorical.js";
import { fetchHistoricalLido } from "./services/fetchHistoricalLido.js";
import { subscribeSwaps  } from "./services/subscribeSwap.js";
import { subscribeBlocks } from "./services/subscribeBlocks.js";
import { Executor       } from "./services/executor.js";
import { DataStore      } from "./services/dataStore.js";
import { CleanDataManager } from "./services/cleanDataManager.js";
import { LidoFetcher    } from "./services/lidoFetcher.js";
import { MinuteBinStrategy } from "./services/strategies/aggregation/MinuteBinStrategy.js";
import { BlockLastPriceStrategy } from "./services/strategies/aggregation/BlockLastPriceStrategy.js";
import { executeMeanRevertSignal } from "./services/meanRevertSignal.js";
import { rpcUrl, erc20Abi, aavePoolProxyImplAbi } from "./config/rpcConfig.js";
import { wsUrl } from "./config/websocketConfig.js";
import { uniswapSubgraphUrl } from "./config/historicalConfig.js";
import { address } from "./config/addressConfig.js";
import { initializeTokenContracts } from "./config/tokenConfig.js";
import { approvalAddress as kyberApprovalAddress } from "./aggregator/adapters/kyberswap.js";
import { JsonRpcProvider, Wallet, Contract, MaxUint256 } from 'ethers';
import { wrapProviderSend } from './services/rateLimiter.js';
import { retry } from './services/retry.js';
import { initRateLimiter } from './services/rateLimiter.js';
import { LendingProviderManager } from "./leverage/providers.js";
import { installConsoleIntercept, runWithLoggerContext, createFileStream } from './services/logger.js';
import { parseWalletsFromEnv } from './services/wallets.js';
import { poolAbi } from './config/websocketConfig.js';
import { checkPosition, checkWalletPosition } from "./services/utils.js";
import { TokenPair } from "./config/tokenPair.js";
import { checkFlashLoanLiquidityForToken, useFlashLoan, FlashLoanExecutor } from "./leverage/flashLoan/index.js";

// Format program start timestamp for outermost folder: YYYYMMDD_HHMMSS
function formatStartTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const yyyy = d.getFullYear();
  const mm = pad(d.getMonth() + 1);
  const dd = pad(d.getDate());
  const hh = pad(d.getHours());
  const mi = pad(d.getMinutes());
  const ss = pad(d.getSeconds());
  return `${yyyy}${mm}${dd}_${hh}${mi}${ss}`;
}

// ---- Required keys and CSV header mapping ----
const REQUIRED_KEYS = [
  'chain','token0','token1','poolAddress','timeWindowDays','highPercentile','lowPercentile','binSize','walletIndex',
  'requireLido','safetyMarginPercent','roundingMarginPercent','targetNumTrades','approveToken','rollingRateLimitPeriodSec','rollingRateLimitNumRequest','logFile','flashLoan'
];

// Valid flash loan options
const VALID_FLASH_LOAN_OPTIONS = ['token0', 'token1', 'both', 'none'];

// Valid slippage method options
const VALID_SLIPPAGE_METHODS = ['adaptive', 'targetBps'];

// Valid strategy type options
const VALID_STRATEGY_TYPES = ['minuteBin', 'blockLastPrice'];

// ---- CSV utilities / parsers ----
function parseBool(value, fieldName) {
  const v = String(value).trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  console.error(`[Main] ${fieldName} must be either true or false (got: ${value})`);
  process.exit(1);
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') { cur += '"'; i++; } else { inQuotes = false; }
      } else { cur += ch; }
    } else {
      if (ch === ',') { out.push(cur); cur = ''; }
      else if (ch === '"') { inQuotes = true; }
      else { cur += ch; }
    }
  }
  out.push(cur);
  return out.map(s => s.trim());
}

// Convert CSV file into the provided config arrays (parse only; validation is in parseValidateArgs)
function csvToConfig(config, csvPath) {
  const full = path.resolve(process.cwd(), csvPath || 'config.csv');
  if (!fs.existsSync(full)) {
    console.error(`[Main] --config-csv enabled but file not found: ${full}`);
    process.exit(1);
  }
  const content = fs.readFileSync(full, 'utf8');
  const lines = content.split(/\r?\n/).filter(l => l.trim() !== '');
  if (lines.length === 0) { console.error('[Main] config.csv is empty'); process.exit(1); }
  const header = parseCsvLine(lines[0]).map(h => h.trim());
  const rows = lines.slice(1).map(parseCsvLine);
  // Normalize row widths
  const width = header.length;
  for (const r of rows) { if (r.length !== width) { console.error('[Main] config.csv rows must match header width'); process.exit(1); } }

  // Supported columns map to CLI names
  const colIdx = Object.fromEntries(header.map((h, i) => [h, i]));
  function col(name) {
    const idx = (colIdx[name] ?? -1);
    if (idx === -1) {
      console.error(`[Main] config.csv missing required column: ${name}`);
      process.exit(1);
    }
    return idx;
  }

  // push directly into provided config arrays (mirrors CLI route)
  for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
    const r = rows[rowIdx];
    config.chain.push(r[col('chain')]);
    config.token0.push(r[col('token0')]);
    config.token1.push(r[col('token1')]);
    config.poolAddress.push(r[col('poolAddress')]);
    config.timeWindowDays.push(Number(r[col('timeWindowDays')]));
    config.highPercentile.push(Number(r[col('highPercentile')]));
    config.lowPercentile.push(Number(r[col('lowPercentile')]));
    config.binSize.push(Number(r[col('binSize')]));
    config.walletIndex.push(Number(r[col('walletIndex')]));
    try { config.requireLido.push(parseBool(r[col('requireLido')], 'requireLido')); } catch { console.error(`[Main] Invalid boolean at row ${rowIdx + 2} for require-lido`); process.exit(1); }
    config.safetyMarginPercent.push(Number(r[col('safetyMarginPercent')]));
    config.roundingMarginPercent.push(Number(r[col('roundingMarginPercent')]));
    config.targetNumTrades.push(Number(r[col('targetNumTrades')]));
    try { config.approveToken.push(parseBool(r[col('approveToken')], 'approveToken')); } catch { console.error(`[Main] Invalid boolean at row ${rowIdx + 2} for approve-token`); process.exit(1); }
    config.rollingRateLimitPeriodSec.push(Number(r[col('rollingRateLimitPeriodSec')]));
    config.rollingRateLimitNumRequest.push(Number(r[col('rollingRateLimitNumRequest')]));
    try { config.logFile.push(parseBool(r[col('logFile')], 'logFile')); } catch { console.error(`[Main] Invalid boolean at row ${rowIdx + 2} for log-file`); process.exit(1); }
    // Parse flashLoan (token0/token1/both/none)
    const rawFlashLoan = r[col('flashLoan')];
    if (rawFlashLoan == null) {
      console.error(`[Main] Missing flashLoan at row ${rowIdx + 2}: must be token0/token1/both/none`);
      process.exit(1);
    }
    const flashLoanVal = rawFlashLoan.toLowerCase().trim();
    if (!VALID_FLASH_LOAN_OPTIONS.includes(flashLoanVal)) {
      console.error(`[Main] Invalid flashLoan '${flashLoanVal}' at row ${rowIdx + 2}: must be token0/token1/both/none`);
      process.exit(1);
    }
    config.flashLoan.push(flashLoanVal);

    // Parse slippageMethod (optional - defaults to 'adaptive')
    const slippageMethodCol = colIdx['slippageMethod'];
    if (slippageMethodCol !== undefined && slippageMethodCol !== -1) {
      const rawSlippageMethod = r[slippageMethodCol]?.toLowerCase().trim() || 'adaptive';
      if (!VALID_SLIPPAGE_METHODS.includes(rawSlippageMethod)) {
        console.error(`[Main] Invalid slippageMethod '${rawSlippageMethod}' at row ${rowIdx + 2}: must be adaptive/targetBps`);
        process.exit(1);
      }
      config.slippageMethod.push(rawSlippageMethod);
    } else {
      config.slippageMethod.push('adaptive');
    }

    // Parse signalBps (optional - required only for targetBps mode)
    const signalBpsCol = colIdx['signalBps'];
    if (signalBpsCol !== undefined && signalBpsCol !== -1) {
      const rawSignalBps = r[signalBpsCol]?.trim();
      config.signalBps.push(rawSignalBps ? Number(rawSignalBps) : null);
    } else {
      config.signalBps.push(null);
    }

    // Parse executionFloorBps (optional - required only for targetBps mode)
    const executionFloorBpsCol = colIdx['executionFloorBps'];
    if (executionFloorBpsCol !== undefined && executionFloorBpsCol !== -1) {
      const rawExecutionFloorBps = r[executionFloorBpsCol]?.trim();
      config.executionFloorBps.push(rawExecutionFloorBps ? Number(rawExecutionFloorBps) : null);
    } else {
      config.executionFloorBps.push(null);
    }

    // Parse strategyType (optional - defaults to 'minuteBin')
    const strategyTypeCol = colIdx['strategyType'];
    if (strategyTypeCol !== undefined && strategyTypeCol !== -1) {
      const rawStrategyType = r[strategyTypeCol]?.toLowerCase().trim() || 'minuteBin';
      if (!VALID_STRATEGY_TYPES.includes(rawStrategyType)) {
        console.error(`[Main] Invalid strategyType '${rawStrategyType}' at row ${rowIdx + 2}: must be minuteBin/blockLastPrice`);
        process.exit(1);
      }
      config.strategyType.push(rawStrategyType);
    } else {
      config.strategyType.push('minuteBin');
    }

    // Parse windowBlocks (optional - required only for blockLastPrice strategy)
    const windowBlocksCol = colIdx['windowBlocks'];
    if (windowBlocksCol !== undefined && windowBlocksCol !== -1) {
      const rawWindowBlocks = r[windowBlocksCol]?.trim();
      config.windowBlocks.push(rawWindowBlocks ? Number(rawWindowBlocks) : null);
    } else {
      config.windowBlocks.push(null);
    }
  }
}

// Convert config arrays to CSV string
function configToCsv(resolved) {
  const header = REQUIRED_KEYS;
  const lines = [header.join(',')];
  const n = resolved.chain.length;
  for (let i = 0; i < n; i++) {
    const row = REQUIRED_KEYS.map(k => String(resolved[k][i]));
    lines.push(row.join(','));
  }
  return lines.join(os.EOL) + os.EOL;
}

async function assertPoolTokenOrdering(cfg, pairIndex) {
  const provider = cfg.signer?.provider;
  if (!provider) throw new Error('Signer provider not initialized');
  
  const pool = new Contract(cfg.poolAddress, poolAbi, provider);
  const poolToken0 = await retry(() => pool.token0(), {
    onRetry: (err, attempt) => console.error(`[Pair ${pairIndex}] [Main] pool.token0 retry ${attempt}:`, err?.message || err)
  });
  const poolToken1 = await retry(() => pool.token1(), {
    onRetry: (err, attempt) => console.error(`[Pair ${pairIndex}] [Main] pool.token1 retry ${attempt}:`, err?.message || err)
  });

  const configuredToken0 = ethers.getAddress(cfg.token0);
  const configuredToken1 = ethers.getAddress(cfg.token1);
  const onChainToken0 = ethers.getAddress(poolToken0);
  const onChainToken1 = ethers.getAddress(poolToken1);
  if (configuredToken0 !== onChainToken0 || configuredToken1 !== onChainToken1) {
    throw new Error(
      `Configured tokens (${configuredToken0}, ${configuredToken1}) do not match pool tokens (${onChainToken0}, ${onChainToken1})`
    );
  }
  console.log(`[Pair ${pairIndex}] [Main] Pool token ordering verified.`);
}

// where we persist our history
const LIDO_FILE = process.env.LIDO_FILE || path.join(__dirname, "lidoHistory.ndjson");

// CLI argument parsing
function parseValidateArgs() {
  const args = process.argv.slice(2);
  const config = {
    chain: [], token0: [], token1: [], poolAddress: [],
    timeWindowDays: [], highPercentile: [], lowPercentile: [], binSize: [], walletIndex: [],
    requireLido: [], safetyMarginPercent: [], roundingMarginPercent: [], targetNumTrades: [],
    approveToken: [], rollingRateLimitPeriodSec: [], rollingRateLimitNumRequest: [], logFile: [],
    flashLoan: [],
    // Slippage configuration (optional - defaults to adaptive mode)
    slippageMethod: [], signalBps: [], executionFloorBps: [],
    // Strategy configuration (optional - defaults to minuteBin)
    strategyType: [], windowBlocks: [],
    // read config from CSV file (global)
    configCsv: false,
    configCsvPath: 'config.csv',
    // derived values
    provider: [], wallet: [],
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--config-csv':
        config.configCsv = true;
        // Optional custom path: --config-csv <path>
        if (args[i + 1] && !args[i + 1].startsWith('--')) { config.configCsvPath = args[++i]; }
        break;
      case '--chain':
        config.chain.push(args[++i]);
        break;
      case '--token0':
        config.token0.push(args[++i]);
        break;
      case '--token1':
        config.token1.push(args[++i]);
        break;
      case '--require-lido':
        {
          const v = args[++i];
          config.requireLido.push(parseBool(v, '--require-lido'));
        }
        break;
      case '--pool-address':
    config.poolAddress.push(args[++i]);
        break;
      case '--time-window-days':
        config.timeWindowDays.push(Number(args[++i]));
        break;
      case '--high-percentile':
        config.highPercentile.push(Number(args[++i]));
        break;
      case '--low-percentile':
        config.lowPercentile.push(Number(args[++i]));
        break;
      case '--safety-margin-percent':
        config.safetyMarginPercent.push(Number(args[++i]));
        break;
      case '--rounding-margin-percent':
        config.roundingMarginPercent.push(Number(args[++i]));
        break;
      case '--target-num-trades':
        config.targetNumTrades.push(Number(args[++i]));
        break;
      case '--approve-token':
        {
          const v = args[++i];
          config.approveToken.push(parseBool(v, '--approve-token'));
        }
        break;
      case '--rolling-rate-limit-period-sec':
        config.rollingRateLimitPeriodSec.push(Number(args[++i]));
        break;
      case '--rolling-rate-limit-num-request':
        config.rollingRateLimitNumRequest.push(Number(args[++i]));
        break;
      case '--bin-size':
        config.binSize.push(Number(args[++i]));
        break;
      case '--log-file':
        {
          const v = args[++i];
          config.logFile.push(parseBool(v, '--log-file'));
        }
        break;
      case '--flash-loan':
        {
          const v = args[++i].toLowerCase().trim();
          if (!VALID_FLASH_LOAN_OPTIONS.includes(v)) {
            console.error(`[Main] Invalid --flash-loan value: must be token0/token1/both/none`);
            process.exit(1);
          }
          config.flashLoan.push(v);
        }
        break;
      case '--wallet-index':
        config.walletIndex.push(Number(args[++i]));
        break;
      case '--slippage-method':
        {
          const v = args[++i].toLowerCase().trim();
          if (!VALID_SLIPPAGE_METHODS.includes(v)) {
            console.error(`[Main] Invalid --slippage-method value: must be adaptive/targetBps`);
            process.exit(1);
          }
          config.slippageMethod.push(v);
        }
        break;
      case '--signal-bps':
        config.signalBps.push(Number(args[++i]));
        break;
      case '--execution-floor-bps':
        config.executionFloorBps.push(Number(args[++i]));
        break;
      case '--strategy-type':
        {
          const v = args[++i].toLowerCase().trim();
          if (!VALID_STRATEGY_TYPES.includes(v)) {
            console.error(`[Main] Invalid --strategy-type value: must be minuteBin/blockLastPrice`);
            process.exit(1);
          }
          config.strategyType.push(v);
        }
        break;
      case '--window-blocks':
        config.windowBlocks.push(Number(args[++i]));
        break;
      case '--help':
        console.log(`
Usage: node index.js [options]

Options:
  --chain <chain>                               Chain to use (repeat per pair)
  --token0 <address>                            First token address (repeat per pair)
  --token1 <address>                            Second token address (repeat per pair)
  --pool-address <address>                      Uniswap pool address (repeat per pair)
  --time-window-days <days>                     Time window for signal calculation (repeat per pair)
  --high-percentile <number>                    High percentile threshold (repeat per pair)
  --low-percentile <number>                     Lower percentile threshold (repeat per pair)
  --safety-margin-percent <percent>             Safety buffer below liquidation LTV (repeat per pair)
  --rounding-margin-percent <percent>           Rounding buffer below collateral LTV (repeat per pair)
  --target-num-trades <int>                     Leverage cycles to derive target LTV (repeat per pair)
  --approve-token <true|false>                  Approve per-swap (repeat per pair)
  --require-lido <true|false>                   Require Lido functionality (repeat per pair)
  --rolling-rate-limit-period-sec <sec>         RPC limiter window (repeat per pair; must all match)
  --rolling-rate-limit-num-request <n>          RPC limiter max requests (repeat per pair; must all match)
  --bin-size <sec>                              Bin size in seconds (repeat per pair)
  --wallet-index <int>                          Wallet index from WALLETS_JSON (repeat per pair)
  --log-file <true|false>                       Enable per-pair log file (repeat per pair)
  --flash-loan <token0|token1|both|none>        Flash loan mode for leverage/deleverage (repeat per pair)
  --slippage-method <adaptive|targetBps>        Slippage calculation method (repeat per pair, default: adaptive)
  --signal-bps <number>                         BPS deviation from mean to trigger signal (repeat per pair, required for targetBps)
  --execution-floor-bps <number>                BPS deviation from mean for minimum execution price (repeat per pair, required for targetBps)
  --strategy-type <minuteBin|blockLastPrice>    Aggregation strategy (repeat per pair, default: minuteBin)
  --window-blocks <number>                      Number of blocks for lookback (repeat per pair, required for blockLastPrice)
  --config-csv [path]          Read pairs from CSV (default: ./config.csv); no other args allowed
  --help                       Show this help message

Examples:
  # Base WETH/wstETH pair (mirrors config.csv values)
  node index.js --chain base --wallet-index 0 --token0 0x4200000000000000000000000000000000000006 --token1 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 --pool-address 0x20E068D76f9E90b90604500B84c7e19dCB923e7e --time-window-days 7 --high-percentile 85 --low-percentile 15 --bin-size 120 --require-lido true --safety-margin-percent 1.5 --rounding-margin-percent 0.1 --target-num-trades 10 --approve-token false --rolling-rate-limit-period-sec 1 --rolling-rate-limit-num-request 15 --log-file true --flash-loan both

  # Arbitrum USDC/USDT pair (mirrors config.csv values, no Lido)
  node index.js --chain arbitrum --wallet-index 0 --token0 0xaf88d065e77c8cC2239327C5EDb3A432268e5831 --token1 0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9 --pool-address 0xbE3aD6a5669Dc0B8b12FeBC03608860C31E2eef6 --time-window-days 7 --high-percentile 85 --low-percentile 15 --bin-size 120 --require-lido false --safety-margin-percent 1.5 --rounding-margin-percent 0.1 --target-num-trades 10 --approve-token false --rolling-rate-limit-period-sec 1 --rolling-rate-limit-num-request 15 --log-file true --flash-loan none

  # Two pairs, same wallet different chains
  node index.js --chain arbitrum --wallet-index 0 --token0 0xaf88d065e77c8cC2239327C5EDb3A432268e5831 --token1 0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9 --pool-address 0xbE3aD6a5669Dc0B8b12FeBC03608860C31E2eef6 --time-window-days 7 --high-percentile 85 --low-percentile 15 --bin-size 120 --require-lido false --safety-margin-percent 1.5 --rounding-margin-percent 0.1 --target-num-trades 10 --approve-token false --rolling-rate-limit-period-sec 1 --rolling-rate-limit-num-request 15 --log-file true --flash-loan none \\
                --chain base     --wallet-index 0 --token0 0x4200000000000000000000000000000000000006 --token1 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 --pool-address 0x20E068D76f9E90b90604500B84c7e19dCB923e7e --time-window-days 7 --high-percentile 85 --low-percentile 15 --bin-size 120 --require-lido true --safety-margin-percent 1.5 --rounding-margin-percent 0.1 --target-num-trades 10 --approve-token false --rolling-rate-limit-period-sec 1 --rolling-rate-limit-num-request 15 --log-file true --flash-loan both
        `);
        process.exit(0);
    }
  }

  // Validate required arguments
  if (config.configCsv) {
    // Guard: no other args should be provided with --config-csv
    const otherProvided = REQUIRED_KEYS.some(k => Array.isArray(config[k]) && config[k].length > 0);
    if (otherProvided) {
      console.error('Error: When using --config-csv, no other configuration flags may be provided.');
      process.exit(1);
    }
    csvToConfig(config, config.configCsvPath);
  }

  // Common required arrays check (applies to both CLI and CSV)
  const commonLength = config[REQUIRED_KEYS[0]].length;
  for (const k of REQUIRED_KEYS) {
    const arr = config[k];
    if (!Array.isArray(arr) || arr.length === 0) {
      console.error(`Error: --${k} is required and must be provided per pair`); process.exit(1);
    }
    if (arr.length !== commonLength) {
      console.error('Error: All repeated arguments must have the same number of entries'); process.exit(1);
    }
  }

  // Numeric and boolean validations
  function ensureAll(arr, pred, msg) { if (!arr.every(pred)) { console.error(msg); process.exit(1); } }
  ensureAll(config.timeWindowDays, v => Number.isFinite(v) && v > 0, 'Error: time-window must be positive numbers');
  ensureAll(config.highPercentile, v => Number.isFinite(v), 'Error: high-percentile must be numbers');
  ensureAll(config.lowPercentile, v => Number.isFinite(v), 'Error: low-percentile must be numbers');
  ensureAll(config.binSize, v => Number.isFinite(v) && v > 0, 'Error: bin-size must be positive numbers');
  ensureAll(config.walletIndex, v => Number.isInteger(v) && v >= 0, 'Error: wallet-index must be non-negative integers');
  ensureAll(config.safetyMarginPercent, v => Number.isFinite(v), 'Error: safety-margin must be numbers');
  ensureAll(config.roundingMarginPercent, v => Number.isFinite(v), 'Error: rounding-margin must be numbers');
  ensureAll(config.targetNumTrades, v => Number.isInteger(v) && v > 0, 'Error: target-num-trades must be positive integers');
  ensureAll(config.rollingRateLimitPeriodSec, v => Number.isFinite(v) && v > 0, 'Error: rolling-rate-limit-period must be positive numbers');
  ensureAll(config.rollingRateLimitNumRequest, v => Number.isInteger(v) && v > 0, 'Error: rolling-rate-limit-num-request must be positive integers');
  ensureAll(config.requireLido, v => typeof v === 'boolean', 'Error: require-lido must be true/false');
  ensureAll(config.approveToken, v => typeof v === 'boolean', 'Error: approve-token must be true/false');
  ensureAll(config.logFile, v => typeof v === 'boolean', 'Error: log-file must be true/false');
  ensureAll(config.flashLoan, v => VALID_FLASH_LOAN_OPTIONS.includes(v), 'Error: flash-loan must be token0/token1/both/none');

  // Fill in defaults for optional slippage configuration (for CLI mode without explicit values)
  while (config.slippageMethod.length < commonLength) {
    config.slippageMethod.push('adaptive');
  }
  while (config.signalBps.length < commonLength) {
    config.signalBps.push(null);
  }
  while (config.executionFloorBps.length < commonLength) {
    config.executionFloorBps.push(null);
  }

  // Validate slippage configuration
  ensureAll(config.slippageMethod, v => VALID_SLIPPAGE_METHODS.includes(v), 'Error: slippage-method must be adaptive/targetBps');

  // Validate targetBps requirements
  for (let i = 0; i < commonLength; i++) {
    if (config.slippageMethod[i] === 'targetBps') {
      if (config.signalBps[i] == null || !Number.isFinite(config.signalBps[i]) || config.signalBps[i] <= 0) {
        console.error(`Error: signalBps is required and must be > 0 for pair ${i} when using targetBps slippage method`);
        process.exit(1);
      }
      if (config.executionFloorBps[i] == null || !Number.isFinite(config.executionFloorBps[i]) || config.executionFloorBps[i] <= 0) {
        console.error(`Error: executionFloorBps is required and must be > 0 for pair ${i} when using targetBps slippage method`);
        process.exit(1);
      }
      if (config.executionFloorBps[i] > config.signalBps[i]) {
        console.warn(`Warning: executionFloorBps (${config.executionFloorBps[i]}) > signalBps (${config.signalBps[i]}) for pair ${i} - execution band is wider than signal band`);
      }
    }
  }

  // Fill in defaults for optional strategy configuration (for CLI mode without explicit values)
  while (config.strategyType.length < commonLength) {
    config.strategyType.push('minuteBin');
  }
  while (config.windowBlocks.length < commonLength) {
    config.windowBlocks.push(null);
  }

  // Validate strategy configuration
  ensureAll(config.strategyType, v => VALID_STRATEGY_TYPES.includes(v), 'Error: strategy-type must be minuteBin/blockLastPrice');

  // Validate blockLastPrice requirements
  for (let i = 0; i < commonLength; i++) {
    if (config.strategyType[i] === 'blockLastPrice') {
      if (config.windowBlocks[i] == null || !Number.isInteger(config.windowBlocks[i]) || config.windowBlocks[i] <= 0) {
        console.error(`Error: windowBlocks is required and must be a positive integer for pair ${i} when using blockLastPrice strategy`);
        process.exit(1);
      }
    }
  }

  // Enforce rolling rate limiter identical across pairs
  const rlPeriodArrPA = config.rollingRateLimitPeriodSec.map(Number);
  const rlMaxArrPA = config.rollingRateLimitNumRequest.map(Number);
  if (!rlPeriodArrPA.every(v => v === rlPeriodArrPA[0]) || !rlMaxArrPA.every(v => v === rlMaxArrPA[0])) {
    console.error('Error: rolling-rate-limit-period and rolling-rate-limit-num-request must be identical across all pairs');
    process.exit(1);
  }

  // Resolve URLs and addresses for all chains
  for (let i = 0; i < config.chain.length; i++) {
    const chain = config.chain[i];
    if (!rpcUrl[chain]) {
      console.error(`[Main] Missing RPC URL for chain ${chain}`);
      process.exit(1);
    }
    if (!wsUrl[chain]) {
      console.error(`[Main] Missing WebSocket URL for chain ${chain}`);
      process.exit(1);
    }
    if (!uniswapSubgraphUrl[chain]) {
      console.error(`[Main] Missing Uniswap Subgraph URL for chain ${chain}`);
      process.exit(1);
    }
    if (!address[chain] || !address[chain].aave || !address[chain].aave.poolProxy) {
      console.error(`[Main] Missing Aave pool proxy address for chain ${chain}`);
      process.exit(1);
    }
  }

  // Provider array for all pairs (shared rate limiting RPC queue via wrap)
  config.provider = config.chain.map(chain => new JsonRpcProvider(rpcUrl[chain]));
  config.provider.forEach(provider => wrapProviderSend(provider, { queueName: "default" }));

  // Validate wallet index
  let wallets;
  try {
    wallets = parseWalletsFromEnv();
  } catch (err) {
    console.error(err.message || err);
    process.exit(1);
  }
  if (config.walletIndex.some(idx => !Number.isInteger(idx) || idx < 0)) {
    console.error('[Main] Invalid --wallet-index: must be non-negative integers');
    process.exit(1);
  }
  const maxWalletIndex = Math.max(...config.walletIndex);
  if (Number.isFinite(maxWalletIndex) && (maxWalletIndex + 1 > wallets.length)) {
    console.error(`[Main] Wallet index out of range: max index ${maxWalletIndex}, available wallets ${wallets.length}`);
    process.exit(1);
  }

  // Ensure no duplicate (chain, index) combinations
  const seenCombo = new Set();
  for (let i = 0; i < config.chain.length; i++) {
    const key = `${config.chain[i]}|${config.walletIndex[i]}`;
    if (seenCombo.has(key)) {
      console.error(`[Main] Duplicate (chain, walletIndex) not allowed: ${key}`);
      process.exit(1);
    }
    seenCombo.add(key);
  }

  // After validating wallet index, construct and save Wallet objects
  config.wallet = config.walletIndex.map((wIdx, i) => new Wallet(wallets[wIdx].sk, config.provider[i]));

  return config;
}

async function main() {
  const config = parseValidateArgs();
  const pairCount = config.chain.length; // already validated to be of equal length for all arguments

  // Establish outermost run directory using program start timestamp
  const runRootDir = path.resolve(process.cwd(), formatStartTimestamp());
  try { fs.mkdirSync(runRootDir, { recursive: true }); } catch {
    console.error(`[Main] Failed to create run directory: ${runRootDir}`);
    process.exit(1);
  }

  // Write resolved config CSV (provided + defaults)
  try {
    const csv = configToCsv(config);
    const outPath = path.join(runRootDir, `${formatStartTimestamp()}_config.csv`);
    fs.writeFileSync(outPath, csv, 'utf8');
    console.log(`[Main] Wrote resolved config CSV to ${outPath}`);
  } catch (e) {
    console.error('[Main] Failed to write resolved config CSV:', e);
    process.exit(1);
  }

  // Initialize global rolling rate limiter for RPC/WS
  const rlPeriodMs = Math.max(1, Math.round(Number(config.rollingRateLimitPeriodSec[0]) * 1000)); // already validated to be identical across pairs
  const rlMax = Math.max(1, Number(config.rollingRateLimitNumRequest[0])); // already validated to be identical across pairs
  initRateLimiter({ periodMs: rlPeriodMs, maxInPeriod: rlMax });
  
  // Install pair-aware console logger
  installConsoleIntercept();

  async function runPair(i) {
    const pairPrefix = `[Pair ${i}]`;

    const cfg = {
      chain: config.chain[i],
      pk: config.wallet[i].address,
      signer: config.wallet[i],
      token0: config.token0[i],
      token1: config.token1[i],
      requireLido: config.requireLido[i],
      poolAddress: config.poolAddress[i],
      timeWindowDays: config.timeWindowDays[i],
      highPercentile: config.highPercentile[i],
      lowPercentile: config.lowPercentile[i],
      approveToken: config.approveToken[i],
      safetyMarginPercent: config.safetyMarginPercent[i],
      roundingMarginPercent: config.roundingMarginPercent[i],
      targetNumTrades: config.targetNumTrades[i],
      rollingRateLimitPeriodSec: config.rollingRateLimitPeriodSec[i],
      rollingRateLimitNumRequest: config.rollingRateLimitNumRequest[i],
      binSize: config.binSize[i],
      binOffsetSec: Math.floor((config.binSize[i] || 60) / pairCount * i) % (config.binSize[i] || 60),
      logFile: config.logFile[i],
      flashLoan: config.flashLoan[i],
      queueName: `runSignal-${i}`, // debouncing signal queue for each pair
      // Slippage configuration
      slippageMethod: config.slippageMethod[i],
      signalBps: config.signalBps[i],
      executionFloorBps: config.executionFloorBps[i],
      // Strategy configuration
      strategyType: config.strategyType[i],
      windowBlocks: config.windowBlocks[i],
    };

    // Initialize token contracts to derive symbol-based paths
    console.log(`[Pair ${i}] [Main] Initializing token contracts...`);
    try {
      cfg.tokenContracts = await initializeTokenContracts(cfg.token0, cfg.token1, cfg.signer);
      console.log(`[Pair ${i}] [Main] Token contracts initialized: ${cfg.tokenContracts.token0Symbol}/${cfg.tokenContracts.token1Symbol}`);

      // Create TokenPair for static metadata (used by leverage/deleverage functions)
      cfg.tokenPair = new TokenPair(
        {
          address: cfg.tokenContracts.addresses.token0,
          symbol: cfg.tokenContracts.token0Symbol,
          decimals: cfg.tokenContracts.token0Decimals,
        },
        {
          address: cfg.tokenContracts.addresses.token1,
          symbol: cfg.tokenContracts.token1Symbol,
          decimals: cfg.tokenContracts.token1Decimals,
        }
      );
      console.log(`[Pair ${i}] [Main] TokenPair created: ${cfg.tokenPair.token0.symbol}/${cfg.tokenPair.token1.symbol}`);
    } catch (error) {
      console.error(`[Pair ${i}] [Main] Failed to initialize token contracts:`, error);
      process.exit(1);
    }

    // Ensure configured token addresses match pool's token0/token1 ordering
    try {
      await assertPoolTokenOrdering(cfg, i);
      console.log(`[Pair ${i}] [Main] Uniswap pool token addresses match config.`);
    } catch (error) {
      console.error(`[Pair ${i}] [Main] Uniswap pool token addresses verification failed:`, error?.message || error);
      process.exit(1);
    }

    // Create per-pair data directory under run root (timestamp/chain_token0_token1/data)
    const pairFolder = `${cfg.chain}_${cfg.tokenContracts.token0Symbol}_${cfg.tokenContracts.token1Symbol}`;
    const dataDir = path.join(runRootDir, pairFolder, 'data');
    try { fs.mkdirSync(dataDir, { recursive: true }); } catch {
      console.error(`[Pair ${i}] [Main] Failed to create data directory: ${dataDir}`);
      process.exit(1);
    }

    // Resolve log directory and create streams only if logging is enabled
    const logDir = path.join(runRootDir, pairFolder, 'log');
    let mainLogStream = null;
    let tradeStream = null;
    let rpcStream = null;
    let rpcErrStream = null;
    if (cfg.logFile) {
      try { fs.mkdirSync(logDir, { recursive: true }); } catch {}
      const mainLogPath = path.join(logDir, `${cfg.chain}_${cfg.tokenContracts.token0Symbol}_${cfg.tokenContracts.token1Symbol}_log.txt`);
      console.log(`[Pair ${i}] [Main] Logging to file: ${mainLogPath}`);
      mainLogStream = createFileStream(mainLogPath);

      // Prepare trade log stream (separate from main log)
      const tradeLogPath = path.join(logDir, `${cfg.chain}_${cfg.tokenContracts.token0Symbol}_${cfg.tokenContracts.token1Symbol}_trades.txt`);
      tradeStream = createFileStream(tradeLogPath);

      // Prepare RPC CSV streams
      const rpcPath = path.join(logDir, `${cfg.chain}_${cfg.tokenContracts.token0Symbol}_${cfg.tokenContracts.token1Symbol}_rpc.csv`);
      const rpcErrPath = path.join(logDir, `${cfg.chain}_${cfg.tokenContracts.token0Symbol}_${cfg.tokenContracts.token1Symbol}_rpc_err.csv`);
      if (!fs.existsSync(rpcPath)) fs.writeFileSync(rpcPath, 'method,ms\n', 'utf8'); // CSV header for logging successful RPC calls
      if (!fs.existsSync(rpcErrPath)) fs.writeFileSync(rpcErrPath, 'method,ms,err\n', 'utf8'); // CSV header for logging RPC errors
      rpcStream = fs.createWriteStream(rpcPath, { flags: 'a' });
      rpcErrStream = fs.createWriteStream(rpcErrPath, { flags: 'a' });
    }

    // File names per pair within data directory
    const baseSwapName = `${cfg.chain}_${cfg.tokenContracts.token0Symbol}_${cfg.tokenContracts.token1Symbol}_swap.ndjson`;
    cfg.swapFilePath = path.join(dataDir, baseSwapName);
    cfg.cleanFilePath = path.join(dataDir, `${baseSwapName}_clean.ndjson`);
    cfg.ratioFilePath = path.join(dataDir, `${baseSwapName}_ratio.txt`);

    // Single logger context with streams if provided
    await runWithLoggerContext({ prefix: pairPrefix, stream: mainLogStream, rpcStream, rpcErrStream, tradeStream }, async () => {
      // Check user wallet positions first, which is required for `LendingProviderManager.build`
      let walletPosition;
      try {
        walletPosition = await checkWalletPosition({
          tokenContracts: cfg.tokenContracts,
          userAddress: cfg.signer.address,
        });
      } catch (error) {
        console.error('[Main] Failed to check wallet balances:', error);
        process.exit(1);
      }

      try {
        // `build` checks for all available markets and check user's positions in them
        // because user position is needed to calculate the best lending/earning providers
        // which `build` also selects.
        cfg.lendingProviderManager = await LendingProviderManager.build({
          chain: cfg.chain,
          tokenContracts: cfg.tokenContracts,
          signingWallet: cfg.signer,
          safetyMarginPercent: cfg.safetyMarginPercent,
          roundingMarginPercent: cfg.roundingMarginPercent,
          targetNumTrades: cfg.targetNumTrades,
          walletPosition,
          userAddress: cfg.signer.address,
        });
          const availableProviders = Object.values(cfg.lendingProviderManager.providerMap)
            .map((p) => p.id)
            .join(', ');
        console.log(`[Main] Lending providers available: ${availableProviders || 'none'}`);
      } catch (error) {
        console.error('[Main] Failed to initialize lending providers:', error);
        process.exit(1);
      }

      try {
        // At this point, `checkPosition` will check user's position in the selected best markets only.
        cfg.positionData = await checkPosition({
          tokenContracts: cfg.tokenContracts,
          userAddress: cfg.signer.address,
          lendingProviderManager: cfg.lendingProviderManager,
        });
        // const bestProviders = cfg.lendingProviderManager.getBestProviders({
        //   positionData: cfg.positionData,
        // });
        // const formattedProviders = Object.fromEntries(
        //   Object.entries(bestProviders).map(([key, val]) => [
        //     key,
        //     {
        //       providerId: val.providerId,
        //       liquidityToTargetUsage: val.liquidityToTargetUsage,
        //       fullyLeveragedLiquidityRequired: val.fullyLeveragedLiquidityRequired,
        //       tradingLtv: val.tradingLtv,
        //       targetLtv: val.targetLtv,
        //     },
        //   ])
        // );
        // console.log(
        //   `[Main] Best lending providers for current position:\n${JSON.stringify(
        //     formattedProviders,
        //     null,
        //     2
        //   )}`
        // );

        // const bestEarning = cfg.lendingProviderManager.getBestEarningProviders({
        //   positionData: cfg.positionData,
        //   tokenContracts: cfg.tokenContracts,
        // });
        // const formattedEarning = Object.fromEntries(
        //   Object.entries(bestEarning).map(([key, val]) => [
        //     key,
        //     {
        //       providerId: val.providerId,
        //       tvlUsd: val.tvlUsd,
        //       tvlToken: val.tvlToken,
        //       apy: val.apy,
        //     },
        //   ])
        // );
        // console.log(
        //   `[Main] Best earning providers for current position:\n${JSON.stringify(
        //     formattedEarning,
        //     null,
        //     2
        //   )}`
        // );
      } catch (error) {
        console.error('[Main] Failed to check initial position:', error);
        process.exit(1);
      }

      const tradingLtvs = cfg.lendingProviderManager.getActiveMarketTradingLtv();
      console.log(`[Main] Trading LTVs derived: ${tradingLtvs.token0 * 100}% / ${tradingLtvs.token1 * 100}%`);

      const targetLtvs = cfg.lendingProviderManager.getActiveMarketTargetLtv();
      console.log(`[Main] Target LTVs derived: ${targetLtvs.token0 * 100}% / ${targetLtvs.token1 * 100}%`);

      // ========== Flash Loan Startup Liquidity Check ==========
      if (cfg.flashLoan !== 'none') {
        console.log(`[Main] Flash loan mode: ${cfg.flashLoan}`);

        // Initialize flash loan executor if configured
        const flashLoanExecutorAddress = process.env.FLASH_LOAN_EXECUTOR_ADDRESS;
        if (!flashLoanExecutorAddress) {
          console.error('[Main] FLASH_LOAN_EXECUTOR_ADDRESS not set in environment but flashLoan is enabled');
          process.exit(1);
        }

        cfg.flashLoanExecutor = new FlashLoanExecutor(flashLoanExecutorAddress, cfg.signer);
        console.log(`[Main] FlashLoanExecutor initialized at ${flashLoanExecutorAddress}`);

        // Check liquidity for configured tokens
        const tokensToCheck = [];
        if (useFlashLoan(cfg.flashLoan, 'token0')) {
          tokensToCheck.push({ slot: 'token0', address: cfg.tokenContracts.addresses.token0 });
        }
        if (useFlashLoan(cfg.flashLoan, 'token1')) {
          tokensToCheck.push({ slot: 'token1', address: cfg.tokenContracts.addresses.token1 });
        }

        // Calculate max trade size for each token
        // maxTradeSize = maxLeverage × netTotalAssetUSD (in token terms)
        const totalPos = cfg.lendingProviderManager.totalPosition;
        for (const { slot, address: tokenAddress } of tokensToCheck) {
          const tradingLtv = tradingLtvs[slot];
          if (!tradingLtv) {
            console.error(`[Main] No trading LTV for ${slot}, cannot check flash loan liquidity`);
            process.exit(1);
          }

          const maxLeverage = 1 / (1 - tradingLtv);
          const tokenPos = totalPos[slot];
          const otherSlot = slot === 'token0' ? 'token1' : 'token0';
          const otherPos = totalPos[otherSlot];

          // Validate price data exists
          if (tokenPos?.usdPrice == null) {
            console.error(`[Main] Missing USD price for ${slot}, cannot check flash loan liquidity`);
            process.exit(1);
          }
          if (otherPos?.usdPrice == null) {
            console.error(`[Main] Missing USD price for ${otherSlot}, cannot check flash loan liquidity`);
            process.exit(1);
          }

          // Calculate net USD value
          const tokenPriceUsd = Number(tokenPos.usdPrice);
          const walletBalance = await cfg.tokenContracts[slot].balanceOf(cfg.signer.address);
          const walletBalanceNum = Number(ethers.formatUnits(
            walletBalance,
            slot === 'token0' ? cfg.tokenContracts.token0Decimals : cfg.tokenContracts.token1Decimals
          ));

          // Position fields may be undefined/null if no position exists - use ?? for nullish only
          const netTokenValue = walletBalanceNum +
            Number(tokenPos.collateral ?? 0) +
            Number(tokenPos.asset ?? 0) -
            Number(tokenPos.debt ?? 0);

          const netUsd = netTokenValue * tokenPriceUsd;
          const maxTradeSizeUsd = maxLeverage * netUsd * tradingLtv;

          // Convert to debt token (the other slot) for flash loan
          const debtPriceUsd = Number(otherPos.usdPrice);
          if (debtPriceUsd <= 0) {
            console.error(`[Main] Invalid debt price for ${otherSlot}: ${debtPriceUsd}`);
            process.exit(1);
          }
          const maxTradeSize = maxTradeSizeUsd / debtPriceUsd;

          if (!Number.isFinite(maxTradeSize) || maxTradeSize <= 0) {
            console.error(`[Main] Invalid max trade size for ${slot}: ${maxTradeSize}`);
            process.exit(1);
          }

          const otherDecimals = otherSlot === 'token0' ? cfg.tokenContracts.token0Decimals : cfg.tokenContracts.token1Decimals;
          const maxTradeSizeWei = ethers.parseUnits(maxTradeSize.toFixed(otherDecimals), otherDecimals);

          console.log(`[Main] ${slot}: Max trade size = ${maxTradeSize.toFixed(6)} ${otherSlot} ($${maxTradeSizeUsd.toFixed(2)})`);

          // Check liquidity
          const debtTokenAddress = cfg.tokenContracts.addresses[otherSlot];
          const liquidityResult = await checkFlashLoanLiquidityForToken(
            debtTokenAddress,
            maxTradeSizeWei.toString(),
            cfg.chain,
            cfg.signer.provider,
            otherDecimals
          );

          if (!liquidityResult.available) {
            console.error(`[Main] Insufficient flash loan liquidity for ${slot}: ${liquidityResult.error}`);
            process.exit(1);
          }

          console.log(`[Main] ${slot}: ${liquidityResult.provider} has sufficient liquidity (${ethers.formatUnits(liquidityResult.liquidity, otherDecimals)} ${otherSlot})`);
        }

        console.log(`[Main] Flash loan startup liquidity check passed`);
      }
      // ========== End Flash Loan Startup Check ==========

      if (!cfg.approveToken) {
        try {
          const token0 = new Contract(cfg.tokenContracts.addresses.token0, erc20Abi, cfg.signer);
          const token1 = new Contract(cfg.tokenContracts.addresses.token1, erc20Abi, cfg.signer);
          const aaveSpender = address[cfg.chain]?.aave?.poolProxy;
          const aggregatorSpender = kyberApprovalAddress();
          const spenders = [aaveSpender, aggregatorSpender].filter(Boolean);
          console.log(`[Main] Pre-approving if needed for: ${spenders.join(', ')}`);
          const HALF_MAX = MaxUint256 / 2n;
          for (const spender of spenders) {
            const token0Allowance = await retry(() => token0.allowance(cfg.signer.address, spender), { onRetry: (err, attempt) => console.error(pairPrefix, `token0.allowance retry ${attempt}:`, err?.message || err) });
            if (token0Allowance <= HALF_MAX) {
              await retry(async () => { const tx = await token0.approve(spender, MaxUint256); await tx.wait(); }, { onRetry: (err, attempt) => console.error(pairPrefix, `approve token0 retry ${attempt}:`, err) });
            }
            const token1Allowance = await retry(() => token1.allowance(cfg.signer.address, spender), { onRetry: (err, attempt) => console.error(pairPrefix, `token1.allowance retry ${attempt}:`, err?.message || err) });
            if (token1Allowance <= HALF_MAX) {
              await retry(async () => { const tx = await token1.approve(spender, MaxUint256); await tx.wait(); }, { onRetry: (err, attempt) => console.error(pairPrefix, `approve token1 retry ${attempt}:`, err) });
            }
          }
          console.log('[Main] Pre-approval completed');
        } catch (err) {
          console.error('[Main] Pre-approval failed:', err);
          process.exit(1);
        }
      }

      let historicalSwaps;
      try {
        if (cfg.strategyType === 'blockLastPrice') {
          // For block-based strategy, fetch by block number
          const provider = cfg.signer.provider;
          const currentBlock = await retry(() => provider.getBlockNumber(), {
            onRetry: (err, attempt) => console.error(`[Main] getBlockNumber retry ${attempt}:`, err?.message || err)
          });
          const startBlock = currentBlock - cfg.windowBlocks;
          console.log(`[Main] Fetching historical swaps from block ${startBlock} to ${currentBlock} (${cfg.windowBlocks} blocks)...`);
          historicalSwaps = await fetchHistoricalByBlock(
            cfg.swapFilePath,
            cfg.poolAddress,
            cfg.windowBlocks,
            cfg.chain,
            currentBlock,
          );
        } else {
          // For time-based strategy, fetch by time window
          historicalSwaps = await fetchHistorical(
            cfg.swapFilePath,
            cfg.poolAddress,
            cfg.timeWindowDays,
            cfg.chain,
          );
        }
        console.log(`[Main] Loaded ${historicalSwaps.length} historical swaps.`);
      } catch (err) {
        console.error('[Main] Failed to fetch historical swaps:', err);
        throw err;
      }

      let historicalLido = [];
      if (cfg.requireLido) {
        try {
          const rawLido = await fetchHistoricalLido(LIDO_FILE, cfg.timeWindowDays);
          historicalLido = rawLido.map(rec => ({
            timestamp:        Number(rec.blockTime),
            totalPooledEther: Number(rec.totalPooledEther),
            totalShares:      Number(rec.totalShares),
            lidoPrice:        rec.totalPooledEther ? Number(rec.totalShares) / Number(rec.totalPooledEther) : 0
          }));
          console.log(`[Main] Loaded ${historicalLido.length} historical Lido records.`);
        } catch (err) {
          console.error('[Main] Failed to fetch historical Lido:', err);
          throw err;
        }
      } else {
        console.log(`[Main] Running in non-Lido mode`);
      }

      // Create DataStore and initialize with historical data
      const dataStore = new DataStore({
        swapFilePath: cfg.swapFilePath,
        lidoFilePath: LIDO_FILE,
        timeWindowDays: cfg.timeWindowDays,
      });
      dataStore.initialize(historicalSwaps, historicalLido);

      // Create aggregation strategy based on strategyType
      let aggregationStrategy;
      if (cfg.strategyType === 'blockLastPrice') {
        aggregationStrategy = new BlockLastPriceStrategy({
          windowBlocks: cfg.windowBlocks,
          requireLido: cfg.requireLido,
        });
        console.log(`[Main] Using BlockLastPriceStrategy with ${cfg.windowBlocks} block window`);
      } else {
        aggregationStrategy = new MinuteBinStrategy({
          binSize: cfg.binSize,
          binOffsetSec: cfg.binOffsetSec,
          requireLido: cfg.requireLido,
        });
        console.log(`[Main] Using MinuteBinStrategy with ${cfg.binSize}s bins`);
      }

      // Create CleanDataManager
      const cleanDataManager = new CleanDataManager({
        strategy: aggregationStrategy,
        dataStore,
        cleanFilePath: cfg.cleanFilePath,
        requireLido: cfg.requireLido,
      });

      // Create LidoFetcher (if required)
      let lidoFetcher = null;
      if (cfg.requireLido) {
        lidoFetcher = new LidoFetcher({
          rpcQueueName: 'default',
          pollIntervalMs: 10 * 60 * 1000, // 10 minutes
        });
      }

      // Create Executor (orchestrator)
      const executor = new Executor({
        dataStore,
        cleanDataManager,
        signalFn: executeMeanRevertSignal,
        binSize: cfg.binSize,
        binOffsetSec: cfg.binOffsetSec,
        requireLido: cfg.requireLido,
        lidoFetcher,
        queueName: cfg.queueName,
        // Pass through all other config for signal function
        ...cfg,
      });
      try { if (executor.ready) await executor.ready; } catch (err) { console.error('Failed to initialize executor:', err); throw err; }

      subscribeSwaps(async swap => {
        executor.emit("newSwap", swap);
      }, cfg.poolAddress, cfg.chain);

      // For block-based strategies, also subscribe to block headers
      if (cfg.strategyType === 'blockLastPrice') {
        subscribeBlocks((blockNumber) => {
          executor.emit("newBlock", blockNumber);
        }, cfg.chain);
        console.log(`[Main] Subscribed to block headers for BlockLastPriceStrategy`);
      }

    }); // end single logger context

  }

  // Kick off all pairs
  console.log(`[Main] Starting ${pairCount} pair(s) on chain ${config.chain}`);
  await Promise.all(Array.from({ length: pairCount }, (_, i) => runPair(i)));
}

main().catch(console.error);
