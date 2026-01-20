#!/usr/bin/env node

/**
 * Level 5: Controlled Full Pipeline Test
 *
 * Tests the complete signal → position → action flow with safeguards.
 * Exercises the priority path: signal BPS + flash loan + targetBps slippage.
 *
 * Usage:
 *   node test/e2e/controlledPipelineTest.js                    # Fork test (safe)
 *   node test/e2e/controlledPipelineTest.js --mainnet          # Mainnet test (real funds!)
 *   node test/e2e/controlledPipelineTest.js --signal TOKEN0_BUY  # Force specific signal
 *
 * Environment:
 *   MAX_USD=100              Cap position value (default: 100)
 *   SIGNAL_OVERRIDE=TOKEN0_BUY  Force specific signal
 *   SKIP_EXECUTION=true      Compute signal but skip action execution
 *   WALLET_INDEX=3           Wallet index (default: 3)
 *
 * Prerequisites:
 *   - RPC_URL_BASE in .env
 *   - WALLETS_JSON with funded wallet
 *   - FLASH_LOAN_EXECUTOR_ADDRESS (for flash loan tests)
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
import { Signal, Action } from '../../services/constants.js';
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
  // wstETH/WETH pool on Base
  poolAddress: '0xd0b53D9277642d899DF5C87A3966A349A798F224',
  token0: '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452', // wstETH
  token1: '0x4200000000000000000000000000000000000006', // WETH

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
};

// Safety cap (USD)
const MAX_USD = Number(process.env.MAX_USD) || 100;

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

    // Fallback timeout
    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve(anvil);
      }
    }, 5000);
  });
}

// ========== Wallet Loading ==========

function loadWallet(provider, walletIndex = 3) {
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

// ========== Price Manipulation for Signal Forcing ==========

/**
 * Inject synthetic price data to force a specific signal.
 * Modifies cleanData to have the desired price deviation from mean.
 */
function injectPriceForSignal(cleanData, targetSignal, meanPrice) {
  if (!cleanData || cleanData.length === 0) {
    throw new Error('Cannot inject price: cleanData is empty');
  }

  // Calculate target price based on signal
  let targetPrice;
  const bpsFactor = CONFIG.signalBps / 10000;

  switch (targetSignal) {
    case Signal.TOKEN0_BUY:
      // Price <= thresholdLow (below mean - signalBps)
      targetPrice = meanPrice * (1 - bpsFactor * 1.5); // 1.5x to ensure we're below threshold
      break;
    case Signal.TOKEN1_BUY:
      // Price >= thresholdHigh (above mean + signalBps)
      targetPrice = meanPrice * (1 + bpsFactor * 1.5);
      break;
    case Signal.TOKEN0_MEAN_REVERT:
      // mean <= price < thresholdHigh
      targetPrice = meanPrice * (1 + bpsFactor * 0.3);
      break;
    case Signal.TOKEN1_MEAN_REVERT:
      // thresholdLow < price < mean
      targetPrice = meanPrice * (1 - bpsFactor * 0.3);
      break;
    default:
      throw new Error(`Unknown signal: ${targetSignal}`);
  }

  // Inject the target price into the last data point (field is lastMidPrice)
  const lastPoint = cleanData[cleanData.length - 1];
  lastPoint.lastMidPrice = targetPrice;

  log(`  Injected price: ${targetPrice.toFixed(6)} (mean: ${meanPrice.toFixed(6)}, signal: ${targetSignal})`, 'dim');

  return cleanData;
}

/**
 * Calculate mean price from clean data
 */
function calculateMeanPrice(cleanData) {
  if (!cleanData || cleanData.length === 0) return null;

  const prices = cleanData
    .map(d => d.lastMidPrice)
    .filter(p => p != null && !isNaN(p) && p > 0);

  if (prices.length === 0) return null;

  return prices.reduce((a, b) => a + b, 0) / prices.length;
}

// ========== Position Display ==========

