#!/usr/bin/env node

/**
 * Block Last Price + Flash Loan + TargetBps Full Pipeline E2E Test
 *
 * Tests the complete signal → position → action flow for the priority trading path:
 *   - WETH/wstETH pair on Base
 *   - BPS signal method (threshold at ±signalBps from mean)
 *   - BlockLastPrice aggregation strategy
 *   - Flash loan execution
 *   - TargetBps slippage (execute at mean ± executionBps)
 *
 * Test Flow:
 *   1. Setup: Initialize components, unwind any existing position → NEUTRAL
 *   2. Round 1: Force TOKEN1_BUY signal → LONG_TOKEN1 → TOKEN1_FULLY_LEVERAGED
 *   3. Round 2: Force TOKEN0_BUY signal → CLOSE_LONG_TOKEN1 → NEUTRAL
 *   4. Cleanup: Verify back to NEUTRAL state
 *
 * Signal Injection Approach:
 *   - Uses SignalExecutor's forcedSignal option to bypass price-based signal calculation
 *   - This avoids outlier detection issues when manipulating prices
 *   - Still validates full execution pipeline (position → action → flash loan)
 *
 * Default Slippage: 0.5% for flash loan operations
 *
 * Usage:
 *   node test/e2e/blockLastPriceFlashLoanTargetBpsTest.js                    # Mainnet test (real funds!)
 *   node test/e2e/blockLastPriceFlashLoanTargetBpsTest.js --fork             # Fork test (safe, for debugging)
 *   node test/e2e/blockLastPriceFlashLoanTargetBpsTest.js --wallet-index 2   # Use specific wallet
 *
 * Environment:
 *   RPC_URL_BASE              Base mainnet RPC URL
 *   WALLETS_JSON              JSON array of wallet objects with 'sk' field
 *   FLASH_LOAN_EXECUTOR_ADDRESS  Deployed FlashLoanExecutor contract
 *   WALLET_INDEX              Wallet index (default: 2)
 */

import { ethers } from 'ethers';
import { config } from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { spawn } from 'child_process';
import os from 'os';
import fs from 'fs';

// Project imports
import { TokenService } from '../../services/TokenService.js';
import { LendingProviderManager } from '../../leverage/providers/index.js';
import { fetchPosition } from '../../services/utils.js';
import { createSignalExecutor } from '../../services/SignalExecutor.js';
import { DataStore } from '../../services/dataStore.js';
import { CleanDataManager } from '../../services/cleanDataManager.js';
import { BlockLastPriceStrategy } from '../../services/strategies/aggregation/BlockLastPriceStrategy.js';
import { fetchHistoricalByBlock } from '../../services/fetchHistorical.js';
import { Signal, Position, Action } from '../../services/constants.js';
import { initRateLimiter, wrapProviderSend } from '../../services/rateLimiter.js';
import { FlashLoanExecutor } from '../../leverage/flashLoan/index.js';
import { retry } from '../../services/retry.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '../..');

// Load .env
config({ path: join(PROJECT_ROOT, '.env') });

// ========== Configuration ==========

const CONFIG = {
  chain: 'base',
  // WETH/wstETH pool on Base (correct pool address)
  poolAddress: '0x20E068D76f9E90b90604500B84c7e19dCB923e7e',
  token0: '0x4200000000000000000000000000000000000006', // WETH
  token1: '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452', // wstETH

  // Priority path configuration
  thresholdMethod: 'bps',
  signalBps: 50,           // Signal at ±0.50% from mean
  slippageMethod: 'targetBps',
  executionBps: 25,        // Execute at ±0.25% from mean
  flashLoan: 'both',       // Use flash loans for both directions

  // Strategy
  strategyType: 'blockLastPrice',
  windowBlocks: 1800,      // ~1 hour on Base (2s blocks)
  requireLido: false,      // Simplified test without Lido ratio

  // Safety
  safetyMarginPercent: 5,
  roundingMarginPercent: 1,
  targetNumTrades: 5,

  // Rate limiting
  rollingRateLimitPeriodSec: 1,
  rollingRateLimitNumRequest: 100,

  // Percentiles (used for stats, not signal in BPS mode)
  highPercentile: 95,
  lowPercentile: 5,
};

