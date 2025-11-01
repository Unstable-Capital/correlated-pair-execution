import "dotenv/config";
import { ethers } from "ethers";
import path from "path";
import fs from "fs";
import os from "os";
import { fetchHistorical } from "./services/fetchHistorical.js";
import { fetchHistoricalLido } from "./services/fetchHistoricalLido.js";
import { subscribeSwaps  } from "./services/subscribeSwap.js";
import { Executor       } from "./services/executor.js";
import { executeMeanRevertSignal } from "./services/meanRevertSignal.js";
import { rpcUrl, erc20Abi, aavePoolProxyImplAbi } from "./config/rpcConfig.js";
import { wsUrl } from "./config/websocketConfig.js";
import { uniswapSubgraphUrl } from "./config/historicalConfig.js";
import { address } from "./config/addressConfig.js";
import { initializeAaveContracts } from "./leverage/aave.js";
import { initializeTokenContracts } from "./config/tokenConfig.js";
import { approvalAddress as kyberApprovalAddress } from "./aggregator/adapters/kyberswap.js";
import { calculateTargetLtv } from "./leverage/utils.js";
import { JsonRpcProvider, Wallet, Contract, MaxUint256 } from 'ethers';
import { wrapProviderSend } from './services/rateLimiter.js';
import { retry } from './services/retry.js';
import { initRateLimiter } from './services/rateLimiter.js';
import { checkPosition } from "./services/utils.js";
import { installConsoleIntercept, runWithLoggerContext, createFileStream } from './services/logger.js';

// Helpers for multi-pair orchestration
function toArray(x) {
  return Array.isArray(x) ? x : (x == null ? [] : [x]);
}

function repeatToLength(value, length) {
  const arr = Array.isArray(value) ? value : [value];
  if (arr.length === 0) return Array.from({ length }, () => undefined);
  if (arr.length === length) return arr;
  // Repeat last value to match length
  const out = [];
  for (let i = 0; i < length; i++) out.push(arr[Math.min(i, arr.length - 1)]);
  return out;
}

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

function parseWalletsFromEnv(requiredCount) {
  const raw = process.env.WALLETS_JSON || '[]';
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    console.error('[Main] Invalid WALLETS_JSON: must be valid JSON');
    process.exit(1);
  }
  if (!Array.isArray(parsed)) {
    console.error('[Main] WALLETS_JSON must be an array');
    process.exit(1);
  }
  const wallets = parsed.map(w => {
    const skRaw = w?.sk || w?.privateKey || '';
    if (!skRaw) {
      console.error('[Main] Wallet entry missing sk');
      process.exit(1);
    }
    const sk = skRaw.startsWith('0x') ? skRaw : `0x${skRaw}`;
    const addr = new Wallet(sk).address;
    if (w.pk && String(w.pk).toLowerCase() !== addr.toLowerCase()) {
      console.error(`Configured pk ${w.pk} does not match derived address ${addr}`);
      process.exit(1);
    }
    return { sk, pk: addr };
  });
  if (requiredCount != null && wallets.length < requiredCount) {
    console.error(`[Main] Not enough wallets: need ${requiredCount}, have ${wallets.length}`);
    process.exit(1);
  }
  return wallets;
}

// where we persist our history
const LIDO_FILE = process.env.LIDO_FILE || path.join(__dirname, "lidoHistory.ndjson");