function displayPosition(position, label) {
  console.log(`\n  ${C.bold}${label}:${C.reset}`);
  console.log(`  ├─ ${position.token0.symbol}:`);
  console.log(`  │   wallet: ${position.token0.wallet?.toFixed(6) || '0'}`);
  console.log(`  │   collateral: ${position.token0.collateral?.toFixed(6) || '0'}`);
  console.log(`  │   debt: ${position.token0.debt?.toFixed(6) || '0'}`);
  console.log(`  │   net: ${position.token0.net?.toFixed(6) || '0'} ($${position.token0.usdNet?.toFixed(2) || '0'})`);
  console.log(`  └─ ${position.token1.symbol}:`);
  console.log(`      wallet: ${position.token1.wallet?.toFixed(6) || '0'}`);
  console.log(`      collateral: ${position.token1.collateral?.toFixed(6) || '0'}`);
  console.log(`      debt: ${position.token1.debt?.toFixed(6) || '0'}`);
  console.log(`      net: ${position.token1.net?.toFixed(6) || '0'} ($${position.token1.usdNet?.toFixed(2) || '0'})`);
}

// ========== Safety Check ==========

function checkSafetyCap(position, maxUsd) {
  const totalUsd = Math.abs(position.token0.usdNet || 0) + Math.abs(position.token1.usdNet || 0);

  if (totalUsd > maxUsd) {
    log(`  ⚠️  Position value ($${totalUsd.toFixed(2)}) exceeds MAX_USD ($${maxUsd})`, 'yellow');
    return false;
  }

  return true;
}

// ========== Main Test ==========

