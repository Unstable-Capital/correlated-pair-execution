/**
 * Pair initialization logic for trading execution.
 * Handles per-pair setup including token contracts, providers, data stores, and subscriptions.
 */

import { ethers, Contract, MaxUint256 } from "ethers";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import readline from "readline";
import { fetchHistorical, fetchHistoricalByBlock } from "./fetchHistorical.js";
import { Executor } from "./executor.js";
import { DataStore } from "./dataStore.js";
import { CleanDataManager } from "./cleanDataManager.js";
import { MinuteBinStrategy } from "./strategies/aggregation/MinuteBinStrategy.js";
import { BlockLastPriceStrategy } from "./strategies/aggregation/BlockLastPriceStrategy.js";
import { createSignalExecutor } from "./SignalExecutor.js";
import { ArithmeticMeanStrategy } from "./strategies/mean/ArithmeticMeanStrategy.js";
import { erc20Abi, uniswapPoolAbi as poolAbi } from "../config/abis/index.js";
import { address } from "../config/addresses.js";
import { parseDetrendSymbols, resolveCurveCoinMapping, fetchPoolFee } from "./pairHelpers.js";
import { TokenService } from "./TokenService.js";
import { getAllApprovalAddresses } from "../aggregator/list.js";
import { retry } from "./retry.js";
import { LendingProviderManager } from "../leverage/providers/index.js";
import { runWithLoggerContext, createFileStream } from "./logger.js";
import { NdjsonLogger } from "./NdjsonLogger.js";
import { getFlashLoanExecutorAddress, rpcUrl } from "../config/urls.js";
import { fetchPosition } from "./utils.js";
import { checkFlashLoanLiquidityForToken, useFlashLoan, FlashLoanExecutor, preApproveFlashLoan } from "../leverage/flashLoan/index.js";
import { getChainAddresses } from "@morpho-org/blue-sdk";
import { chainId as chainIds, avgBlockTimeMs } from "../config/chains.js";
import { getUniswapDirectPoolFee } from "../aggregator/adapters/uniswapDirect.js";
import { getBaselineSlippage } from "../aggregator/slippageConfig.js";

// Resolve __dirname for ES modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);


/**
 * Prompt user to resolve orphan markets (positions in markets not selected as best markets).
 * This can happen when user manually creates positions in REPL and forgets to unwind before exit.
 *
 * @param {Object} params
 * @param {import('../leverage/providers/manager.js').LendingProviderManager} params.manager - Lending provider manager
 * @param {string[]} params.orphanMarkets - List of orphan market IDs
 * @param {Object} params.tokenService - Token service for display
 * @param {string} params.userAddress - User wallet address for position lookup
 * @returns {Promise<'include' | 'repl' | 'exit'>} User's choice
 */
async function promptOrphanMarketResolution({ manager, orphanMarkets, tokenService, userAddress }) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const question = (prompt) => new Promise((resolve) => rl.question(prompt, resolve));

  console.log('\n' + '='.repeat(70));
  console.log('⚠️  ORPHAN POSITIONS DETECTED');
  console.log('='.repeat(70));
  console.log('\nFound positions in markets that are not in the current best markets:');

  for (const marketId of orphanMarkets) {
    const provider = manager.providerMap[marketId];
    if (provider) {
      console.log(`  • ${marketId}`);
      console.log(`    Type: ${provider.marketType}, Protocol: ${provider.protocol}`);
      try {
        const pos = provider.readPosition();

        // For each token slot, show position data
        let foundAnyPosition = false;
        for (const slot of ['token0', 'token1']) {
          const slotData = pos[slot];
          if (!slotData) continue;

          const collateral = Number(slotData.collateral || 0);
          const debt = Number(slotData.debt || 0);
          const asset = Number(slotData.asset || 0);
          const symbol = tokenService.getSymbol(slot);

          // Show all non-zero values
          if (collateral > 0 || debt > 0 || asset > 0) {
            foundAnyPosition = true;
            const parts = [];
            if (collateral > 0) parts.push(`collateral=${collateral.toFixed(6)}`);
            if (debt > 0) parts.push(`debt=${debt.toFixed(6)}`);
            if (asset > 0) parts.push(`asset=${asset.toFixed(6)}`);
            console.log(`    ${symbol}: ${parts.join(', ')}`);
          }
        }

        // If detected as non-zero but no position data shown, log raw data for debugging
        if (!foundAnyPosition) {
          console.log(`    (no visible position - raw data: ${JSON.stringify(pos)})`);
        }
      } catch (err) {
        console.log(`    (position details unavailable: ${err.message})`);
      }
    }
  }

  console.log('\nThese positions need to be unwound before normal operation.');
  if (orphanMarkets.length > 1) {
    console.log(`\n⚠️  NOTE: ${orphanMarkets.length} orphan markets detected. Only one per slot can be`);
    console.log('   active at a time. Use "setmarket" to switch between them for unwinding.');
  }
  console.log('\nOptions:');
  console.log('  1) Include orphan markets and continue');
  console.log('     → Replaces best market selection for affected slots');
  console.log('     → Can unwind via REPL, then use "recompute" to restore optimal markets');
  console.log('  2) Launch REPL to unwind (recommended)');
  console.log('     → Starts in manual mode, no auto-execution');
  console.log('     → Use "unwind" to close positions, "setmarket" to switch orphan markets');
  console.log('     → After unwinding ALL orphans, use "recompute" to restore best markets');
  console.log('  3) Exit\n');

  let choice;
  while (true) {
    const answer = await question('Enter choice (1/2/3): ');
    if (answer === '1') {
      choice = 'include';
      break;
    } else if (answer === '2') {
      choice = 'repl';
      break;
    } else if (answer === '3') {
      choice = 'exit';
      break;
    }
    console.log('Invalid choice. Please enter 1, 2, or 3.');
  }

  rl.close();
  console.log('');
  return choice;
}

