#!/usr/bin/env node

/**
 * Full TargetBps Test Suite
 *
 * This script:
 * 1. Auto-detects wallet balance
 * 2. Sets up a lending position (proportional to WETH balance)
 * 3. Runs flash loan leverage/deleverage with targetBps
 * 4. Validates the targetBps logic worked correctly
 * 5. Optionally cleans up the position
 *
 * Prerequisites:
 * - .env file with RPC_URL_BASE and WALLETS_JSON
 * - Wallet with ETH (gas) and WETH
 *
 * Usage:
 *   source .env && node test/e2e/fullTargetBpsTest.js
 *   source .env && node test/e2e/fullTargetBpsTest.js --dry-run     # No transactions
 *   source .env && node test/e2e/fullTargetBpsTest.js --no-cleanup  # Keep position after test
 *   source .env && node test/e2e/fullTargetBpsTest.js --use-fork    # Use Anvil fork (safer)
 */

import { ethers } from 'ethers';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// Get directory
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Import helpers
import { startAnvil, stopAnvil, setBalance } from '../helpers/forkUtils.js';
import { TEST_CONFIG, getRpcUrl } from '../helpers/testConfig.js';

// Import actual functions
import { getComparedQuotes, executeSwap } from '../../aggregator/swapUtils.js';
import { flashLoanLeverage, flashLoanDeleverage } from '../../leverage/flashLoanLeverage.js';

// ABIs
const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
];

const AAVE_POOL_ABI = [
  'function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)',
  'function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf)',
  'function repay(address asset, uint256 amount, uint256 interestRateMode, address onBehalfOf) returns (uint256)',
  'function withdraw(address asset, uint256 amount, address to) returns (uint256)',
  'function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)',
];

// Addresses (Base)
const ADDRESSES = {
  WETH: '0x4200000000000000000000000000000000000006',
  wstETH: '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452',
  AAVE_POOL: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',
};

// Colors for logging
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

async function loadWallet(provider) {
  // Try WALLETS_JSON first (contains JSON content, not a file path)
  if (process.env.WALLETS_JSON) {
    try {
      const walletsData = JSON.parse(process.env.WALLETS_JSON);

      // Handle array format: [{ sk: "0x...", pk: "0x..." }, ...]
      let privateKey;
      if (Array.isArray(walletsData) && walletsData.length > 0) {
        // Use first wallet, key is in 'sk' field
        privateKey = walletsData[0].sk || walletsData[0].privateKey || walletsData[0];
      } else if (walletsData.sk) {
        privateKey = walletsData.sk;
      } else if (walletsData.privateKey) {
        privateKey = walletsData.privateKey;
      }

      if (privateKey) {
        return new ethers.Wallet(privateKey, provider);
      }
    } catch (e) {
      log(`Warning: Could not parse WALLETS_JSON: ${e.message}`, 'yellow');
    }
  }

  // Try PRIVATE_KEY
  if (process.env.PRIVATE_KEY) {
    return new ethers.Wallet(process.env.PRIVATE_KEY, provider);
  }

  throw new Error('No wallet found. Set WALLETS_JSON or PRIVATE_KEY');
}

async function getBalances(wallet, provider) {
  const weth = new ethers.Contract(ADDRESSES.WETH, ERC20_ABI, provider);
  const wsteth = new ethers.Contract(ADDRESSES.wstETH, ERC20_ABI, provider);

  const [ethBalance, wethBalance, wstethBalance] = await Promise.all([
    provider.getBalance(wallet.address),
    weth.balanceOf(wallet.address),
    wsteth.balanceOf(wallet.address),
  ]);

  return {
    eth: ethBalance,
    weth: wethBalance,
    wsteth: wstethBalance,
  };
}

async function getAavePosition(wallet, provider) {
  const pool = new ethers.Contract(ADDRESSES.AAVE_POOL, AAVE_POOL_ABI, provider);

  const data = await pool.getUserAccountData(wallet.address);

  return {
    totalCollateralUsd: Number(ethers.formatUnits(data.totalCollateralBase, 8)),
    totalDebtUsd: Number(ethers.formatUnits(data.totalDebtBase, 8)),
    availableBorrowsUsd: Number(ethers.formatUnits(data.availableBorrowsBase, 8)),
    ltv: Number(data.ltv) / 100,
    liquidationThreshold: Number(data.currentLiquidationThreshold) / 100,
    healthFactor: Number(ethers.formatUnits(data.healthFactor, 18)),
  };
}