// CLI argument parsing
function parseArgs() {
  const args = process.argv.slice(2);
  const config = {
    chain: null,
    // arrays for multi-pair; single values are promoted to 1-length arrays
    token1: null,
    token2: null,
    requireLido: false,
    poolAddress: null,
    timeWindowDays: 7,
    highPercentile: null,
    lowPercentile: null,
    approveToken: false,

    safetyMarginPercent: 2.0,
    roundingMarginPercent: 0.1,
    // number of leverage cycles used to derive target LTV
    targetNumTrades: 3,

    // rate limit defaults
    rollingRateLimitPeriodSec: 1,
    rollingRateLimitNumRequest: 15,

    // signal/clean interval (seconds)
    binSize: null,
    // global log enable flag (applies to all pairs)
    logFile: false,
    // per-pair wallet index (optional). Defaults to 0..N-1 when omitted
    walletIndex: null
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--chain':
        (config.chain || (config.chain = [])).push(args[++i]);
        break;
      case '--token1':
        (config.token1 || (config.token1 = [])).push(args[++i]);
        break;
      case '--token2':
        (config.token2 || (config.token2 = [])).push(args[++i]);
        break;
      case '--require-lido':
        // boolean flag; repeat per pair to enable. Does not consume a value.
        (config.requireLido || (config.requireLido = [])).push(true);
        break;
      case '--pool-address':
        (config.poolAddress || (config.poolAddress = [])).push(args[++i]);
        break;
      case '--time-window':
        config.timeWindowDays = parseInt(args[++i]);
        break;
      case '--high-percentile':
        (config.highPercentile || (config.highPercentile = [])).push(parseInt(args[++i]));
        break;
      case '--low-percentile':
        (config.lowPercentile || (config.lowPercentile = [])).push(parseInt(args[++i]));
        break;
      case '--safety-margin':
        // percent value, e.g., 2 for 2%.
        // Note that tradingLTV = min(liquidationLTV - safetyMargin, borrowLTV - roundingMargin), basically ensuring safety while borrowing the closest to the maximum allowed LTV (after a rounding margin)
        config.safetyMarginPercent = parseFloat(args[++i]);
        break;
      case '--rounding-margin':
        // percent value, e.g., 0.1 for 0.1%
        config.roundingMarginPercent = parseFloat(args[++i]);
        break;
      case '--target-num-trades':
        config.targetNumTrades = parseInt(args[++i]);
        break;
      case '--approve-token':
        // presence of flag enables one-shot approve behavior during swaps (legacy). Default false keeps pre-approval mode.
        config.approveToken = true;
        break;
      case '--rolling-rate-limit-period':
        // seconds (float accepted)
        config.rollingRateLimitPeriodSec = parseFloat(args[++i]);
        break;
      case '--rolling-rate-limit-num-request':
        config.rollingRateLimitNumRequest = parseInt(args[++i]);
        break;
      case '--bin-size':
        (config.binSize || (config.binSize = [])).push(parseInt(args[++i]));
        break;
      case '--log-file':
        // boolean flag; enables logging for all pairs
        config.logFile = true;
        break;
      case '--wallet-index':
        (config.walletIndex || (config.walletIndex = [])).push(parseInt(args[++i]));
        break;
      case '--help':
        console.log(`
Usage: node index.js [options]

Options:
  --chain <chain>              Chain to use (default: mainnet)
  --token1 <address>           First token address (required)
  --token2 <address>           Second token address (required)
  --pool-address <address>     Uniswap pool address (required)
  --require-lido               Require Lido functionality (default: false)
  --time-window <days>         Time window for signal calculation (default: 7)
  --high-percentile <number>   High percentile threshold (default: 95)
  --low-percentile <number>    Lower percentile threshold (default: 5)
  --safety-margin <percent>    Safety buffer subtracted from liquidation LTV (default: 2.0)
  --rounding-margin <percent>  Rounding buffer subtracted from collateral LTV (default: 0.1)
  --target-num-trades <int>    Number of leverage cycles to derive target LTV (default: 3)
  --approve-token             Approve per-swap (legacy behavior). Default: pre-approve at startup (false)
  --rolling-rate-limit-period <sec>    Rolling window in seconds for RPC/WS limiter (default: 1)
  --rolling-rate-limit-num-request <n> Max requests allowed in the window (default: 15)
  --bin-size <sec>             Bin size in seconds (default: 60)
  --wallet-index <int>         Wallet index from WALLETS_JSON to use (repeat per pair)
  --log-file                   Enable log files for all pairs
  --help                       Show this help message

Examples:
  # WETH/WSTETH pair with Lido and custom margins and trades
  node index.js --chain base --token1 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 --token2 0x4200000000000000000000000000000000000006 --pool-address 0x20E068D76f9E90b90604500B84c7e19dCB923e7e --require-lido --safety-margin 2 --rounding-margin 0.1 --target-num-trades 3

  # Generic pair without Lido
  node index.js --chain mainnet --token1 0xA0b86a33E6441b8c4C8D7d3C3Bc0C8c8c8c8c8c8 --token2 0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984 --pool-address 0x0987654321098765432109876543210987654321

  # Two pairs, same wallet but different chains
  node index.js --chain arbitrum --wallet-index 0 --token1 0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9 --token2 0xaf88d065e77c8cC2239327C5EDb3A432268e5831 --pool-address 0xbE3aD6a5669Dc0B8b12FeBC03608860C31E2eef6 --high-percentile 60 --low-percentile 40 --bin-size 120 
                --chain base     --wallet-index 0 --token1 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 --token2 0x4200000000000000000000000000000000000006 --pool-address 0x20E068D76f9E90b90604500B84c7e19dCB923e7e --high-percentile 60 --low-percentile 40 --bin-size 120
        `);
        process.exit(0);
        break;
    }
  }

  // Validate required arguments
  if (!config.chain || !config.token1 || !config.token2 || !config.poolAddress) {
    console.error('Error: --chain, --token1, --token2, and --pool-address are required');
    process.exit(1);
  }

  return config;
}