/**
 * Pre-approve tokens to all required spenders (protocols, aggregators, earning markets).
 * Consolidates all token approval logic into a single function.
 *
 * @param {Object} params
 * @param {Object} params.cfg - Pair configuration
 * @param {string} params.pairPrefix - Logging prefix for this pair
 */
async function preApproveTokens({ cfg, pairPrefix }) {
  const HALF_MAX = MaxUint256 / 2n;
  const token0 = cfg.tokenService.getContract('token0');
  const token1 = cfg.tokenService.getContract('token1');

  // Collect all spenders: { address, name, tokenSlots (optional - defaults to both) }
  const spenders = [];

  // 1. Aave pool (lending + earning)
  const aaveSpender = address[cfg.chain]?.aave?.poolProxy;
  if (aaveSpender) {
    spenders.push({ address: aaveSpender, name: 'Aave Pool' });
  }

  // 2. Morpho Blue contract (lending)
  const morphoBlueAddress = getChainAddresses(chainIds[cfg.chain])?.morpho;
  if (morphoBlueAddress) {
    spenders.push({ address: morphoBlueAddress, name: 'Morpho Blue' });
  }

  // 3. DEX aggregators (swaps)
  const aggregatorSpenders = getAllApprovalAddresses(cfg.chain);
  for (const addr of aggregatorSpenders) {
    spenders.push({ address: addr, name: `Aggregator` });
  }

  // 4. Morpho earning vaults (supply operations)
  const { bestEarning } = cfg.lendingProviderManager?.bestMarkets || {};
  if (bestEarning) {
    for (const tokenSlot of ['token0', 'token1']) {
      const marketInfo = bestEarning[tokenSlot];
      if (!marketInfo?.id) continue;

      const provider = cfg.lendingProviderManager.providerMap[marketInfo.id];
      if (!provider) continue;

      // Only need vault approval for Morpho vaults (Aave covered by pool approval above)
      if (provider.protocol === 'morpho' && provider.marketType === 'earning') {
        const vaultAddress = provider.signingVaultContract?.target;
        if (vaultAddress) {
          spenders.push({
            address: vaultAddress,
            name: `Morpho Vault (${cfg.tokenService.getSymbol(tokenSlot)})`,
            tokenSlots: [tokenSlot], // Only approve the specific token for this vault
          });
        }
      }
    }
  }

  console.log(`[Pre-Approval] Checking ${spenders.length} spenders...`);

  // Pre-approve tokens to all spenders
  for (const spender of spenders) {
    // Determine which tokens to approve (default: both)
    const tokenSlots = spender.tokenSlots || ['token0', 'token1'];

    for (const slot of tokenSlots) {
      const tokenContract = slot === 'token0' ? token0 : token1;
      const symbol = cfg.tokenService.getSymbol(slot);

      const allowance = await retry(
        () => tokenContract.allowance(cfg.signer.address, spender.address),
        { label: `${pairPrefix} ${symbol} allowance for ${spender.name}` }
      );

      if (allowance <= HALF_MAX) {
        console.log(`[Pre-Approval] Approving ${symbol} to ${spender.name}...`);
        await retry(
          async () => {
            const tx = await tokenContract.approve(spender.address, MaxUint256);
            await tx.wait();
          },
          { label: `${pairPrefix} approve ${symbol} to ${spender.name}` }
        );
      }
    }
  }

  console.log('[Pre-Approval] Token approvals complete');
}

/**
 * Format a timestamp for directory/file naming: YYYYMMDD_HHMMSS
 * @param {Date} d - Date to format (defaults to now)
 * @returns {string} Formatted timestamp string
 */
export function formatStartTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const yyyy = d.getFullYear();
  const mm = pad(d.getMonth() + 1);
  const dd = pad(d.getDate());
  const hh = pad(d.getHours());
  const mi = pad(d.getMinutes());
  const ss = pad(d.getSeconds());
  return `${yyyy}${mm}${dd}_${hh}${mi}${ss}`;
}

/**
 * Verify that configured token addresses match the pool's token0/token1 ordering.
 * @param {object} cfg - Pair configuration with token0, token1, poolAddress, and signer
 * @param {number} pairIndex - Index of the pair for logging
 * @throws {Error} If token ordering doesn't match
 */