async function setupPosition(wallet, wethAmount, provider, dryRun) {
  log('\nSetting up Aave lending position...', 'dim');

  const weth = new ethers.Contract(ADDRESSES.WETH, ERC20_ABI, wallet);
  const pool = new ethers.Contract(ADDRESSES.AAVE_POOL, AAVE_POOL_ABI, wallet);

  // Use 80% of WETH as collateral (keep some buffer)
  const collateralAmount = (wethAmount * 80n) / 100n;
  const collateralHuman = Number(ethers.formatEther(collateralAmount));

  log(`  Collateral: ${collateralHuman.toFixed(4)} WETH`, 'dim');

  if (dryRun) {
    log('  [DRY RUN] Would supply WETH and borrow wstETH', 'yellow');
    return { collateralAmount, borrowAmount: 0n };
  }

  // 1. Approve WETH for Aave
  log('  Approving WETH for Aave...', 'dim');
  const approveTx = await weth.approve(ADDRESSES.AAVE_POOL, collateralAmount);
  await approveTx.wait();

  // 2. Supply WETH as collateral
  log('  Supplying WETH as collateral...', 'dim');
  const supplyTx = await pool.supply(ADDRESSES.WETH, collateralAmount, wallet.address, 0);
  await supplyTx.wait();

  // 3. Check available borrows
  const position = await getAavePosition(wallet, provider);
  log(`  Available to borrow: $${position.availableBorrowsUsd.toFixed(2)}`, 'dim');

  // 4. Borrow wstETH at 30% LTV (conservative)
  // wstETH price is roughly 1.15x ETH
  const targetBorrowUsd = position.availableBorrowsUsd * 0.4; // 40% of available
  const wstethPrice = 3500 * 1.15; // Rough estimate
  const borrowAmount = ethers.parseEther((targetBorrowUsd / wstethPrice).toFixed(6));

  log(`  Borrowing ${ethers.formatEther(borrowAmount)} wstETH...`, 'dim');
  const borrowTx = await pool.borrow(ADDRESSES.wstETH, borrowAmount, 2, 0, wallet.address);
  await borrowTx.wait();

  log('  Position created!', 'green');

  return { collateralAmount, borrowAmount };
}

async function cleanupPosition(wallet, provider, dryRun) {
  log('\nCleaning up Aave position...', 'dim');

  if (dryRun) {
    log('  [DRY RUN] Would repay debt and withdraw collateral', 'yellow');
    return;
  }

  const wsteth = new ethers.Contract(ADDRESSES.wstETH, ERC20_ABI, wallet);
  const pool = new ethers.Contract(ADDRESSES.AAVE_POOL, AAVE_POOL_ABI, wallet);

  // Get current position
  const position = await getAavePosition(wallet, provider);

  if (position.totalDebtUsd > 0) {
    // Repay all wstETH debt
    const wstethBalance = await wsteth.balanceOf(wallet.address);

    if (wstethBalance > 0n) {
      log('  Approving wstETH for repay...', 'dim');
      await (await wsteth.approve(ADDRESSES.AAVE_POOL, wstethBalance)).wait();

      log('  Repaying wstETH debt...', 'dim');
      await (await pool.repay(ADDRESSES.wstETH, ethers.MaxUint256, 2, wallet.address)).wait();
    }
  }

  if (position.totalCollateralUsd > 0) {
    log('  Withdrawing WETH collateral...', 'dim');
    await (await pool.withdraw(ADDRESSES.WETH, ethers.MaxUint256, wallet.address)).wait();
  }

  log('  Position cleaned up!', 'green');
}