// Colors for output
const C = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
};

function log(msg, color = 'reset') {
  console.log(`${C[color]}${msg}${C.reset}`);
}

function logSection(title) {
  console.log('\n' + '═'.repeat(70));
  log(` ${title}`, 'cyan');
  console.log('═'.repeat(70));
}

function logStep(step, msg) {
  console.log(`${C.bold}[Step ${step}]${C.reset} ${msg}`);
}

function logResult(name, passed, details = '') {
  const icon = passed ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`;
  console.log(`  ${icon} ${name}${details ? ` ${C.dim}(${details})${C.reset}` : ''}`);
}

// ========== Anvil Fork Management ==========

async function startAnvil(rpcUrl) {
  return new Promise((resolve, reject) => {
    log('[Fork] Starting Anvil...', 'dim');

    const anvil = spawn('anvil', [
      '--fork-url', rpcUrl,
      '--port', '8545',
      '--gas-price', '1000000',  // 0.001 gwei - matches Base mainnet
      '--silent',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let resolved = false;

    anvil.stdout.on('data', (data) => {
      if (!resolved && data.toString().includes('Listening')) {
        resolved = true;
        log('[Fork] Anvil ready', 'dim');
        resolve(anvil);
      }
    });

    anvil.stderr.on('data', (data) => {
      if (!resolved) {
        console.error(`Anvil error: ${data}`);
      }
    });

    anvil.on('error', (err) => {
      if (!resolved) {
        reject(err);
      }
    });

    // Fallback timeout - wait longer for Anvil to be ready
    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        log('[Fork] Anvil timeout - assuming ready', 'dim');
        resolve(anvil);
      }
    }, 8000);
  });
}

/**
 * Wait for provider to be ready with retries
 */
async function waitForProvider(provider, maxRetries = 10) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      await provider.getBlockNumber();
      return true;
    } catch (err) {
      log(`  Waiting for provider... (attempt ${i + 1}/${maxRetries})`, 'dim');
      await new Promise(r => setTimeout(r, 1000));
    }
  }
  throw new Error('Provider failed to connect after retries');
}

// ========== Wallet Loading ==========

function loadWallet(provider, walletIndex = 2) {
  if (!process.env.WALLETS_JSON) {
    throw new Error('WALLETS_JSON not set');
  }

  const wallets = JSON.parse(process.env.WALLETS_JSON);
  if (!Array.isArray(wallets) || wallets.length <= walletIndex) {
    throw new Error(`Wallet index ${walletIndex} not found`);
  }

  const privateKey = wallets[walletIndex].sk;
  return new ethers.Wallet(privateKey, provider);
}

// ========== Signal Injection ==========
// The SignalExecutor supports a forcedSignal option that bypasses price-based
// signal calculation. This avoids outlier detection issues when manipulating prices.

// ========== Position Display ==========

function displayPosition(position, label) {
  console.log(`\n  ${C.bold}${label}:${C.reset}`);
  console.log(`  ├─ ${position.token0.symbol || 'token0'}:`);
  console.log(`  │   wallet: ${position.token0.wallet?.toFixed(6) || '0'}`);
  console.log(`  │   collateral: ${position.token0.collateral?.toFixed(6) || '0'}`);
  console.log(`  │   debt: ${position.token0.debt?.toFixed(6) || '0'}`);
  console.log(`  │   net: ${position.token0.net?.toFixed(6) || '0'} ($${position.token0.usdNet?.toFixed(2) || '0'})`);
  console.log(`  └─ ${position.token1.symbol || 'token1'}:`);
  console.log(`      wallet: ${position.token1.wallet?.toFixed(6) || '0'}`);
  console.log(`      collateral: ${position.token1.collateral?.toFixed(6) || '0'}`);
  console.log(`      debt: ${position.token1.debt?.toFixed(6) || '0'}`);
  console.log(`      net: ${position.token1.net?.toFixed(6) || '0'} ($${position.token1.usdNet?.toFixed(2) || '0'})`);
}

// ========== Position Unwinding ==========

/**
 * Unwind any existing position to NEUTRAL.
 * Repeatedly checks position and executes deleverage/withdraw until NEUTRAL.
 */
// Minimum USD value to consider a position significant (dust threshold)
const DUST_THRESHOLD_USD = 0.01;

async function unwindToNeutral(signalExecutor, executorConfig, cleanData, tokenService, wallet, lendingProviderManager, maxIterations = 5) {
  log('\n  Unwinding existing position to NEUTRAL...', 'yellow');

  for (let i = 0; i < maxIterations; i++) {
    // Check current position
    const positionData = await fetchPosition({
      tokenService,
      userAddress: wallet.address,
      lendingProviderManager,
    });

    // Determine position state
    const positionState = signalExecutor.stateMachine.determinePosition(
      positionData,
      new Set(lendingProviderManager.nonZeroMarketIds)
    );

    log(`  Iteration ${i + 1}: Position = ${positionState}`, 'dim');

    // Check if position is effectively NEUTRAL (only dust remaining)
    const token0CollateralUsd = Math.abs(positionData.token0?.collateral || 0) * (positionData.token0?.usdPrice || 0);
    const token1CollateralUsd = Math.abs(positionData.token1?.collateral || 0) * (positionData.token1?.usdPrice || 0);
    const token0DebtUsd = Math.abs(positionData.token0?.debt || 0) * (positionData.token0?.usdPrice || 0);
    const token1DebtUsd = Math.abs(positionData.token1?.debt || 0) * (positionData.token1?.usdPrice || 0);

    const totalPositionUsd = token0CollateralUsd + token1CollateralUsd + token0DebtUsd + token1DebtUsd;

    if (positionState === Position.NEUTRAL) {
      log('  ✓ Position is NEUTRAL', 'green');
      return positionData;
    }

    // Treat dust positions as effectively NEUTRAL
    if (totalPositionUsd < DUST_THRESHOLD_USD) {
      log(`  ✓ Position is effectively NEUTRAL (dust: $${totalPositionUsd.toFixed(6)})`, 'green');
      return positionData;
    }

    // Determine signal to unwind (always use TOKEN0_BUY to deleverage TOKEN1 positions, TOKEN1_BUY for TOKEN0)
    let unwindSignal;
    if ([Position.TOKEN1, Position.TOKEN1_FULLY_LEVERAGED, Position.TOKEN1_SUPPLY].includes(positionState)) {
      unwindSignal = Signal.TOKEN0_BUY;
    } else if ([Position.TOKEN0, Position.TOKEN0_FULLY_LEVERAGED, Position.TOKEN0_SUPPLY].includes(positionState)) {
      unwindSignal = Signal.TOKEN1_BUY;
    } else {
      // Error position - let the state machine handle it
      unwindSignal = Signal.TOKEN0_BUY;
    }

    // Execute unwind with forcedSignal (avoids outlier detection issues)
    log(`  Executing unwind with forced signal: ${unwindSignal}`, 'dim');
    signalExecutor.invalidateCaches(executorConfig);

    try {
      const result = await signalExecutor.execute(cleanData, executorConfig, CONFIG.requireLido, {
        dryRun: false,
        forcedSignal: unwindSignal,
      });
      log(`  Unwind result: action=${result.action}, position=${result.position}`, 'dim');
    } catch (err) {
      log(`  Unwind error: ${err.message}`, 'red');
      // Continue trying
    }

    // Small delay for transaction confirmation
    await new Promise(r => setTimeout(r, 2000));
  }

  throw new Error(`Failed to unwind to NEUTRAL after ${maxIterations} iterations`);
}

// ========== Main Test ==========

async function main() {
  const args = process.argv.slice(2);
  const useFork = args.includes('--fork');  // Fork is now opt-in
  const walletIndexArg = args.find(a => a.startsWith('--wallet-index'));
  const walletIndex = walletIndexArg
    ? parseInt(walletIndexArg.split('=')[1] || args[args.indexOf('--wallet-index') + 1])
    : Number(process.env.WALLET_INDEX) || 2;

  log('\n╔══════════════════════════════════════════════════════════════════════╗', 'cyan');
  log('║     Block Last Price + Flash Loan + TargetBps E2E Test               ║', 'cyan');
  log('║                                                                        ║', 'cyan');
  log('║   Priority Path: WETH/wstETH, BPS signal, flash loan, targetBps       ║', 'cyan');
  log('╚══════════════════════════════════════════════════════════════════════╝', 'cyan');

  console.log(`\n  ${C.bold}Configuration:${C.reset}`);
  console.log(`  ├─ Mode: ${useFork ? `${C.green}Fork (safe)${C.reset}` : `${C.yellow}MAINNET (real funds)${C.reset}`}`);
  console.log(`  ├─ Wallet Index: ${walletIndex}`);
  console.log(`  ├─ Signal: ${CONFIG.thresholdMethod} (${CONFIG.signalBps} bps)`);
  console.log(`  ├─ Slippage: ${CONFIG.slippageMethod} (${CONFIG.executionBps} bps)`);
  console.log(`  ├─ Flash Loan: ${CONFIG.flashLoan}`);
  console.log(`  └─ Strategy: ${CONFIG.strategyType} (${CONFIG.windowBlocks} blocks)`);

  if (!useFork) {
    log('\n⚠️  MAINNET MODE - REAL FUNDS WILL BE USED ⚠️', 'yellow');
    log('Use --fork flag for safe testing. Starting in 3 seconds...', 'dim');
    await new Promise(r => setTimeout(r, 3000));
  }

  const rpcUrl = process.env.RPC_URL_BASE;
  if (!rpcUrl) {
    log('\nError: RPC_URL_BASE not set', 'red');
    process.exit(1);
  }

  let anvil = null;
  let provider;
  const results = { passed: 0, failed: 0 };

  try {
    // ========== Step 1: Setup Provider ==========
    logSection('Step 1: Setup');

    if (useFork) {
      anvil = await startAnvil(rpcUrl);
      provider = new ethers.JsonRpcProvider('http://127.0.0.1:8545');
      log('  Using Anvil fork', 'green');
    } else {
      provider = new ethers.JsonRpcProvider(rpcUrl);
      log('  Using mainnet provider', 'yellow');
    }

    // Initialize rate limiter
    initRateLimiter({
      periodMs: CONFIG.rollingRateLimitPeriodSec * 1000,
      maxInPeriod: CONFIG.rollingRateLimitNumRequest,
    });
    wrapProviderSend(provider, { queueName: 'default' });

    // Wait for provider to be ready
    await waitForProvider(provider);
    const blockNumber = await provider.getBlockNumber();
    log(`  Connected at block ${blockNumber}`, 'dim');

    // ========== Step 2: Load Wallet ==========
    logStep(2, `Loading wallet (index ${walletIndex})...`);
    const wallet = loadWallet(provider, walletIndex);
    log(`  Wallet: ${wallet.address}`, 'green');

    // Fund wallet on fork
    if (useFork) {
      await provider.send('anvil_setBalance', [
        wallet.address,
        '0x8AC7230489E80000', // 10 ETH
      ]);
      log(`  Funded wallet with 10 ETH on fork`, 'dim');
    }

    const ethBalance = await provider.getBalance(wallet.address);
    log(`  ETH balance: ${ethers.formatEther(ethBalance)} ETH`, 'dim');

    // ========== Step 3: Initialize Components ==========
    logSection('Step 2: Initialize Components');
    logStep(1, 'Creating TokenService...');

    const tokenService = await TokenService.create(
      CONFIG.token0,
      CONFIG.token1,
      wallet
    );
    log(`  TokenService: ${tokenService.getSymbol('token0')}/${tokenService.getSymbol('token1')}`, 'green');

    // Check wallet balances
    logStep(2, 'Checking wallet position...');
    const walletPosition = await tokenService.fetchPosition(wallet.address);
    log(`  ${tokenService.getSymbol('token0')}: ${walletPosition.token0.wallet}`, 'dim');
    log(`  ${tokenService.getSymbol('token1')}: ${walletPosition.token1.wallet}`, 'dim');

    // Build LendingProviderManager
    logStep(3, 'Building LendingProviderManager...');
    const lendingProviderManager = await LendingProviderManager.build({
      chain: CONFIG.chain,
      tokenService,
      signingWallet: wallet,
      safetyMarginPercent: CONFIG.safetyMarginPercent,
      roundingMarginPercent: CONFIG.roundingMarginPercent,
      targetNumTrades: CONFIG.targetNumTrades,
      walletPosition,
      userAddress: wallet.address,
    });

    log(`  Providers: ${Object.keys(lendingProviderManager.providerMap).length} available`, 'green');
    const bestBorrow = lendingProviderManager.bestMarkets?.bestBorrow;
    log(`  Best borrow: token0=${bestBorrow?.token0?.id}, token1=${bestBorrow?.token1?.id}`, 'dim');

    // Check initial position
    logStep(4, 'Checking full position...');
    const initialPosition = await fetchPosition({
      tokenService,
      userAddress: wallet.address,
      lendingProviderManager,
    });
    displayPosition(initialPosition, 'Initial Position');

    // Initialize FlashLoanExecutor
    logStep(5, 'Initializing FlashLoanExecutor...');
    const flashLoanExecutorAddress = process.env.FLASH_LOAN_EXECUTOR_ADDRESS;
    if (!flashLoanExecutorAddress) {
      throw new Error('FLASH_LOAN_EXECUTOR_ADDRESS not set');
    }
    const flashLoanExecutor = new FlashLoanExecutor(flashLoanExecutorAddress, wallet);
    log(`  FlashLoanExecutor: ${flashLoanExecutorAddress}`, 'green');

    // ========== Step 4: Fetch Historical Data ==========
    logSection('Step 3: Data Pipeline');
    logStep(1, 'Fetching historical data...');

    const currentBlock = await retry(() => provider.getBlockNumber(), { label: 'getBlockNumber' });
    const startBlock = currentBlock - CONFIG.windowBlocks;
    log(`  Fetching blocks ${startBlock} to ${currentBlock} (${CONFIG.windowBlocks} blocks)`, 'dim');

    // Use temp file for historical data
    const tempDir = fs.mkdtempSync(join(os.tmpdir(), 'e2e-test-'));
    const swapFilePath = join(tempDir, 'swaps.ndjson');

    const historicalSwaps = await fetchHistoricalByBlock(
      swapFilePath,
      CONFIG.poolAddress,
      CONFIG.windowBlocks,
      CONFIG.chain,
      currentBlock,
    );
    log(`  Loaded ${historicalSwaps.length} swaps`, 'green');

    if (historicalSwaps.length === 0) {
      throw new Error('No historical swaps found - cannot proceed with test');
    }

    // Build clean data
    logStep(2, 'Building clean data...');

    const lidoFilePath = join(tempDir, 'lido.ndjson');
    fs.writeFileSync(lidoFilePath, '');

    const dataStore = new DataStore({
      swapFilePath,
      lidoFilePath,
      windowBlocks: CONFIG.windowBlocks,
    });
    dataStore.initialize(historicalSwaps, []);

    const aggregationStrategy = new BlockLastPriceStrategy({
      windowBlocks: CONFIG.windowBlocks,
      requireLido: CONFIG.requireLido,
      chain: CONFIG.chain,
    });

    const cleanFilePath = join(tempDir, 'clean.ndjson');
    const cleanDataManager = new CleanDataManager({
      strategy: aggregationStrategy,
      dataStore,
      cleanFilePath,
      requireLido: CONFIG.requireLido,
    });

    const cleanData = cleanDataManager.buildClean();
    log(`  Clean data points: ${cleanData.length}`, 'green');

    // ========== Step 5: Create SignalExecutor ==========
    logStep(3, 'Creating SignalExecutor...');
    const signalExecutor = createSignalExecutor();

    const executorConfig = {
      chain: CONFIG.chain,
      tokenService,
      lendingProviderManager,
      signer: wallet,
      highPercentile: CONFIG.highPercentile,
      lowPercentile: CONFIG.lowPercentile,
      thresholdMethod: CONFIG.thresholdMethod,
      signalBps: CONFIG.signalBps,
      slippageMethod: CONFIG.slippageMethod,
      executionBps: CONFIG.executionBps,
      flashLoan: CONFIG.flashLoan,
      flashLoanExecutor,
      approveToken: true,
    };

    // ========== Step 6: Unwind to NEUTRAL ==========
    logSection('Step 4: Unwind to NEUTRAL');

    await unwindToNeutral(signalExecutor, executorConfig, cleanData, tokenService, wallet, lendingProviderManager);

    // Verify NEUTRAL
    const neutralPosition = await fetchPosition({
      tokenService,
      userAddress: wallet.address,
      lendingProviderManager,
    });
    displayPosition(neutralPosition, 'Position after Unwind');

    const neutralState = signalExecutor.stateMachine.determinePosition(
      neutralPosition,
      new Set(lendingProviderManager.nonZeroMarketIds)
    );

    if (neutralState !== Position.NEUTRAL) {
      log(`  Warning: Position is ${neutralState}, expected NEUTRAL`, 'yellow');
    }
    logResult('Unwind to NEUTRAL', neutralState === Position.NEUTRAL, neutralState);
    if (neutralState === Position.NEUTRAL) results.passed++; else results.failed++;

    // ========== Step 7: Round 1 - LONG_TOKEN1 ==========
    logSection('Step 5: Round 1 - LONG_TOKEN1');
    log('  Forcing TOKEN1_BUY signal to trigger LONG_TOKEN1...', 'yellow');

    // Execute with forced signal
    signalExecutor.invalidateCaches(executorConfig);
    const round1Result = await signalExecutor.execute(cleanData, executorConfig, CONFIG.requireLido, {
      dryRun: false,
      forcedSignal: Signal.TOKEN1_BUY,
    });

    console.log(`\n  ${C.bold}Round 1 Result:${C.reset}`);
    console.log(`  ├─ Signal: ${round1Result.signal}`);
    console.log(`  ├─ Action: ${round1Result.action}`);
    console.log(`  └─ Position: ${round1Result.position}`);

    // Wait for confirmation
    await new Promise(r => setTimeout(r, 2000));

    // Check position after
    const round1Position = await fetchPosition({
      tokenService,
      userAddress: wallet.address,
      lendingProviderManager,
    });
    displayPosition(round1Position, 'Position after Round 1');

    const round1State = signalExecutor.stateMachine.determinePosition(
      round1Position,
      new Set(lendingProviderManager.nonZeroMarketIds)
    );

    const round1Success = round1Result.action === Action.LONG_TOKEN1 &&
      (round1State === Position.TOKEN1 || round1State === Position.TOKEN1_FULLY_LEVERAGED);

    logResult('LONG_TOKEN1 execution', round1Success,
      `action=${round1Result.action}, position=${round1State}`);
    if (round1Success) results.passed++; else results.failed++;

    // ========== Step 8: Round 2 - CLOSE_LONG_TOKEN1 ==========
    logSection('Step 6: Round 2 - CLOSE_LONG_TOKEN1');
    log('  Forcing TOKEN0_BUY signal to trigger CLOSE_LONG_TOKEN1...', 'yellow');

    // Execute with forced signal
    signalExecutor.invalidateCaches(executorConfig);
    const round2Result = await signalExecutor.execute(cleanData, executorConfig, CONFIG.requireLido, {
      dryRun: false,
      forcedSignal: Signal.TOKEN0_BUY,
    });

    console.log(`\n  ${C.bold}Round 2 Result:${C.reset}`);
    console.log(`  ├─ Signal: ${round2Result.signal}`);
    console.log(`  ├─ Action: ${round2Result.action}`);
    console.log(`  └─ Position: ${round2Result.position}`);

    // Wait for confirmation
    await new Promise(r => setTimeout(r, 2000));

    // Check position after
    const round2Position = await fetchPosition({
      tokenService,
      userAddress: wallet.address,
      lendingProviderManager,
    });
    displayPosition(round2Position, 'Position after Round 2');

    const round2State = signalExecutor.stateMachine.determinePosition(
      round2Position,
      new Set(lendingProviderManager.nonZeroMarketIds)
    );

    const round2Success = round2Result.action === Action.CLOSE_LONG_TOKEN1 &&
      round2State === Position.NEUTRAL;

    logResult('CLOSE_LONG_TOKEN1 execution', round2Success,
      `action=${round2Result.action}, position=${round2State}`);
    if (round2Success) results.passed++; else results.failed++;

    // ========== Summary ==========
    logSection('Summary');

    console.log(`\n  ${C.bold}Test Configuration:${C.reset}`);
    console.log(`  ├─ Pair: ${tokenService.getSymbol('token0')}/${tokenService.getSymbol('token1')}`);
    console.log(`  ├─ Pool: ${CONFIG.poolAddress}`);
    console.log(`  ├─ Signal: ${CONFIG.thresholdMethod} (${CONFIG.signalBps} bps)`);
    console.log(`  ├─ Slippage: ${CONFIG.slippageMethod} (${CONFIG.executionBps} bps)`);
    console.log(`  ├─ Flash Loan: ${CONFIG.flashLoan}`);
    console.log(`  └─ Mode: ${useFork ? 'Fork' : 'MAINNET'}`);

    console.log(`\n  ${C.bold}Test Phases:${C.reset}`);
    console.log(`  1. Unwind to NEUTRAL: ${neutralState === Position.NEUTRAL ? '✓' : '✗'}`);
    console.log(`  2. LONG_TOKEN1 (NEUTRAL → TOKEN1_FULLY_LEVERAGED): ${round1Success ? '✓' : '✗'}`);
    console.log(`  3. CLOSE_LONG_TOKEN1 (TOKEN1_FULLY_LEVERAGED → NEUTRAL): ${round2Success ? '✓' : '✗'}`);

    console.log(`\n  ${C.bold}Results:${C.reset}`);
    console.log(`  ├─ Passed: ${C.green}${results.passed}${C.reset}`);
    console.log(`  ├─ Failed: ${results.failed > 0 ? C.red : ''}${results.failed}${C.reset}`);
    console.log(`  └─ Total:  ${results.passed + results.failed}`);

    if (results.failed === 0) {
      log('\n✓ All tests passed!', 'green');
    } else {
      log(`\n✗ ${results.failed} test(s) failed`, 'red');
      process.exitCode = 1;
    }

  } catch (error) {
    log(`\nFatal error: ${error.message}`, 'red');
    console.error(error);
    process.exitCode = 1;
  } finally {
    if (anvil) {
      anvil.kill();
    }
    // Cleanup temp files
    try {
      const tempDirs = fs.readdirSync(os.tmpdir()).filter(d => d.startsWith('e2e-test-'));
      for (const dir of tempDirs) {
        const fullPath = join(os.tmpdir(), dir);
        fs.rmSync(fullPath, { recursive: true, force: true });
      }
    } catch (err) {
      // Non-critical: temp cleanup failure shouldn't fail tests
      console.warn('[Cleanup] Failed to remove temp dirs:', err.message);
    }
  }
}

main().catch(console.error);