async function assertPoolTokenOrdering(cfg, pairIndex) {
  const provider = cfg.signer?.provider;
  if (!provider) throw new Error('Signer provider not initialized');

  const pool = new Contract(cfg.poolAddress, poolAbi, provider);
  const poolToken0 = await retry(() => pool.token0(), {
    label: `[Pair ${pairIndex}] [Main] pool.token0`
  });
  const poolToken1 = await retry(() => pool.token1(), {
    label: `[Pair ${pairIndex}] [Main] pool.token1`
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

/**
 * Initialize a single trading pair with all required components.
 * Sets up token contracts, providers, data stores, and WebSocket subscriptions.
 *
 * @param {object} config - Global configuration object from parseConfig()
 * @param {number} i - Pair index
 * @param {string} runRootDir - Root directory for this run's output
 * @param {Function|null} registerExecutor - Callback to register executor for shutdown
 * @param {import('./rateFetcher.js').RateFetcher|null} sharedRateFetcher - Shared RateFetcher instance (if any pair requires detrending)
 */
export async function initializePair(config, i, runRootDir, registerExecutor = null, sharedRateFetcher = null) {
  const pairCount = config.chain.length;
  const pairPrefix = `[Pair ${i}]`;

  const cfg = {
    pairIndex: i,
    chain: config.chain[i],
    pk: config.wallet[i].address,
    signer: config.wallet[i],
    token0: config.token0[i],
    token1: config.token1[i],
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
    // Threshold configuration (for signal generation)
    thresholdMethod: config.thresholdMethod[i],
    signalBps: config.signalBps[i],
    // Slippage configuration (for swap execution)
    slippageMethod: config.slippageMethod[i],
    executionSignalBpsDiff: config.executionSignalBpsDiff[i],
    // Strategy configuration
    strategyType: config.strategyType[i],
    windowBlocks: config.windowBlocks[i],
    // Manual signal mode (start paused, only accept manual signals)
    manualSignal: config.manualSignal[i],
    // Gas estimation: false = use fixed limits (default), true = estimate gas
    estimateGas: config.estimateGas[i],
    // Skip outlier removal in mean calculation
    skipOutlierRemoval: config.skipOutlierRemoval[i],
    // Quote ranking: true = rank by net-of-gas USD value (uses Chainlink ETH/USD), false = rank by gross output
    quoteNetGas: config.quoteNetGas[i],
    // DEX type: 'uniswap-v3' (default), 'curve', 'fluid-dex'
    dex: config.dex[i] ?? 'uniswap-v3',
    // Borrow direction: which lending directions are expected ('token0', 'token1', 'both')
    borrowDirection: config.borrowDirection?.[i] ?? 'both',
    // Global flags (not per-pair)
    dryRun: config.dryRun ?? false,
    singleCycle: config.singleCycle ?? false,
  };

  // Parse detrend string into { token0: symbolOrNull, token1: symbolOrNull }
  cfg.detrendSymbols = parseDetrendSymbols(
    config.detrend[i], config.token0[i], config.token1[i], config.chain[i],
  );
  const detrendSymbols = cfg.detrendSymbols;
  const requireDetrend = !!(detrendSymbols.token0 || detrendSymbols.token1);

  // Prime nonce cache for first transaction (saves ~3s on first tx of each cycle)
  // This goes through the rate limiter queue and caches the result in the provider closure
  try {
    await cfg.signer.provider.send('eth_getTransactionCount', [cfg.signer.address, 'pending']);
    console.log(`${pairPrefix} [Main] Nonce cache primed for ${cfg.signer.address.slice(0, 10)}...`);
  } catch (err) {
    console.warn(`${pairPrefix} [Main] Failed to prime nonce cache:`, err.message);
  }

  // Log DRY_RUN mode if active
  if (cfg.dryRun) {
    console.log(`[Pair ${i}] [Main] DRY_RUN mode - actions will be computed but NOT executed`);
  }

  // Log manual signal mode if active
  if (cfg.manualSignal) {
    console.log(`[Pair ${i}] [Main] MANUAL SIGNAL mode - automatic signals disabled, use REPL commands`);
  }

  // Initialize TokenService (fetches metadata from chain and creates contract instances)
  console.log(`[Pair ${i}] [Main] Initializing TokenService...`);
  try {
    cfg.tokenService = await TokenService.create(cfg.token0, cfg.token1, cfg.signer);
    console.log(`[Pair ${i}] [Main] TokenService initialized: ${cfg.tokenService}`);
  } catch (error) {
    console.error(`[Pair ${i}] [Main] Failed to initialize TokenService:`, error);
    throw error;
  }

  // Ensure configured token addresses match pool's token0/token1 ordering
  // Only applies to Uniswap V3 pools (Curve/Fluid don't expose token0()/token1() methods)
  if (cfg.dex === 'uniswap-v3') {
    try {
      await assertPoolTokenOrdering(cfg, i);
      console.log(`[Pair ${i}] [Main] Uniswap pool token addresses match config.`);
    } catch (error) {
      console.error(`[Pair ${i}] [Main] Uniswap pool token addresses verification failed:`, error?.message || error);
      throw error;
    }
  } else {
    console.log(`[Pair ${i}] [Main] Skipping pool token ordering check for ${cfg.dex} pool`);
  }

  // Validate slippage config exists for both swap directions (panic early if missing)
  try {
    const sym0 = cfg.tokenService.getSymbol('token0');
    const sym1 = cfg.tokenService.getSymbol('token1');
    getBaselineSlippage(cfg.chain, cfg.token0, cfg.token1);
    getBaselineSlippage(cfg.chain, cfg.token1, cfg.token0);
    console.log(`[Pair ${i}] [Main] Slippage config validated for ${sym0}↔${sym1}`);
  } catch (error) {
    console.error(`[Pair ${i}] [Main] Slippage config validation failed:`, error.message);
    throw error;
  }

  // Create per-pair data directory under run root (timestamp/chain_token0_token1/data)
  const pairFolder = `${cfg.chain}_${cfg.tokenService.getSymbol('token0')}_${cfg.tokenService.getSymbol('token1')}`;
  const dataDir = path.join(runRootDir, pairFolder, 'data');
  try { fs.mkdirSync(dataDir, { recursive: true }); } catch (error) {
    console.error(`[Pair ${i}] [Main] Failed to create data directory: ${dataDir}`);
    throw error;
  }

  // Resolve log directory and create streams only if logging is enabled
  const logDir = path.join(runRootDir, pairFolder, 'log');
  let mainLogStream = null;
  let tradeStream = null;
  let rpcStream = null;
  let rpcErrStream = null;
  let structuredLogger = null;
  if (cfg.logFile) {
    try { fs.mkdirSync(logDir, { recursive: true }); } catch {}
    const mainLogPath = path.join(logDir, `${cfg.chain}_${cfg.tokenService.getSymbol('token0')}_${cfg.tokenService.getSymbol('token1')}_log.txt`);
    console.log(`[Pair ${i}] [Main] Logging to file: ${mainLogPath}`);
    mainLogStream = createFileStream(mainLogPath);

    // Prepare trade log stream (separate from main log)
    const tradeLogPath = path.join(logDir, `${cfg.chain}_${cfg.tokenService.getSymbol('token0')}_${cfg.tokenService.getSymbol('token1')}_trades.txt`);
    tradeStream = createFileStream(tradeLogPath);

    // Prepare RPC CSV streams
    const rpcPath = path.join(logDir, `${cfg.chain}_${cfg.tokenService.getSymbol('token0')}_${cfg.tokenService.getSymbol('token1')}_rpc.csv`);
    const rpcErrPath = path.join(logDir, `${cfg.chain}_${cfg.tokenService.getSymbol('token0')}_${cfg.tokenService.getSymbol('token1')}_rpc_err.csv`);
    if (!fs.existsSync(rpcPath)) fs.writeFileSync(rpcPath, 'timestamp,method,target,selector,txHash,ms\n', 'utf8'); // CSV header for logging successful RPC calls
    if (!fs.existsSync(rpcErrPath)) fs.writeFileSync(rpcErrPath, 'timestamp,method,target,selector,txHash,ms,err\n', 'utf8'); // CSV header for logging RPC errors
    rpcStream = fs.createWriteStream(rpcPath, { flags: 'a' });
    rpcErrStream = fs.createWriteStream(rpcErrPath, { flags: 'a' });

    // Structured NDJSON logger for machine-readable critical path events
    const structuredPath = path.join(logDir, `${cfg.chain}_${cfg.tokenService.getSymbol('token0')}_${cfg.tokenService.getSymbol('token1')}_structured.ndjson`);
    structuredLogger = new NdjsonLogger(structuredPath);

    // Write SESSION_START marker to structured log
    structuredLogger.log({
      t: Date.now(),
      event: 'SESSION_START',
      sessionIndex: config.sessionIndex ?? 0,
      resumed: config.isResuming ?? false,
      config: {
        chain: cfg.chain,
        poolAddress: cfg.poolAddress,
        signalBps: cfg.signalBps,
        windowBlocks: cfg.windowBlocks,
        thresholdMethod: cfg.thresholdMethod,
        slippageMethod: cfg.slippageMethod,
        flashLoan: cfg.flashLoan,
        strategyType: cfg.strategyType,
      },
    });

    // Write SESSION_START marker to text log streams
    const sessionMarker = `--- SESSION START ${new Date().toISOString()} (session ${config.sessionIndex ?? 0}) ---\n`;
    if (mainLogStream) mainLogStream.write(sessionMarker);
    if (tradeStream) tradeStream.write(sessionMarker);
  }

  // File names per pair within data directory
  const baseSwapName = `${cfg.chain}_${cfg.tokenService.getSymbol('token0')}_${cfg.tokenService.getSymbol('token1')}_swap.ndjson`;
  cfg.swapFilePath = path.join(dataDir, baseSwapName);
  cfg.cleanFilePath = path.join(dataDir, `${baseSwapName}_clean.ndjson`);
  cfg.ratioFilePath = path.join(dataDir, `${baseSwapName}_ratio.txt`);

  // Single logger context with streams if provided
  await runWithLoggerContext({ prefix: pairPrefix, stream: mainLogStream, rpcStream, rpcErrStream, tradeStream, structuredLogger }, async () => {
    try {
      // Resolve executor address early so Fluid providers detect executor-owned positions
      const walletIdx = config.walletIndex[i];
      const preExecAddr = getFlashLoanExecutorAddress(cfg.chain, walletIdx);

      // Build LendingProviderManager - fetches wallet + all provider positions in single multicall
      cfg.lendingProviderManager = await LendingProviderManager.build({
        chain: cfg.chain,
        tokenService: cfg.tokenService,
        signingWallet: cfg.signer,
        safetyMarginPercent: cfg.safetyMarginPercent,
        roundingMarginPercent: cfg.roundingMarginPercent,
        targetNumTrades: cfg.targetNumTrades,
        userAddress: cfg.signer.address,
        executorAddress: preExecAddr || null,
      });
      const availableProviders = Object.values(cfg.lendingProviderManager.providerMap)
        .map((p) => p.id)
        .join(', ');
      console.log(`[Main] Lending providers available: ${availableProviders || 'none'}`);

      // Check for orphan markets (positions in markets not in best markets)
      const orphanMarkets = cfg.lendingProviderManager.getOrphanMarkets();
      if (orphanMarkets.length > 0) {
        let choice;
        if (config.commandFile) {
          // Non-interactive mode: auto-include orphans so command-file execution isn't blocked
          console.log(`[Main] Command-file mode: auto-including ${orphanMarkets.length} orphan market(s)`);
          choice = 'include';
        } else {
          choice = await promptOrphanMarketResolution({
            manager: cfg.lendingProviderManager,
            orphanMarkets,
            tokenService: cfg.tokenService,
            userAddress: cfg.signer.address,
          });
        }

        if (choice === 'include') {
          // NOTE: This replaces computed best markets with orphan markets for affected slots
          console.log('[Main] Including orphan markets in best markets...');
          cfg.lendingProviderManager.includeOrphanMarketsInBestMarkets(orphanMarkets);
          console.log('[Main] ⚠️  Orphan markets now active - use "recompute" after unwinding to restore optimal markets');
        } else if (choice === 'repl') {
          // Include orphan markets so they can be operated on
          // NOTE: This temporarily replaces the computed best markets with orphan markets
          console.log('[Main] Including orphan markets for REPL unwind operations...');
          cfg.lendingProviderManager.includeOrphanMarketsInBestMarkets(orphanMarkets);
          // Force manual signal mode so auto-execution doesn't happen
          cfg.manualSignal = true;
          console.log('[Main] Set to MANUAL SIGNAL mode - use REPL to unwind orphan positions');
          console.log('[Main] ⚠️  IMPORTANT: After unwinding, use "recompute" command to restore best markets');
          console.log('[Main] (The orphan markets temporarily replaced the computed best markets)');
        } else {
          console.log('[Main] User chose to exit.');
          process.exit(0);
        }
      }

      // Validate borrowDirection: ensure required borrow markets exist
      const bestBorrow = cfg.lendingProviderManager.bestMarkets?.bestBorrow;
      const dir = cfg.borrowDirection;
      if (dir === 'both' || dir === 'token0') {
        if (!bestBorrow?.token0) {
          throw new Error(`borrowDirection=${dir} requires a borrow market for token0, but none was found`);
        }
      }
      if (dir === 'both' || dir === 'token1') {
        if (!bestBorrow?.token1) {
          throw new Error(`borrowDirection=${dir} requires a borrow market for token1, but none was found`);
        }
      }
      if (dir !== 'both') {
        const missing = dir === 'token0' ? 'token1' : 'token0';
        console.log(`${pairPrefix} [Main] borrowDirection=${dir} — ${missing} borrow signals will be suppressed`);
      }
    } catch (error) {
      console.error(`${pairPrefix} [Main] Failed to initialize lending providers:`, error);
      throw error;
    }

    try {
      // Populate provider caches with initial position data via multicall
      // Also populates flash loan liquidity cache for trading cycle efficiency
      const providers = cfg.lendingProviderManager.getBestMarkets();
      await fetchPosition({
        tokenService: cfg.tokenService,
        userAddress: cfg.signer.address,
        providers,
        signer: cfg.signer,
        lendingProviderManager: cfg.lendingProviderManager,
      });
    } catch (error) {
      console.error('[Main] Failed to fetch initial position:', error);
      throw error;
    }

    const tradingLtvs = cfg.lendingProviderManager.getActiveMarketTradingLtv();
    console.log(`[Main] Trading LTVs derived: ${tradingLtvs.token0 * 100}% / ${tradingLtvs.token1 * 100}%`);

    const targetLtvs = cfg.lendingProviderManager.getActiveMarketTargetLtv();
    console.log(`[Main] Target LTVs derived: ${targetLtvs.token0 * 100}% / ${targetLtvs.token1 * 100}%`);

    // ========== Flash Loan Initialization ==========
    if (cfg.flashLoan !== 'none') {
      console.log(`[Main] Flash loan mode: ${cfg.flashLoan}`);

      // Initialize flash loan executor if configured
      const walletIndex = config.walletIndex[i];
      const csvExecutorAddr = config.flashLoanExecutorAddress[i];
      // Validate CSV address is a real Ethereum address (not "0" from misaligned CSV columns)
      const validCsvAddr = csvExecutorAddr && /^0x[0-9a-fA-F]{40}$/.test(csvExecutorAddr) ? csvExecutorAddr : null;
      let flashLoanExecutorAddress = validCsvAddr || getFlashLoanExecutorAddress(cfg.chain, walletIndex);
      if (!flashLoanExecutorAddress) {
        console.log(`[Pair ${i}] [Main] No executor found for ${cfg.chain} wallet ${walletIndex}, auto-deploying...`);
        try {
          const { ensureExecutorDeployed } = await import('./deployExecutor.js');
          flashLoanExecutorAddress = await ensureExecutorDeployed(
            cfg.chain, walletIndex,
            config.wallet[i].privateKey,
            rpcUrl[cfg.chain],
          );
          console.log(`[Pair ${i}] [Main] Executor deployed: ${flashLoanExecutorAddress}`);
          // Invalidate nonce cache — forge deploy consumed nonces outside ethers/rateLimiter
          if (cfg.signer.provider.invalidateCachedNonce) {
            cfg.signer.provider.invalidateCachedNonce();
          }
          // Re-prime with fresh nonce from RPC
          await cfg.signer.provider.send('eth_getTransactionCount', [cfg.signer.address, 'pending']);
          console.log(`[Pair ${i}] [Main] Nonce cache refreshed after deploy`);
        } catch (err) {
          console.error(`[Pair ${i}] [Main] FlashLoanExecutor deployment failed for ${cfg.chain} wallet ${walletIndex}: ${err.message}`);
          throw err;
        }
      }

      // Verify executor contract is deployed (not an EOA)
      const contractCode = await retry(
        () => cfg.signer.provider.getCode(flashLoanExecutorAddress),
        { label: `[Pair ${i}] FlashLoanExecutor getCode` }
      );
      if (!contractCode || contractCode === '0x') {
        throw new Error(
          `FlashLoanExecutor not deployed at ${flashLoanExecutorAddress} on ${cfg.chain}. ` +
          `Deploy the contract or set FLASH_LOAN_EXECUTOR_ADDRESS_${cfg.chain.toUpperCase()}.`
        );
      }

      cfg.flashLoanExecutor = new FlashLoanExecutor(flashLoanExecutorAddress, cfg.signer);
      console.log(`[Main] FlashLoanExecutor initialized at ${flashLoanExecutorAddress} on ${cfg.chain}`);

      // Propagate executor address to Fluid providers so they can query executor-owned positions
      cfg.lendingProviderManager.setExecutorAddress(flashLoanExecutorAddress);

      // Re-fetch positions including executor-owned Fluid NFTs.
      // The initial fetchPosition() ran BEFORE the executor was known,
      // so Fluid providers couldn't filter getAllVaultPositions() by executor owner.
      // After setExecutorAddress(), readPosition() will match executor-owned positions.
      await fetchPosition({
        tokenService: cfg.tokenService,
        userAddress: cfg.signer.address,
        providers: cfg.lendingProviderManager.getBestMarkets(),
        signer: cfg.signer,
        lendingProviderManager: cfg.lendingProviderManager,
      });

      // Skip liquidity check in manual signal mode (e.g., orphan recovery) - user is just unwinding
      if (cfg.manualSignal) {
        console.log(`[Main] Skipping flash loan liquidity check (manual signal mode)`);
      } else {
        // Check liquidity for configured tokens
        const tokensToCheck = [];
        if (useFlashLoan(cfg.flashLoan, 'token0')) {
          tokensToCheck.push({ slot: 'token0', address: cfg.tokenService.getAddress('token0') });
        }
        if (useFlashLoan(cfg.flashLoan, 'token1')) {
          tokensToCheck.push({ slot: 'token1', address: cfg.tokenService.getAddress('token1') });
        }

        // Calculate max trade size for each token
        // maxTradeSize = maxLeverage × netTotalAssetUSD (in token terms)
        const totalPos = cfg.lendingProviderManager.readAggregatedPosition({ userAddress: cfg.signer.address });
        for (const { slot, address: tokenAddress } of tokensToCheck) {
          const tradingLtv = tradingLtvs[slot];
          if (!tradingLtv) {
            throw new Error(`No trading LTV for ${slot} but flashLoan=${cfg.flashLoan} includes it — flashLoan must match borrowDirection`);
          }

          const maxLeverage = 1 / (1 - tradingLtv);
          const tokenPos = totalPos[slot];
          const otherSlot = slot === 'token0' ? 'token1' : 'token0';
          const otherPos = totalPos[otherSlot];

          // Validate price data exists
          if (tokenPos?.usdPrice == null) {
            throw new Error(`Missing USD price for ${slot}, cannot check flash loan liquidity`);
          }
          if (otherPos?.usdPrice == null) {
            throw new Error(`Missing USD price for ${otherSlot}, cannot check flash loan liquidity`);
          }

          // Calculate net USD value
          const tokenPriceUsd = Number(tokenPos.usdPrice);
          const walletBalance = await cfg.tokenService.getContract(slot).balanceOf(cfg.signer.address);
          const walletBalanceNum = Number(ethers.formatUnits(
            walletBalance,
            cfg.tokenService.getDecimals(slot)
          ));

          // Position fields may be undefined/null if no position exists - use ?? for nullish only
          const netTokenValue = walletBalanceNum +
            Number(tokenPos.collateral ?? 0) +
            Number(tokenPos.asset ?? 0) -
            Number(tokenPos.debt ?? 0);

          const tokenNetUsd = netTokenValue * tokenPriceUsd;

          // Calculate total position net value (both tokens combined in USD)
          const otherSlotWalletBalance = await cfg.tokenService.getContract(otherSlot).balanceOf(cfg.signer.address);
          const otherSlotWalletBalanceNum = Number(ethers.formatUnits(
            otherSlotWalletBalance,
            cfg.tokenService.getDecimals(otherSlot)
          ));
          const otherNetTokenValue = otherSlotWalletBalanceNum +
            Number(otherPos.collateral ?? 0) +
            Number(otherPos.asset ?? 0) -
            Number(otherPos.debt ?? 0);
          const otherPriceUsd = Number(otherPos.usdPrice);
          const otherNetUsd = otherNetTokenValue * otherPriceUsd;

          // Total net value across both tokens (should always be positive for healthy position)
          const totalNetUsd = tokenNetUsd + otherNetUsd;

          if (totalNetUsd <= 0) {
            throw new Error(`${slot}: Total net position value is ${totalNetUsd.toFixed(2)} USD (unhealthy position)`);
          }

          const maxTradeSizeUsd = maxLeverage * totalNetUsd;

          // Convert to debt token (the other slot) for flash loan
          const debtPriceUsd = Number(otherPos.usdPrice);
          if (debtPriceUsd <= 0) {
            throw new Error(`Invalid debt price for ${otherSlot}: ${debtPriceUsd}`);
          }
          const maxTradeSize = maxTradeSizeUsd / debtPriceUsd;

          const otherDecimals = cfg.tokenService.getDecimals(otherSlot);
          const maxTradeSizeWei = ethers.parseUnits(maxTradeSize.toFixed(otherDecimals), otherDecimals);

          console.log(`[Main] ${slot}: Max trade size = ${maxTradeSize.toFixed(6)} ${otherSlot} ($${maxTradeSizeUsd.toFixed(2)})`);

          // Check liquidity
          const debtTokenAddress = cfg.tokenService.getAddress(otherSlot);
          const liquidityResult = await checkFlashLoanLiquidityForToken(
            debtTokenAddress,
            maxTradeSizeWei.toString(),
            cfg.chain,
            cfg.signer.provider,
            otherDecimals
          );

          if (!liquidityResult.available) {
            throw new Error(`Insufficient flash loan liquidity for ${slot}: ${liquidityResult.error}`);
          }

          console.log(`[Main] ${slot}: ${liquidityResult.provider} has sufficient liquidity (${ethers.formatUnits(liquidityResult.liquidity, otherDecimals)} ${otherSlot})`);

          // Store validated provider to skip redundant liquidity check at execution time
          // Key is the debt token (otherSlot) since that's what we flash loan
          if (!cfg.flashLoanProviders) cfg.flashLoanProviders = {};
          cfg.flashLoanProviders[otherSlot] = liquidityResult.provider.toLowerCase();
        }

        console.log(`[Main] Flash loan startup liquidity check passed`);
        console.log(`[Main] Cached flash loan providers: ${JSON.stringify(cfg.flashLoanProviders)}`);
      }
    }
    // ========== End Flash Loan Initialization ==========

    // ========== Token Pre-Approvals ==========
    // Consolidates approvals for: Aave, Morpho Blue, aggregators, and Morpho vaults
    if (!cfg.approveToken) {
      try {
        await preApproveTokens({ cfg, pairPrefix });
      } catch (err) {
        console.error('[Main] Token pre-approval failed:', err);
        throw err;
      }
    }

    // Flash loan specific pre-approvals (credit delegation, aToken approvals)
    // These are separate because they involve different mechanisms beyond token approvals
    if (cfg.flashLoan !== 'none' && cfg.flashLoanExecutor) {
      try {
        const aavePoolAddress = address[cfg.chain]?.aave?.poolProxy;
        if (aavePoolAddress) {
          await preApproveFlashLoan({
            executorAddress: cfg.flashLoanExecutor.address,
            wallet: cfg.signer,
            chain: cfg.chain,
            token0Address: cfg.tokenService.getAddress('token0'),
            token1Address: cfg.tokenService.getAddress('token1'),
            aavePoolAddress,
            tokenContracts: {
              token0: cfg.tokenService.getContract('token0'),
              token1: cfg.tokenService.getContract('token1'),
            },
            lendingProviderManager: cfg.lendingProviderManager,
            borrowDirection: cfg.borrowDirection,
          });
        }
      } catch (err) {
        console.error(`${pairPrefix} [Main] Flash loan pre-approval failed:`, err);
        throw err;
      }
    }
    // ========== End Pre-Approvals ==========

    // Warm Uniswap pool fee cache to avoid eth_call on first trading cycle
    try {
      await getUniswapDirectPoolFee(cfg.poolAddress, cfg.signer.provider);
    } catch (err) {
      console.warn(`[Main] Failed to warm UniswapDirect cache: ${err.message}`);
    }

    // Create pool adapter early — needed for adapter-aware historical fetch
    // (also reused later for chainWss subscription)
    const { createPoolAdapter } = await import('./poolAdapters/registry.js');
    const dex = config.dex[i] ?? 'uniswap-v3';
    const adapterOpts = {
      token0Address: cfg.token0,
      token1Address: cfg.token1,
      token0Decimals: cfg.tokenService.token0.decimals,
      token1Decimals: cfg.tokenService.token1.decimals,
    };
    // For Curve pools, resolve coinMapping from on-chain coins() to handle multi-coin pools
    if (dex === 'curve') {
      const { coinMapping, poolVariant } = await resolveCurveCoinMapping(
        cfg.poolAddress, cfg.token0, cfg.token1, cfg.signer.provider, ethers,
      );
      adapterOpts.coinMapping = coinMapping;
      adapterOpts.poolVariant = poolVariant;
      console.log(`${pairPrefix} [Main] Curve coin mapping: ${JSON.stringify(coinMapping)}, variant: ${poolVariant}`);
    }
    // Fetch pool fee for non-Uniswap DEXes (used for mid-price adjustment)
    if (dex === 'curve' || dex === 'fluid-dex') {
      adapterOpts.feeRate = await fetchPoolFee(cfg.poolAddress, dex, cfg.signer.provider, ethers);
    }
    const adapter = createPoolAdapter(dex, adapterOpts);
    console.log(`${pairPrefix} [Main] Created ${dex} pool adapter with decimals (${cfg.tokenService.token0.decimals}, ${cfg.tokenService.token1.decimals})`);

    // Historical fetch opts — passed through to adapter.fetchHistoricalSwaps()
    const historyOpts = {
      provider: cfg.signer.provider,
      tokenInfo: {
        token0: { decimals: cfg.tokenService.token0.decimals, address: cfg.token0, symbol: cfg.tokenService.token0.symbol },
        token1: { decimals: cfg.tokenService.token1.decimals, address: cfg.token1, symbol: cfg.tokenService.token1.symbol },
      },
    };

    let historicalSwaps;
    try {
      if (cfg.strategyType === 'blockLastPrice') {
        // For block-based strategy, fetch by block number
        const provider = cfg.signer.provider;
        const currentBlock = await retry(() => provider.getBlockNumber(), {
          label: '[Main] getBlockNumber'
        });
        const startBlock = currentBlock - cfg.windowBlocks;
        console.log(`[Main] Fetching historical swaps from block ${startBlock} to ${currentBlock} (${cfg.windowBlocks} blocks)...`);
        historicalSwaps = await fetchHistoricalByBlock(
          cfg.poolAddress,
          cfg.windowBlocks,
          cfg.chain,
          currentBlock,
          { adapter, ...historyOpts },
        );
      } else {
        // For time-based strategy, fetch by time window
        historicalSwaps = await fetchHistorical(
          cfg.poolAddress,
          cfg.timeWindowDays,
          cfg.chain,
          { adapter, ...historyOpts },
        );
      }
      console.log(`[Main] Loaded ${historicalSwaps.length} historical swaps.`);
    } catch (err) {
      console.error('[Main] Failed to fetch historical swaps:', err);
      throw err;
    }

    // Fetch historical rate data for generic detrending
    let historicalRates = {};
    if (requireDetrend) {
      const { ensureRateCached, readCachedRate } = await import('./rawDataCache/rateCache.js');
      const provider = cfg.signer.provider;
      const currentBlock = await retry(() => provider.getBlockNumber(), {
        label: '[Main] getBlockNumber (rates)'
      });
      const startBlock = cfg.strategyType === 'blockLastPrice'
        ? currentBlock - cfg.windowBlocks
        : currentBlock - Math.ceil((cfg.timeWindowDays * 24 * 3600 * 1000) / (avgBlockTimeMs[chainIds[cfg.chain]] ?? 2000));
      const endBlock = currentBlock;

      for (const sym of [detrendSymbols.token0, detrendSymbols.token1].filter(Boolean)) {
        await ensureRateCached(sym, startBlock, endBlock, cfg.chain, provider);
        historicalRates[sym] = await readCachedRate(sym, startBlock, endBlock, cfg.chain);
        console.log(`[Main] Loaded ${historicalRates[sym].length} historical rate records for ${sym}`);
      }
    }

    // Create DataStore and initialize with historical data.
    // Pass only the window config relevant to the strategy to avoid ambiguity
    // when both windowBlocks and timeWindowDays are present in the CSV.
    const dataStoreConfig = {
      swapFilePath: cfg.swapFilePath,
    };
    if (cfg.strategyType === 'blockLastPrice' && cfg.windowBlocks) {
      dataStoreConfig.windowBlocks = cfg.windowBlocks;
    } else if (cfg.timeWindowDays) {
      dataStoreConfig.timeWindowDays = cfg.timeWindowDays;
    }
    const dataStore = new DataStore(dataStoreConfig);
    dataStore.initialize(historicalSwaps, { rates: historicalRates });

    // Create aggregation strategy based on strategyType
    let aggregationStrategy;
    if (cfg.strategyType === 'blockLastPrice') {
      aggregationStrategy = new BlockLastPriceStrategy({
        windowBlocks: cfg.windowBlocks,
        chainId: chainIds[cfg.chain],
        detrendSymbols,
        feeRate: adapterOpts.feeRate ?? 0,
        structuredLogger,
      });
      console.log(`[Main] Using BlockLastPriceStrategy with ${cfg.windowBlocks} block window`);
    } else {
      aggregationStrategy = new MinuteBinStrategy({
        binSize: cfg.binSize,
        binOffsetSec: cfg.binOffsetSec,
        detrendSymbols,
        feeRate: adapterOpts.feeRate ?? 0,
      });
      console.log(`[Main] Using MinuteBinStrategy with ${cfg.binSize}s bins`);
    }

    // Create CleanDataManager
    const cleanDataManager = new CleanDataManager({
      strategy: aggregationStrategy,
      dataStore,
      cleanFilePath: cfg.cleanFilePath,
      detrendSymbols,
    });

    // Use shared RateFetcher (if detrending)
    const rateFetcher = requireDetrend ? sharedRateFetcher : null;

    // Create SignalExecutor for this pair (each pair has isolated state)
    const meanStrategy = new ArithmeticMeanStrategy({
      skipOutlierRemoval: cfg.skipOutlierRemoval ?? false,
    });

    // Initialize WASM compute module for fast threshold computation
    try {
      const { initWasm } = await import('./strategies/mean/wasmCompute.js');
      const wasm = await initWasm();
      meanStrategy._wasm = wasm;
      console.log(`[Main] WASM compute module ready for pair ${i}`);
    } catch (err) {
      console.warn(`[Main] WASM compute not available, using JS fallback: ${err.message}`);
    }

    const signalExecutor = createSignalExecutor({ meanStrategy });
    console.log(`[Main] SignalExecutor created for pair ${i} (skipOutlierRemoval=${cfg.skipOutlierRemoval ?? false})`);

    // Create Executor (orchestrator)
    // Pass logger context so REPL-initiated cycles also log to file
    const loggerContext = { prefix: pairPrefix, stream: mainLogStream, rpcStream, rpcErrStream, tradeStream, structuredLogger };
    const executor = new Executor({
      dataStore,
      cleanDataManager,
      signalExecutor,
      binSize: cfg.binSize,
      binOffsetSec: cfg.binOffsetSec,
      rateFetcher,
      detrendSymbols,
      queueName: cfg.queueName,
      loggerContext,
      // Pass through all other config for signal execution
      ...cfg,
    });
    try { if (executor.ready) await executor.ready; } catch (err) { console.error('Failed to initialize executor:', err); throw err; }

    // Note: Position data is already cached at lower levels (TokenService and providers)
    // from the build() and fetchPosition() calls above. SignalExecutor will use those caches.

    // Register executor with REPL (includes log streams and label for per-pair management)
    if (registerExecutor) {
      const label = `${cfg.tokenService.getSymbol('token0')}/${cfg.tokenService.getSymbol('token1')}`;
      registerExecutor({
        executor,
        logStream: mainLogStream,
        tradeStream,
        structuredLogger,
        label,
        chain: config.chain[i],
        walletIndex: config.walletIndex[i],
      });
    }

    const wsSub = config.wsBlockSubscriptions[i];
    // Register per-pair structured logger with the shared block subscription
    if (wsSub?.structuredLoggers) {
      wsSub.structuredLoggers.push(structuredLogger);
    }

    // Use shared swap subscription from config (one WSS per chain+pool)
    // For non-Uniswap DEXes, create the subscription now (deferred from configParser because
    // decimals are needed for the adapter and weren't available until TokenService was created)
    // Reuse the adapter created earlier for historical fetch
    let sharedSwapSub = config.swapSubscriptions[i];
    if (!sharedSwapSub && wsSub) {
      sharedSwapSub = wsSub.addSwapPool(cfg.poolAddress, adapter);
      config.swapSubscriptions[i] = sharedSwapSub;
    }
    const swapConsumer = sharedSwapSub.addConsumer(
      async (swap) => { executor.emit("newSwap", swap); },
      { structuredLogger }
    );

    // Store consumer handle for dummy swap injection (manual signal mode)
    executor.swapConsumer = swapConsumer;

    // In manual mode, pause real swaps - only dummy swaps will be processed
    if (cfg.manualSignal) {
      swapConsumer.paused = true;
    }

    // For block-based strategies, listen on HTTP provider for block events
    // (configParser's subscribeBlocks forwards WebSocket blocks to httpProvider.emit("block"))
    if (cfg.strategyType === 'blockLastPrice') {
      config.provider[i].on("block", (blockNumber) => {
        executor.emit("newBlock", blockNumber);
      });
      console.log(`[Main] Subscribed to block events for BlockLastPriceStrategy`);
    }

  }); // end single logger context
}