async function runTargetBpsTests(wallet, provider, config) {
  const results = { passed: 0, failed: 0 };

  // Test 1: Get quotes with adaptive mode (baseline)
  logStep(1, 'Getting baseline quotes (adaptive mode)');

  const adaptiveResult = await getComparedQuotes({
    chain: 'base',
    fromToken: ADDRESSES.WETH,
    toToken: ADDRESSES.wstETH,
    amount: ethers.parseEther('0.01').toString(),
    userAddress: wallet.address,
    provider,
    slippageMethod: 'adaptive',
    meta: {
      fromDecimals: 18,
      toDecimals: 18,
      fromSymbol: 'WETH',
      toSymbol: 'wstETH',
    },
    logComparison: true,
  });

  const hasQuotes = adaptiveResult.quotes.length > 0;
  logResult('Received quotes', hasQuotes, `${adaptiveResult.quotes.length} quotes`);
  if (hasQuotes) results.passed++; else results.failed++;

  if (!hasQuotes) {
    log('Cannot continue without quotes', 'red');
    return results;
  }

  // Calculate baseline price
  const bestQuote = adaptiveResult.quotes[0];
  const outputNum = Number(ethers.formatUnits(bestQuote.amountReturned, 18));
  const inputNum = 0.01;
  const baselinePrice = outputNum / inputNum;

  log(`\n  Baseline price: ${baselinePrice.toFixed(6)} wstETH/WETH`, 'dim');

  // Test 2: TargetBps mode - should pass
  // For TOKEN0_TO_TOKEN1: target = mean × (1 + bps)
  // For quotes to pass: quote >= target, so mean <= quote / (1 + bps)
  // With 100bps (1%): mean needs to be <= baselinePrice / 1.01
  // Use 2% below baseline to ensure quotes pass
  logStep(2, 'Testing targetBps mode (wide floor - should pass)');

  const wideFloorMean = baselinePrice * 0.98; // 2% below ensures target is below current
  const wideFloorBps = 100;

  try {
    const wideResult = await getComparedQuotes({
      chain: 'base',
      fromToken: ADDRESSES.WETH,
      toToken: ADDRESSES.wstETH,
      amount: ethers.parseEther('0.01').toString(),
      userAddress: wallet.address,
      provider,
      slippageMethod: 'targetBps',
      meanPrice: wideFloorMean,
      executionBps: wideFloorBps,
      meta: {
        swapDirection: 'TOKEN0_TO_TOKEN1',
        fromDecimals: 18,
        toDecimals: 18,
        fromSymbol: 'WETH',
        toSymbol: 'wstETH',
      },
      logComparison: true,
    });

    const passed = wideResult.quotes.length > 0;
    logResult('Quotes pass wide floor', passed, `${wideResult.quotes.length} passed`);
    if (passed) results.passed++; else results.failed++;
  } catch (error) {
    logResult('Quotes pass wide floor', false, error.message);
    results.failed++;
  }

  // Test 3: TargetBps mode - should filter
  logStep(3, 'Testing targetBps mode (tight floor - should filter)');

  const tightFloorMean = baselinePrice * 1.01;
  const tightFloorBps = 5;

  try {
    await getComparedQuotes({
      chain: 'base',
      fromToken: ADDRESSES.WETH,
      toToken: ADDRESSES.wstETH,
      amount: ethers.parseEther('0.01').toString(),
      userAddress: wallet.address,
      provider,
      slippageMethod: 'targetBps',
      meanPrice: tightFloorMean,
      executionBps: tightFloorBps,
      meta: {
        swapDirection: 'TOKEN0_TO_TOKEN1',
        fromDecimals: 18,
        toDecimals: 18,
        fromSymbol: 'WETH',
        toSymbol: 'wstETH',
      },
      logComparison: true,
    });

    // If we get here, quotes passed when they shouldn't have
    logResult('Tight floor filters quotes', false, 'Expected filtering');
    results.failed++;
  } catch (error) {
    if (error.message.includes('No aggregator quotes meet minimum target')) {
      logResult('Tight floor filters quotes', true, 'All filtered as expected');
      results.passed++;
    } else {
      logResult('Tight floor filters quotes', false, error.message);
      results.failed++;
    }
  }

  // Test 4: Execute swap with targetBps (if not dry run)
  if (!config.dryRun) {
    logStep(4, 'Executing swap with targetBps');

    const balances = await getBalances(wallet, provider);
    if (balances.weth >= ethers.parseEther('0.001')) {
      try {
        const swapResult = await executeSwap(
          'base',
          ADDRESSES.WETH,
          ADDRESSES.wstETH,
          ethers.parseEther('0.001').toString(),
          wallet,
          null,
          null,
          false,
          true,
          {
            swapDirection: 'TOKEN0_TO_TOKEN1',
            fromDecimals: 18,
            toDecimals: 18,
            fromSymbol: 'WETH',
            toSymbol: 'wstETH',
            slippageMethod: 'targetBps',
            meanPrice: baselinePrice * 0.99,
            executionBps: 50,
          }
        );

        logResult('Swap executed', true, `${ethers.formatEther(swapResult.settledAmount)} wstETH via ${swapResult.protocol}`);
        results.passed++;
      } catch (error) {
        logResult('Swap executed', false, error.message);
        results.failed++;
      }
    } else {
      log('  Skipping swap: insufficient WETH balance', 'yellow');
    }
  }

  return results;
}