async function main() {
  const args = process.argv.slice(2);
  const useMainnet = args.includes('--mainnet');
  const signalOverride = args.find(a => a.startsWith('--signal='))?.split('=')[1]
    || process.env.SIGNAL_OVERRIDE;
  const skipExecution = process.env.SKIP_EXECUTION === 'true';
  const walletIndex = Number(process.env.WALLET_INDEX) || 3;

  log('\n╔══════════════════════════════════════════════════════════════════════╗', 'cyan');
  log('║           Level 5: Controlled Full Pipeline Test                      ║', 'cyan');
  log('║                                                                        ║', 'cyan');
  log('║   Priority Path: signal BPS + flash loan + targetBps slippage         ║', 'cyan');
  log('╚══════════════════════════════════════════════════════════════════════╝', 'cyan');

  console.log(`\n  ${C.bold}Configuration:${C.reset}`);
  console.log(`  ├─ Mode: ${useMainnet ? `${C.red}MAINNET (REAL FUNDS!)${C.reset}` : `${C.green}Fork (safe)${C.reset}`}`);
  console.log(`  ├─ MAX_USD: $${MAX_USD}`);
  console.log(`  ├─ Signal: ${CONFIG.thresholdMethod} (${CONFIG.signalBps} bps)`);
  console.log(`  ├─ Slippage: ${CONFIG.slippageMethod} (${CONFIG.executionBps} bps)`);
  console.log(`  ├─ Flash Loan: ${CONFIG.flashLoan}`);
  console.log(`  ├─ Signal Override: ${signalOverride || 'none (use real data)'}`);
  console.log(`  └─ Skip Execution: ${skipExecution}`);

  if (useMainnet) {
    log('\n⚠️  MAINNET MODE - REAL FUNDS WILL BE USED ⚠️', 'red');
    log('Press Ctrl+C within 5 seconds to cancel...', 'yellow');
    await new Promise(r => setTimeout(r, 5000));
  }

  const rpcUrl = process.env.RPC_URL_BASE;
  if (!rpcUrl) {
    log('\nError: RPC_URL_BASE not set', 'red');
    process.exit(1);
  }

  let anvil = null;
  let provider;

  try {
    // ========== Step 1: Setup Provider ==========
    logSection('Step 1: Setup');

    if (useMainnet) {
      provider = new ethers.JsonRpcProvider(rpcUrl);
      log('  Using mainnet provider', 'yellow');
    } else {
      anvil = await startAnvil(rpcUrl);
      provider = new ethers.JsonRpcProvider('http://127.0.0.1:8545');
      log('  Using Anvil fork', 'green');
    }

    // Initialize rate limiter
    initRateLimiter({
      periodMs: CONFIG.rollingRateLimitPeriodSec * 1000,
      maxInPeriod: CONFIG.rollingRateLimitNumRequest,
    });
    wrapProviderSend(provider, { queueName: 'default' });

    // Wait for provider
    const blockNumber = await provider.getBlockNumber();
    log(`  Connected at block ${blockNumber}`, 'dim');

    // ========== Step 2: Load Wallet ==========
    logStep(2, `Loading wallet (index ${walletIndex})...`);
    const wallet = loadWallet(provider, walletIndex);
    log(`  Wallet: ${wallet.address}`, 'green');

    // Fund wallet on fork (ensures enough ETH for gas)
    if (!useMainnet) {
      await provider.send('anvil_setBalance', [
        wallet.address,
        '0x8AC7230489E80000', // 10 ETH
      ]);
      log(`  Funded wallet with 10 ETH on fork`, 'dim');
    }

    // Check ETH balance
    const ethBalance = await provider.getBalance(wallet.address);
    log(`  ETH balance: ${ethers.formatEther(ethBalance)} ETH`, 'dim');

    // ========== Step 3: Initialize TokenService ==========
    logSection('Step 2: Initialize Components');
    logStep(1, 'Creating TokenService...');

    const tokenService = await TokenService.create(
      CONFIG.token0,
      CONFIG.token1,
      wallet
    );
    log(`  TokenService: ${tokenService.getSymbol('token0')}/${tokenService.getSymbol('token1')}`, 'green');

    // ========== Step 4: Check Wallet Position ==========
    logStep(2, 'Checking wallet position...');
    const walletPosition = await tokenService.fetchPosition(wallet.address);
    log(`  ${tokenService.getSymbol('token0')}: ${walletPosition.token0.wallet}`, 'dim');
    log(`  ${tokenService.getSymbol('token1')}: ${walletPosition.token1.wallet}`, 'dim');

    // ========== Step 5: Initialize LendingProviderManager ==========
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

    const providerIds = Object.keys(lendingProviderManager.providerMap);
    log(`  Providers: ${providerIds.length} available`, 'green');
    const bestBorrow = lendingProviderManager.bestMarkets?.bestBorrow;
    log(`  Best borrow: token0=${bestBorrow?.token0?.id}, token1=${bestBorrow?.token1?.id}`, 'dim');

    // ========== Step 6: Check Full Position ==========
    logStep(4, 'Checking full position...');
    const initialPosition = await fetchPosition({
      tokenService,
      userAddress: wallet.address,
      lendingProviderManager,
    });
    displayPosition(initialPosition, 'Initial Position');

    // Safety check
    if (!checkSafetyCap(initialPosition, MAX_USD)) {
      log('\n  Aborting: Position exceeds MAX_USD cap', 'red');
      process.exit(1);
    }

    // ========== Step 7: Initialize Flash Loan Executor ==========
    logStep(5, 'Initializing FlashLoanExecutor...');
    const flashLoanExecutorAddress = process.env.FLASH_LOAN_EXECUTOR_ADDRESS;
    if (!flashLoanExecutorAddress) {
      throw new Error('FLASH_LOAN_EXECUTOR_ADDRESS not set');
    }
    const flashLoanExecutor = new FlashLoanExecutor(flashLoanExecutorAddress, wallet);
    log(`  FlashLoanExecutor: ${flashLoanExecutorAddress}`, 'green');

    // ========== Step 8: Fetch Historical Data ==========
    logSection('Step 3: Data Pipeline');
    logStep(1, 'Fetching historical data...');

    const currentBlock = await retry(() => provider.getBlockNumber(), {
      label: 'getBlockNumber'
    });
    const startBlock = currentBlock - CONFIG.windowBlocks;
    log(`  Fetching blocks ${startBlock} to ${currentBlock} (${CONFIG.windowBlocks} blocks)`, 'dim');

    // Use temp file for historical data
    const tempDir = fs.mkdtempSync(join(os.tmpdir(), 'pipeline-test-'));
    const swapFilePath = join(tempDir, 'swaps.ndjson');

    const historicalSwaps = await fetchHistoricalByBlock(
      swapFilePath,
      CONFIG.poolAddress,
      CONFIG.windowBlocks,
      CONFIG.chain,
      currentBlock,
    );
    log(`  Loaded ${historicalSwaps.length} swaps`, 'green');

    // ========== Step 9: Build Clean Data ==========
    logStep(2, 'Building clean data...');

    const lidoFilePath = join(tempDir, 'lido.ndjson');
    fs.writeFileSync(lidoFilePath, ''); // Empty file for test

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

    let cleanData = cleanDataManager.buildClean();
    log(`  Clean data points: ${cleanData.length}`, 'green');

    // Calculate mean price
    const meanPrice = calculateMeanPrice(cleanData);
    log(`  Mean price: ${meanPrice?.toFixed(6) || 'N/A'}`, 'dim');

    // ========== Step 10: Signal Override (if requested) ==========
    if (signalOverride && meanPrice) {
      logStep(3, `Injecting price for signal override: ${signalOverride}`);
      cleanData = injectPriceForSignal(cleanData, signalOverride, meanPrice);
    }

    // ========== Step 11: Create SignalExecutor ==========
    logSection('Step 4: Signal Execution');
    logStep(1, 'Creating SignalExecutor...');

    const signalExecutor = createSignalExecutor();

    // Build config object for SignalExecutor
    const executorConfig = {
      chain: CONFIG.chain,
      tokenService,
      lendingProviderManager,
      signer: wallet,
      highPercentile: 95,
      lowPercentile: 5,
      thresholdMethod: CONFIG.thresholdMethod,
      signalBps: CONFIG.signalBps,
      slippageMethod: CONFIG.slippageMethod,
      executionBps: CONFIG.executionBps,
      flashLoan: CONFIG.flashLoan,
      flashLoanExecutor,
    };

    // ========== Step 12: Execute Pipeline ==========
    logStep(2, 'Executing signal pipeline...');

    const result = await signalExecutor.execute(
      cleanData,
      executorConfig,
      CONFIG.requireLido,
      { blockNumber: currentBlock, dryRun: skipExecution }
    );

    // ========== Step 13: Display Results ==========
    logSection('Results');

    console.log(`\n  ${C.bold}Signal Computation:${C.reset}`);
    console.log(`  ├─ Signal: ${result.signal || 'N/A'}`);
    console.log(`  ├─ Position State: ${result.positionState || 'N/A'}`);
    console.log(`  ├─ Action: ${result.action || 'N/A'}`);
    console.log(`  └─ Mean Price: ${result.meanPrice?.toFixed(6) || 'N/A'}`);

    if (result.thresholds) {
      console.log(`\n  ${C.bold}Thresholds:${C.reset}`);
      console.log(`  ├─ Low: ${result.thresholds.thresholdLow?.toFixed(6)}`);
      console.log(`  ├─ Mean: ${result.thresholds.mean?.toFixed(6)}`);
      console.log(`  └─ High: ${result.thresholds.thresholdHigh?.toFixed(6)}`);
    }

    // Check if action was executed
    const actionExecuted = result.action && result.action !== Action.NO_ACTION && !skipExecution;

    if (actionExecuted) {
      // Fetch updated position
      logStep(3, 'Fetching updated position...');
      const finalPosition = await fetchPosition({
        tokenService,
        userAddress: wallet.address,
        lendingProviderManager,
      });
      displayPosition(finalPosition, 'Final Position');

      // Show diff
      console.log(`\n  ${C.bold}Position Change:${C.reset}`);
      const token0Diff = (finalPosition.token0.net || 0) - (initialPosition.token0.net || 0);
      const token1Diff = (finalPosition.token1.net || 0) - (initialPosition.token1.net || 0);
      console.log(`  ├─ ${tokenService.getSymbol('token0')}: ${token0Diff >= 0 ? '+' : ''}${token0Diff.toFixed(6)}`);
      console.log(`  └─ ${tokenService.getSymbol('token1')}: ${token1Diff >= 0 ? '+' : ''}${token1Diff.toFixed(6)}`);

      logResult('Action executed successfully', true, result.action);
    } else if (result.action === Action.NO_ACTION) {
      logResult('No action required', true, 'Price within thresholds');
    } else if (skipExecution) {
      logResult('Action skipped (SKIP_EXECUTION=true)', true, result.action);
    }

    // ========== Summary ==========
    logSection('Summary');
    console.log(`\n  ${C.bold}Test Configuration:${C.reset}`);
    console.log(`  ├─ Signal Method: ${CONFIG.thresholdMethod} (${CONFIG.signalBps} bps)`);
    console.log(`  ├─ Slippage Method: ${CONFIG.slippageMethod} (${CONFIG.executionBps} bps)`);
    console.log(`  ├─ Flash Loan: ${CONFIG.flashLoan}`);
    console.log(`  └─ Mode: ${useMainnet ? 'MAINNET' : 'Fork'}`);

    console.log(`\n  ${C.bold}Execution:${C.reset}`);
    console.log(`  ├─ Signal: ${result.signal}`);
    console.log(`  ├─ Action: ${result.action}`);
    console.log(`  └─ Result: ${actionExecuted ? 'Executed' : (skipExecution ? 'Skipped' : 'No action needed')}`);

    log('\n✓ Pipeline test completed successfully!', 'green');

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
      const tempDirs = fs.readdirSync(os.tmpdir()).filter(d => d.startsWith('pipeline-test-'));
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