async function main() {
  const config = parseArgs();
  // Establish outermost run directory using program start timestamp
  const runRootDir = path.resolve(process.cwd(), formatStartTimestamp());
  try { fs.mkdirSync(runRootDir, { recursive: true }); } catch {
    console.error(`[Main] Failed to create run directory: ${runRootDir}`);
    process.exit(1);
  }
  
  // Initialize global rolling rate limiter for RPC/WS
  initRateLimiter({
    periodMs: Math.max(1, Math.round((config.rollingRateLimitPeriodSec || 1) * 1000)),
    maxInPeriod: Math.max(1, Number(config.rollingRateLimitNumRequest || 15))
  });

  // Install pair-aware console logger
  installConsoleIntercept();

  // Parse multi-pair arguments
  const chainArr = toArray(config.chain);
  const token1Arr = toArray(config.token1);
  const token2Arr = toArray(config.token2);
  const poolArr   = toArray(config.poolAddress);
  const pairCount = Math.max(chainArr.length, token1Arr.length, token2Arr.length, poolArr.length);
  if (!(pairCount > 0)) {
    console.error('Error: at least one set of --chain, --token1, --token2, --pool-address is required');
    process.exit(1);
  }
  if (chainArr.length !== pairCount || token1Arr.length !== pairCount || token2Arr.length !== pairCount || poolArr.length !== pairCount) {
    console.error('Error: --chain, --token1, --token2, and --pool-address must have the same number of entries');
    process.exit(1);
  }

  // Expand per-pair options, repeating last provided value when shorter
  const highPctArr = repeatToLength(config.highPercentile ?? 95, pairCount).map(Number);
  const lowPctArr  = repeatToLength(config.lowPercentile  ?? 5,  pairCount).map(Number);
  const binSizeArr = repeatToLength(config.binSize ?? 60, pairCount).map(Number);
  const requireLidoArr = repeatToLength(config.requireLido ?? false, pairCount).map(Boolean);

  // Resolve URLs and addresses for all chains
  for (let i = 0; i < pairCount; i++) {
    const chain = chainArr[i];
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
    if (!address[chain]?.aave?.poolProxy) {
      console.error(`[Main] Missing Aave pool proxy address for chain ${chain}`);
      process.exit(1);
    }
  }

  // Provider array for all pairs (shared rate limiting RPC queue via wrap)
  const providerArr = chainArr.map(chain => new JsonRpcProvider(rpcUrl[chain]));
  providerArr.forEach(provider => wrapProviderSend(provider, { queueName: "default" }));

  // Wallets and selection
  const wallets = parseWalletsFromEnv();
  const walletIndexArr = (config.walletIndex && config.walletIndex.length > 0)
    ? repeatToLength(config.walletIndex.map(Number), pairCount)
    : Array.from({ length: pairCount }, (_, i) => i);

  // Validate wallet indices
  if (walletIndexArr.some(idx => !Number.isInteger(idx) || idx < 0)) {
    console.error('[Main] Invalid --wallet-index: must be non-negative integers');
    process.exit(1);
  }
  const maxWalletIndex = Math.max(...walletIndexArr);
  if (Number.isFinite(maxWalletIndex) && (maxWalletIndex + 1 > wallets.length)) {
    console.error(`[Main] Wallet index out of range: max index ${maxWalletIndex}, available wallets ${wallets.length}`);
    process.exit(1);
  }
  // Ensure no duplicate (chain, index) combinations
  const seenCombo = new Set();
  for (let i = 0; i < pairCount; i++) {
    const key = `${chainArr[i]}|${walletIndexArr[i]}`;
    if (seenCombo.has(key)) {
      console.error(`[Main] Duplicate (chain, walletIndex) not allowed: ${key}`);
      process.exit(1);
    }
    seenCombo.add(key);
  }

  const walletArr = walletIndexArr.map((wIdx, i) => new Wallet(wallets[wIdx].sk, providerArr[i]));

  async function runPair(i) {
    const pairPrefix = `[Pair ${i}]`;

    const cfg = {
      chain: config.chain[i],
      pk: walletArr[i].address,
      signer: walletArr[i],
      token1: token1Arr[i],
      token2: token2Arr[i],
      requireLido: Boolean(requireLidoArr[i]),
      poolAddress: poolArr[i],
      timeWindowDays: config.timeWindowDays,
      highPercentile: highPctArr[i],
      lowPercentile: lowPctArr[i],
      approveToken: config.approveToken,
      safetyMarginPercent: config.safetyMarginPercent,
      roundingMarginPercent: config.roundingMarginPercent,
      targetNumTrades: config.targetNumTrades,
      rollingRateLimitPeriodSec: config.rollingRateLimitPeriodSec,
      rollingRateLimitNumRequest: config.rollingRateLimitNumRequest,
      binSize: binSizeArr[i],
      binOffsetSec: Math.floor((Number(binSizeArr[i]) || 60) / pairCount * i) % (Number(binSizeArr[i]) || 60),
      queueName: `runSignal-${i}`, // debouncing signal queue for each pair
    };

    // Initialize token contracts to derive symbol-based paths
    console.log(`[Pair ${i}] [Main] Initializing token contracts...`);
    try {
      cfg.tokenContracts = await initializeTokenContracts(cfg.token1, cfg.token2, cfg.signer);
      console.log(`[Pair ${i}] [Main] Token contracts initialized: ${cfg.tokenContracts.token1Symbol}/${cfg.tokenContracts.token2Symbol}`);
    } catch (error) {
      console.error(`[Pair ${i}] [Main] Failed to initialize token contracts:`, error);
      process.exit(1);
    }

    // Create per-pair data directory under run root (timestamp/chain_token1_token2/data)
    const pairFolder = `${cfg.chain}_${cfg.tokenContracts.token1Symbol}_${cfg.tokenContracts.token2Symbol}`;
    const dataDir = path.join(runRootDir, pairFolder, 'data');
    try { fs.mkdirSync(dataDir, { recursive: true }); } catch {
      console.error(`[Pair ${i}] [Main] Failed to create data directory: ${dataDir}`);
      process.exit(1);
    }

    // Resolve optional log file path under run root (timestamp/chain_token1_token2/log/<basename>)
    const logDir = path.join(runRootDir, pairFolder, 'log');
    const maybeLogPath = config.logFile
      ? path.join(logDir, `${cfg.chain}_${cfg.tokenContracts.token1Symbol}_${cfg.tokenContracts.token2Symbol}_log.txt`)
      : null;
    if (maybeLogPath) {
      try { fs.mkdirSync(logDir, { recursive: true }); } catch {}
      console.log(`[Pair ${i}] [Main] Logging to file: ${maybeLogPath}`);
    }

    // Prepare RPC CSV streams if logging is enabled
    let rpcStream = null;
    let rpcErrStream = null;
    if (config.logFile) {
      try { fs.mkdirSync(logDir, { recursive: true }); } catch {}
      const rpcPath = path.join(logDir, `${cfg.chain}_${cfg.tokenContracts.token1Symbol}_${cfg.tokenContracts.token2Symbol}_rpc.csv`);
      const rpcErrPath = path.join(logDir, `${cfg.chain}_${cfg.tokenContracts.token1Symbol}_${cfg.tokenContracts.token2Symbol}_rpc_err.csv`);
      if (!fs.existsSync(rpcPath)) fs.writeFileSync(rpcPath, 'method,ms\n', 'utf8'); // CSV header for logging successful RPC calls
      if (!fs.existsSync(rpcErrPath)) fs.writeFileSync(rpcErrPath, 'method,ms,err\n', 'utf8'); // CSV header for logging RPC errors
      rpcStream = fs.createWriteStream(rpcPath, { flags: 'a' });
      rpcErrStream = fs.createWriteStream(rpcErrPath, { flags: 'a' });
    }

    // File names per pair within data directory
    const baseSwapName = `${cfg.chain}_${cfg.tokenContracts.token1Symbol}_${cfg.tokenContracts.token2Symbol}_swap.ndjson`;
    cfg.swapFilePath = path.join(dataDir, baseSwapName);
    cfg.cleanFilePath = path.join(dataDir, `${baseSwapName}_clean.ndjson`);
    cfg.ratioFilePath = path.join(dataDir, `${baseSwapName}_ratio.txt`);

    // Single logger context with stream if provided
    await runWithLoggerContext({ prefix: pairPrefix, stream: createFileStream(maybeLogPath), rpcStream, rpcErrStream }, async () => {
      try {
        console.log(`[Main] Initializing Aave contracts for ${cfg.chain}...`);
        const poolProxyAddress = address[cfg.chain].aave.poolProxy;
        const aaveContracts = await initializeAaveContracts(
          poolProxyAddress,
          cfg.signer,
          cfg.tokenContracts.addresses.token1,
          cfg.tokenContracts.addresses.token2
        );
        cfg.aaveContracts = aaveContracts;
        console.log(`[Main] Aave contracts initialized`);

        const safetyMarginBps = Math.max(0, Math.round((cfg.safetyMarginPercent ?? 2.0) * 100));
        const roundingMarginBps = Math.max(0, Math.round((cfg.roundingMarginPercent ?? 0.1) * 100));
        if (aaveContracts.tokenLtvs) {
          const t1 = aaveContracts.tokenLtvs.token1;
          const t2 = aaveContracts.tokenLtvs.token2;
          if (t1) {
            const token1TradingBps = Math.max(0, Math.min(Number(t1.liquidationLtv) - safetyMarginBps, Number(t1.borrowLtv) - roundingMarginBps));
            cfg.token1TradingLTV = token1TradingBps / 10000;
          } else cfg.token1TradingLTV = 0.7;
          if (t2) {
            const token2TradingBps = Math.max(0, Math.min(Number(t2.liquidationLtv) - safetyMarginBps, Number(t2.borrowLtv) - roundingMarginBps));
            cfg.token2TradingLTV = token2TradingBps / 10000;
          } else cfg.token2TradingLTV = 0.7;
        } else {
          cfg.token1TradingLTV = cfg.token1TradingLTV ?? 0.7;
          cfg.token2TradingLTV = cfg.token2TradingLTV ?? 0.7;
        }
        console.log(`[Main] Trading LTVs derived: ${cfg.token1TradingLTV * 100}% / ${cfg.token2TradingLTV * 100}%`);
      } catch (error) {
        console.error('[Main] Failed to initialize Aave contracts:', error);
        process.exit(1);
      }

      try {
        cfg.positionData = await checkPosition(cfg.tokenContracts, cfg.signer.address, cfg.aaveContracts);
      } catch (error) {
        console.error('[Main] Failed to check initial position:', error);
        process.exit(1);
      }

      try {
        cfg.token1TargetLTV = calculateTargetLtv(cfg.token1TradingLTV, cfg.targetNumTrades);
        cfg.token2TargetLTV = calculateTargetLtv(cfg.token2TradingLTV, cfg.targetNumTrades);
        console.log(`[Main] Target LTVs derived: ${(cfg.token1TargetLTV * 100).toFixed(2)}% / ${(cfg.token2TargetLTV * 100).toFixed(2)}%`);
      } catch (e) {
        console.error('[Main] Failed to derive target LTVs:', e);
        process.exit(1);
      }

      if (!cfg.approveToken) {
        try {
          const token1 = new Contract(cfg.tokenContracts.addresses.token1, erc20Abi, cfg.signer);
          const token2 = new Contract(cfg.tokenContracts.addresses.token2, erc20Abi, cfg.signer);
          const aaveSpender = address[cfg.chain]?.aave?.poolProxy;
          const aggregatorSpender = kyberApprovalAddress();
          const spenders = [aaveSpender, aggregatorSpender].filter(Boolean);
          console.log(`[Main] Pre-approving if needed for: ${spenders.join(', ')}`);
          const HALF_MAX = MaxUint256 / 2n;
          for (const spender of spenders) {
            const token1Allowance = await retry(() => token1.allowance(cfg.signer.address, spender), { onRetry: (err, attempt) => console.error(pairPrefix, `token1.allowance retry ${attempt}:`, err?.message || err) });
            if (token1Allowance <= HALF_MAX) {
              await retry(async () => { const tx = await token1.approve(spender, MaxUint256); await tx.wait(); }, { onRetry: (err, attempt) => console.error(pairPrefix, `approve token1 retry ${attempt}:`, err) });
            }
            const token2Allowance = await retry(() => token2.allowance(cfg.signer.address, spender), { onRetry: (err, attempt) => console.error(pairPrefix, `token2.allowance retry ${attempt}:`, err?.message || err) });
            if (token2Allowance <= HALF_MAX) {
              await retry(async () => { const tx = await token2.approve(spender, MaxUint256); await tx.wait(); }, { onRetry: (err, attempt) => console.error(pairPrefix, `approve token2 retry ${attempt}:`, err) });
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
        historicalSwaps = await fetchHistorical(
          cfg.swapFilePath,
          cfg.poolAddress,
          cfg.timeWindowDays,
          cfg.chain,
        );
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
            lidoPrice:        rec.totalShares ? Number(rec.totalPooledEther) / Number(rec.totalShares) : 0
          }));
          console.log(`[Main] Loaded ${historicalLido.length} historical Lido records.`);
        } catch (err) {
          console.error('[Main] Failed to fetch historical Lido:', err);
          throw err;
        }
      } else {
        console.log(`[Main] Running in non-Lido mode`);
      }

      historicalSwaps.forEach(s => {
        s.timestamp = Number(s.timestamp);
        const sqrtPrice = Number(s.sqrtPriceX96);
        s.midPrice = 1 / (Math.pow(sqrtPrice / Math.pow(2, 96), 2));
      });

      const executor = new Executor(historicalSwaps, historicalLido, executeMeanRevertSignal, cfg);
      try { if (executor.ready) await executor.ready; } catch (err) { console.error('Failed to initialize executor:', err); throw err; }

      subscribeSwaps(async swap => {
        executor.emit("newSwap", swap);
      }, cfg.poolAddress, cfg.chain);

    }); // end single logger context

  }

  // Kick off all pairs
  console.log(`[Main] Starting ${pairCount} pair(s) on chain ${config.chain}`);
  await Promise.all(Array.from({ length: pairCount }, (_, i) => runPair(i)));
}

main().catch(console.error);
