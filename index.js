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
import { retry } from './services/retry.js';
import { initRateLimiter, scheduleRpc } from './services/rateLimiter.js';
import { checkPosition } from "./services/utils.js";

// where we persist our history
const LIDO_FILE = process.env.LIDO_FILE || path.join(__dirname, "lidoHistory.ndjson");

// CLI argument parsing
function parseArgs() {
  const args = process.argv.slice(2);
  const config = {
    chain: 'mainnet',
    token1: null,
    token2: null,
    requireLido: false,
    poolAddress: null,
    timeWindowDays: 7,
    highPercentile: 95,
    lowPercentile: 5,
    approveToken: false,

    safetyMarginPercent: 2.0,
    roundingMarginPercent: 0.1,
    // number of leverage cycles used to derive target LTV
    targetNumTrades: 3,

    // rate limit defaults
    rollingRateLimitPeriodSec: 1,
    rollingRateLimitNumRequest: 15,

    // signal/clean interval (seconds)
    binSize: 60
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--chain':
        config.chain = args[++i];
        break;
      case '--token1':
        config.token1 = args[++i];
        break;
      case '--token2':
        config.token2 = args[++i];
        break;
      case '--require-lido':
        config.requireLido = true;
        break;
      case '--pool-address':
        config.poolAddress = args[++i];
        break;
      case '--time-window':
        config.timeWindowDays = parseInt(args[++i]);
        break;
      case '--high-percentile':
        config.highPercentile = parseInt(args[++i]);
        break;
      case '--low-percentile':
        config.lowPercentile = parseInt(args[++i]);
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
        config.binSize = parseInt(args[++i]);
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
  --help                       Show this help message

Examples:
  # WETH/WSTETH pair with Lido and custom margins and trades
  node index.js --chain base --token1 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 --token2 0x4200000000000000000000000000000000000006 --pool-address 0x20E068D76f9E90b90604500B84c7e19dCB923e7e --require-lido --safety-margin 2 --rounding-margin 0.1 --target-num-trades 3

  # Generic pair without Lido
  node index.js --chain mainnet --token1 0xA0b86a33E6441b8c4C8D7d3C3Bc0C8c8c8c8c8c8 --token2 0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984 --pool-address 0x0987654321098765432109876543210987654321
        `);
        process.exit(0);
        break;
    }
  }

  // Validate required arguments
  if (!config.token1 || !config.token2 || !config.poolAddress) {
    console.error('Error: --token1, --token2, and --pool-address are required');
    process.exit(1);
  }

  return config;
}

async function main() {
  const config = parseArgs();
  
  // Initialize global rolling rate limiter for RPC/WS
  initRateLimiter({
    periodMs: Math.max(1, Math.round((config.rollingRateLimitPeriodSec || 1) * 1000)),
    maxInPeriod: Math.max(1, Number(config.rollingRateLimitNumRequest || 15))
  });

  console.log(`[Main] Starting with configuration:`, config);

  // Resolve URLs and addresses for the chosen chain
  if (!rpcUrl[config.chain]) {
    console.error(`[Main] Missing RPC URL for chain ${config.chain}`);
    process.exit(1);
  }
  if (!wsUrl[config.chain]) {
    console.error(`[Main] Missing WebSocket URL for chain ${config.chain}`);
    process.exit(1);
  }
  if (!uniswapSubgraphUrl[config.chain]) {
    console.error(`[Main] Missing Uniswap Subgraph URL for chain ${config.chain}`);
    process.exit(1);
  }
  if (!address[config.chain]?.aave?.poolProxy) {
    console.error(`[Main] Missing Aave pool proxy address for chain ${config.chain}`);
    process.exit(1);
  }

  // Create provider and signer
  const SK = process.env.TEST_USER_SK; // reuse wallet secret if available
  if (!SK) {
    console.error('[Main] SK not set');
    process.exit(1);
  } 
  const provider = new JsonRpcProvider(rpcUrl[config.chain]);
  const signer = new Wallet(SK, provider);

  // Initialize token contracts using helper function
  try {
    console.log(`[Main] Initializing token contracts...`);
    // Initialize with signing provider
    config.tokenContracts = await initializeTokenContracts(config.token1, config.token2, signer);
    
    console.log(`[Main] Token contracts initialized successfully`);
    console.log(`[Main] - ${config.tokenContracts.token1Symbol}(${config.tokenContracts.token1Decimals} decimals): ${config.tokenContracts.addresses.token1}`);
    console.log(`[Main] - ${config.tokenContracts.token2Symbol}(${config.tokenContracts.token2Decimals} decimals): ${config.tokenContracts.addresses.token2}`);
  } catch (error) {
    console.error(`[Main] Failed to initialize token contracts:`, error);
    process.exit(1);
  }

  // Initialize Aave contracts (only for supported chains)
  try {
    console.log(`[Main] Initializing Aave contracts for ${config.chain}...`);
    
    const poolProxyAddress = address[config.chain].aave.poolProxy;
    const aaveContracts = await initializeAaveContracts(
      poolProxyAddress,
      signer,
      config.tokenContracts.addresses.token1,
      config.tokenContracts.addresses.token2
    );
    
    config.aaveContracts = aaveContracts;
    
    console.log(`[Main] Aave contracts initialized successfully`);
    console.log(`[Main] - Pool: ${aaveContracts.addresses.poolProxy}`);
    console.log(`[Main] - AddressesProvider: ${aaveContracts.addresses.addressesProvider}`);
    console.log(`[Main] - Oracle: ${aaveContracts.addresses.oracle}`);
    console.log(`[Main] - DataProvider: ${aaveContracts.addresses.dataProvider}`);

    // Compute trading LTVs from Aave reserve configuration (basis points)
    const safetyMarginBps = Math.max(0, Math.round((config.safetyMarginPercent ?? 2.0) * 100));
    const roundingMarginBps = Math.max(0, Math.round((config.roundingMarginPercent ?? 0.1) * 100));

    if (aaveContracts.tokenLtvs) {
      const t1 = aaveContracts.tokenLtvs.token1;
      const t2 = aaveContracts.tokenLtvs.token2;

      if (t1) {
        const token1LtvBps = Number(t1.borrowLtv);
        const token1LiqBps = Number(t1.liquidationLtv);
        const token1TradingBps = Math.max(0, Math.min(token1LiqBps - safetyMarginBps, token1LtvBps - roundingMarginBps));
        config.token1TradingLTV = token1TradingBps / 10000;
        console.log(`[Main] Token1 Aave LTVs (bps): collateral=${token1LtvBps}, liquidation=${token1LiqBps}`);
        console.log(`[Main] Token1 trading LTV computed (bps): ${token1TradingBps} -> ${(config.token1TradingLTV * 100).toFixed(2)}%`);
      } else {
        config.token1TradingLTV = 0.7;
        console.warn('[Main] Token1 Aave LTVs missing; defaulting trading LTV to 0.7');
      }

      if (t2) {
        const token2LtvBps = Number(t2.borrowLtv);
        const token2LiqBps = Number(t2.liquidationLtv);
        const token2TradingBps = Math.max(0, Math.min(token2LiqBps - safetyMarginBps, token2LtvBps - roundingMarginBps));
        config.token2TradingLTV = token2TradingBps / 10000;
        console.log(`[Main] Token2 Aave LTVs (bps): collateral=${token2LtvBps}, liquidation=${token2LiqBps}`);
        console.log(`[Main] Token2 trading LTV computed (bps): ${token2TradingBps} -> ${(config.token2TradingLTV * 100).toFixed(2)}%`);
      } else {
        config.token2TradingLTV = 0.7;
        console.warn('[Main] Token2 Aave LTVs missing; defaulting trading LTV to 0.7');
      }
    } else {
      // Fallback in case tokenLtvs not present
      config.token1TradingLTV = config.token1TradingLTV ?? 0.7;
      config.token2TradingLTV = config.token2TradingLTV ?? 0.7;
      console.warn('[Main] Aave token LTVs not available; using default trading LTVs');
    }
    
  } catch (error) {
    console.error(`[Main] Failed to initialize Aave contracts:`, error);
    process.exit(1);
  }

  // Check and cache account position data (token balances and Aave balances)
  try {
    config.positionData = await checkPosition(config.tokenContracts, signer.address, config.aaveContracts);
  } catch (error) {
    console.error(`[Main] Failed to check and cache initial position data:`, error);
    process.exit(1);
  }

  // Derive target LTVs from trading LTVs and targetNumTrades
  try {
    config.token1TargetLTV = calculateTargetLtv(config.token1TradingLTV, config.targetNumTrades);
    config.token2TargetLTV = calculateTargetLtv(config.token2TradingLTV, config.targetNumTrades);
    console.log(`[Main] token1TargetLTV derived: ${(config.token1TargetLTV * 100).toFixed(2)}% (trading=${(config.token1TradingLTV * 100).toFixed(2)}%, trades=${config.targetNumTrades})`);
    console.log(`[Main] token2TargetLTV derived: ${(config.token2TargetLTV * 100).toFixed(2)}% (trading=${(config.token2TradingLTV * 100).toFixed(2)}%, trades=${config.targetNumTrades})`);
  } catch (e) {
    console.error('[Main] Failed to derive target LTVs:', e);
    process.exit(1);
  }

  // Pre-approve unlimited allowances if approveToken is false (gas-saving mode)
  // Approve for: 1) Aave Pool Proxy (deposits/repay), 2) Aggregator router (swaps)
  if (!config.approveToken) {
    try {
      const token1 = new Contract(config.tokenContracts.addresses.token1, erc20Abi, signer);
      const token2 = new Contract(config.tokenContracts.addresses.token2, erc20Abi, signer);

      const aaveSpender = address[config.chain]?.aave?.poolProxy;

      // Get aggregator router address via kyberswap adapter (current default)
      // TODO: make this configurable when we support multiple aggregators
      const aggregatorSpender = kyberApprovalAddress();

      const spenders = [aaveSpender, aggregatorSpender].filter(Boolean);

      console.log(`[Main] Pre-approving unlimited allowances for spenders if allowance is under HALF_MAX:`, spenders);

      const HALF_MAX = MaxUint256 / 2n;

      for (const spender of spenders) {
        console.log(`[Main] Approving ${config.tokenContracts.token1Symbol} for ${spender}`);
        // Check if approved amount is more than half of MAX and if yes, skip approval
        const token1Allowance = await scheduleRpc(() => token1.allowance(signer.address, spender));
        if (token1Allowance > HALF_MAX) {
          console.log(`[Main] ${config.tokenContracts.token1Symbol} already approved for ${spender} in amount ${token1Allowance}, skipping...`);
        } else {
          await retry(async () => {
            const tx = await scheduleRpc(() => token1.approve(spender, MaxUint256));
            await scheduleRpc(() => tx.wait());
          }, {
            retries: 3, // Retry 3 times max or throw error
            delayMs: 500, // First delay between retry is 500ms
            factor: 2, // Delay after the first is 2 times the previous
            onRetry: (err, attempt) => { // Log error after each retry failed
              console.error(`[Main] Attempt ${attempt} failed approving ${config.tokenContracts.token1Symbol} for ${spender}:`, err);
            }
          });
        }

        console.log(`[Main] Approving ${config.tokenContracts.token2Symbol} for ${spender}`);
        // Check if approved amount is more than half of MAX and if yes, skip approval
        const token2Allowance = await scheduleRpc(() => token2.allowance(signer.address, spender));
        if (token2Allowance > HALF_MAX) {
          console.log(`[Main] ${config.tokenContracts.token2Symbol} already approved for ${spender} in amount ${token2Allowance}, skipping...`);
        } else {
          await retry(async () => {
            const tx = await scheduleRpc(() => token2.approve(spender, MaxUint256));
            await scheduleRpc(() => tx.wait());
          }, {
            retries: 3,
            delayMs: 500,
            factor: 2,
            onRetry: (err, attempt) => {
              console.error(`[Main] Attempt ${attempt} failed approving ${config.tokenContracts.token2Symbol} for ${spender}:`, err);
            }
          });
        }
      }
      console.log('[Main] Pre-approval completed');
    } catch (err) {
      // Exit if we failed retrying any of the pre-approvals 3 times.
      console.error('[Main] Pre-approval failed:', err); 
      process.exit(1);
    }
  }

  // Initialize file names
  config.swapFilePath = `univ3${config.chain}_${config.tokenContracts.token1Symbol}_${config.tokenContracts.token2Symbol}.ndjson`;
  config.cleanFilePath = `${config.swapFilePath}_clean.ndjson`;
  config.ratioFilePath = `${config.swapFilePath}_ratio.txt`;

  // Historical swap data from TheGraph.
  // Disk: stored in swapFilePath
  // Memory: same data returned as historicalSwaps
  let historicalSwaps;
  try {
    historicalSwaps = await fetchHistorical(
      config.swapFilePath,
      config.poolAddress,
      config.timeWindowDays,
      config.chain,
    );
    console.log(`[Main] Loaded ${historicalSwaps.length} historical swaps.`);
  } catch (err) {
    console.error('[Main] Failed to fetch historical swaps:', err);
    process.exit(1);
  }

  let historicalLido = null;
  
  if (config.requireLido) {
    // Historical Lido data
    // Disk: stored in LIDO_FILE
    // Memory: same data returned as rawLido
    let rawLido;
    try {
      rawLido = await fetchHistoricalLido(LIDO_FILE, config.timeWindowDays);
      console.log(`[Main] Loaded ${rawLido.length} historical Lido records.`);
    } catch (err) {
      console.error('[Main] Failed to fetch historical Lido:', err);
      process.exit(1);
    }
    
    // Normalize and compute price
    historicalLido = rawLido.map(rec => ({
      timestamp:        Number(rec.blockTime),
      totalPooledEther: Number(rec.totalPooledEther),
      totalShares:      Number(rec.totalShares),
      lidoPrice:        rec.totalShares ? Number(rec.totalPooledEther) / Number(rec.totalShares) : 0
    }));
  } else {
    // Initialize empty Lido data for non-Lido mode
    historicalLido = [];
    console.log(`[Main] Running in non-Lido mode`);
  }

  // Clean historical swaps
  // Same logic needs to be implemented in updateSwapData
  historicalSwaps.forEach(s => {
    s.timestamp = Number(s.timestamp);
    // Calculate midPrice from sqrtPriceX96
    const sqrtPrice = Number(s.sqrtPriceX96);
    s.midPrice = 1 / (Math.pow(sqrtPrice / Math.pow(2, 96), 2));
  });
  
  // Start executor with both datasets
  const executor = new Executor(historicalSwaps, historicalLido, executeMeanRevertSignal, config);
  try {
    if (executor.ready) await executor.ready;
  } catch (err) {
    console.error('[Main] Failed to initialize executor:', err);
    process.exit(1);
  }

  subscribeSwaps(async swap => {
    executor.emit("newSwap", swap);
  }, config.poolAddress, config.chain);
}

main().catch(console.error);