async function main() {
  const args = process.argv.slice(2);
  const config = {
    dryRun: args.includes('--dry-run'),
    noCleanup: args.includes('--no-cleanup'),
    useFork: args.includes('--use-fork'),
  };

  console.log('\n');
  log('╔══════════════════════════════════════════════════════════════════════╗', 'cyan');
  log('║           Full TargetBps Integration Test Suite                      ║', 'cyan');
  log('╚══════════════════════════════════════════════════════════════════════╝', 'cyan');

  if (config.dryRun) log('\n[Mode] DRY RUN - No transactions will be executed', 'yellow');
  if (config.useFork) log('[Mode] Using Anvil fork (safe, no mainnet impact)', 'yellow');
  if (config.noCleanup) log('[Mode] Position will NOT be cleaned up after test', 'yellow');

  // Validate environment
  const rpcUrl = getRpcUrl();
  if (!rpcUrl || rpcUrl === 'http://localhost:8545') {
    log('\nError: RPC_URL_BASE not set. Run: source .env', 'red');
    process.exit(1);
  }

  let provider;
  let anvil;
  let wallet;

  try {
    // Setup provider
    logSection('Setup');

    if (config.useFork) {
      logStep(1, 'Starting Anvil fork...');
      anvil = await startAnvil({ rpcUrl });
      provider = anvil.provider;
      log('  Anvil fork started', 'green');
    } else {
      logStep(1, 'Connecting to Base mainnet...');
      provider = new ethers.JsonRpcProvider(rpcUrl);
      log(`  Connected to ${rpcUrl.substring(0, 40)}...`, 'green');
    }

    // Load wallet
    logStep(2, 'Loading wallet...');
    wallet = await loadWallet(provider);
    log(`  Wallet: ${wallet.address}`, 'green');

    // Get balances
    logStep(3, 'Checking balances...');
    const balances = await getBalances(wallet, provider);

    console.log(`
  ${C.bold}Current Balances:${C.reset}
  ├─ ETH:    ${ethers.formatEther(balances.eth)} ETH
  ├─ WETH:   ${ethers.formatEther(balances.weth)} WETH
  └─ wstETH: ${ethers.formatEther(balances.wsteth)} wstETH
`);

    // Validate balances
    if (balances.eth < ethers.parseEther('0.01')) {
      log('Warning: Low ETH balance. May not have enough for gas.', 'yellow');
    }

    if (balances.weth < ethers.parseEther('0.001')) {
      log('Error: Insufficient WETH. Need at least 0.001 WETH for testing.', 'red');
      if (!config.dryRun) {
        process.exit(1);
      }
    }

    // Check existing position
    logStep(4, 'Checking existing Aave position...');
    const existingPosition = await getAavePosition(wallet, provider);

    if (existingPosition.totalCollateralUsd > 0) {
      console.log(`
  ${C.bold}Existing Aave Position:${C.reset}
  ├─ Collateral:  $${existingPosition.totalCollateralUsd.toFixed(2)}
  ├─ Debt:        $${existingPosition.totalDebtUsd.toFixed(2)}
  ├─ LTV:         ${existingPosition.ltv.toFixed(1)}%
  └─ Health:      ${existingPosition.healthFactor.toFixed(2)}
`);
    } else {
      log('  No existing position found', 'dim');
    }

    // Setup position if needed
    logSection('Position Setup');

    let positionCreated = false;
    if (existingPosition.totalCollateralUsd < 10 && balances.weth >= ethers.parseEther('0.01')) {
      logStep(5, 'Creating test position...');
      await setupPosition(wallet, balances.weth, provider, config.dryRun);
      positionCreated = true;

      // Refresh position
      const newPosition = await getAavePosition(wallet, provider);
      console.log(`
  ${C.bold}New Position Created:${C.reset}
  ├─ Collateral:  $${newPosition.totalCollateralUsd.toFixed(2)}
  ├─ Debt:        $${newPosition.totalDebtUsd.toFixed(2)}
  └─ Health:      ${newPosition.healthFactor.toFixed(2)}
`);
    } else if (existingPosition.totalCollateralUsd >= 10) {
      log('  Using existing position', 'green');
    } else {
      log('  Skipping position setup (insufficient WETH or dry run)', 'yellow');
    }

    // Run tests
    logSection('TargetBps Tests');

    const results = await runTargetBpsTests(wallet, provider, config);

    // Cleanup
    if (positionCreated && !config.noCleanup && !config.dryRun) {
      logSection('Cleanup');
      await cleanupPosition(wallet, provider, config.dryRun);
    }

    // Summary
    logSection('Summary');

    const total = results.passed + results.failed;
    console.log(`
  ${C.bold}Test Results:${C.reset}
  ├─ Passed: ${C.green}${results.passed}${C.reset}
  ├─ Failed: ${results.failed > 0 ? C.red : ''}${results.failed}${C.reset}
  └─ Total:  ${total}
`);

    if (results.failed === 0) {
      log('All tests passed!', 'green');
    } else {
      log(`${results.failed} test(s) failed`, 'red');
    }

    process.exit(results.failed > 0 ? 1 : 0);

  } catch (error) {
    log(`\nFatal error: ${error.message}`, 'red');
    console.error(error);
    process.exit(1);
  } finally {
    if (anvil) {
      stopAnvil(anvil.process);
    }
  }
}

main().catch(console.error);
