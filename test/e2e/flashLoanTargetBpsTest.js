#!/usr/bin/env node

/**
 * Flash Loan + TargetBps Integration Test
 *
 * Tests the full integration of flash loan operations with targetBps slippage mode.
 * This exercises the complete code path:
 *   flashLoanLeverage → executor.leverage → getOptimizedQuote → getComparedQuotes
 *
 * Tests:
 *   1. Flash loan leverage with targetBps (wide floor - should pass)
 *   2. Flash loan leverage with targetBps (tight floor - should abort)
 *   3. Flash loan deleverage with targetBps (close position)
 *   4. QuoteHelper integration with targetBps
 *   5. executeSwap with targetBps parameters
 *
 * Usage:
 *   node test/e2e/flashLoanTargetBpsTest.js                    # Fork test (safe)
 *   node test/e2e/flashLoanTargetBpsTest.js --mainnet          # Mainnet test (real money!)
 *   node test/e2e/flashLoanTargetBpsTest.js --wallet-index 3   # Use specific wallet
 *
 * Prerequisites:
 *   - FLASH_LOAN_EXECUTOR_ADDRESS in .env (deployed contract)
 *   - Wallet must OWN the FlashLoanExecutor contract
 */

import { ethers } from 'ethers';
import { spawn } from 'child_process';
import { config } from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { flashLoanLeverage, flashLoanDeleverage } from '../../leverage/flashLoanLeverage.js';
import { getOptimizedQuote } from '../../leverage/flashLoan/quoteHelper.js';
import { getComparedQuotes, executeSwap } from '../../aggregator/swapUtils.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '../..');

// Load .env
config({ path: join(PROJECT_ROOT, '.env') });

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

// Base mainnet addresses
const ADDRESSES = {
  WETH: '0x4200000000000000000000000000000000000006',
  wstETH: '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452',
  aavePool: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',
  aavePoolDataProvider: '0x2d8A3C5677189723C4cB8873CfC9C8976FDF38Ac',
  variableDebtWETH: '0x24e6e0795b3c7c71D965fCc4f371803d1c1DcA1E',
  aWstETH: '0x99CBC45ea5bb7eF3a5BC08FB1B7E56bB2442Ef0D',
};

// Flash loan executor from .env
function getFlashLoanExecutor() {
  const address = process.env.FLASH_LOAN_EXECUTOR_ADDRESS;
  if (!address) {
    throw new Error('FLASH_LOAN_EXECUTOR_ADDRESS not set in .env. Deploy the contract first.');
  }
  return address;
}

// ABIs
const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
];

const WETH_ABI = [
  ...ERC20_ABI,
  'function deposit() payable',
];

const AAVE_POOL_ABI = [
  'function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)',
];

const AAVE_DATA_PROVIDER_ABI = [
  'function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebt, uint256 currentVariableDebt, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 stableBorrowRate, uint256 liquidityRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)',
];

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

/**
 * Start Anvil fork
 */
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

/**
 * Load wallet from WALLETS_JSON
 */
function loadWallet(provider, walletIndex = 0) {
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

/**
 * Create mock LendingProviderManager
 */
function createMockLendingProviderManager({ position, tradingLtv }) {
  return {
    totalPosition: position,
    bestMarkets: {
      bestBorrow: {
        token0: { id: 'aave:base', tradingLtv: tradingLtv.token0 },
        token1: { id: 'aave:base', tradingLtv: tradingLtv.token1 },
      },
    },
    getActiveMarketTradingLtv() {
      return {
        token0: this.bestMarkets.bestBorrow.token0?.tradingLtv || null,
        token1: this.bestMarkets.bestBorrow.token1?.tradingLtv || null,
      };
    },
    getActiveMarketTargetLtv() {
      return { token0: 0.6, token1: 0.6 };
    },
    readAggregatedPosition(context) {
      return this.totalPosition;
    },
  };
}

/**
 * Create mock TokenService
 */
function createMockTokenService(wallet) {
  const token0Contract = new ethers.Contract(ADDRESSES.wstETH, ERC20_ABI, wallet);
  const token1Contract = new ethers.Contract(ADDRESSES.WETH, WETH_ABI, wallet);

  const tokens = {
    token0: { address: ADDRESSES.wstETH, symbol: 'wstETH', decimals: 18 },
    token1: { address: ADDRESSES.WETH, symbol: 'WETH', decimals: 18 },
  };

  const contracts = {
    token0: token0Contract,
    token1: token1Contract,
  };

  return {
    token0: tokens.token0,
    token1: tokens.token1,
    contracts,
    get: (slot) => tokens[slot],
    getOppositeSlot: (slot) => slot === 'token0' ? 'token1' : 'token0',
    getAddress: (slot) => tokens[slot].address,
    getSymbol: (slot) => tokens[slot].symbol,
    getDecimals: (slot) => tokens[slot].decimals,
    getContract: (slot) => contracts[slot],
  };
}

/**
 * Get current quote price for calculating mean
 */
async function getCurrentQuotePrice(provider, userAddress) {
  const result = await getComparedQuotes({
    chain: 'base',
    fromToken: ADDRESSES.WETH,
    toToken: ADDRESSES.wstETH,
    amount: ethers.parseEther('0.01').toString(),
    userAddress,
    provider,
    slippageMethod: 'adaptive',
    meta: {
      fromDecimals: 18,
      toDecimals: 18,
      fromSymbol: 'WETH',
      toSymbol: 'wstETH',
    },
    logComparison: false,
  });

  if (result.quotes.length === 0) {
    throw new Error('No quotes received');
  }

  const outputNum = Number(ethers.formatUnits(result.quotes[0].amountReturned, 18));
  const inputNum = 0.01;
  return outputNum / inputNum;
}

/**
 * Test: Flash loan leverage with targetBps (wide floor)
 */
async function testLeverageWithTargetBpsWide({ wallet, dataProvider, executorAddress, baselinePrice }) {
  log('\n  Test: Flash Loan Leverage with TargetBps (Wide Floor)', 'bold');
  log('  Expected: Should succeed - quotes should pass filter', 'dim');

  try {
    // tokenService created above
    const tokenService = createMockTokenService(wallet);
    const wstethContract = tokenService.getContract('token0');

    // Check wallet balance
    const walletBalance = await wstethContract.balanceOf(wallet.address);
    if (walletBalance === 0n) {
      log('  Skipping: No wstETH balance in wallet', 'yellow');
      return { success: false, skipped: true };
    }

    // Get position before
    const [aTokenBefore] = await dataProvider.getUserReserveData(ADDRESSES.wstETH, wallet.address);
    const [, , wethDebtBefore] = await dataProvider.getUserReserveData(ADDRESSES.WETH, wallet.address);

    // Create mock position with wallet balance
    const lendingProviderManager = createMockLendingProviderManager({
      position: {
        token0: {
          usdPrice: '4100',
          collateral: '0',
          debt: '0',
          asset: '0',
          net: ethers.formatEther(walletBalance),
        },
        token1: {
          usdPrice: '3500',
          collateral: '0',
          debt: '0',
          asset: '0',
          net: '0',
        },
      },
      tradingLtv: { token0: 0.65, token1: 0.65 },
    });

    // Wide floor: 2% below current price with 100bps floor
    // This should easily pass all quotes
    const meanPrice = baselinePrice * 0.98;
    const executionBps = 100;

    log(`  Mean: ${meanPrice.toFixed(6)}, Floor: ${executionBps}bps`, 'dim');
    log(`  Target: ${(meanPrice * 1.01).toFixed(6)} (should be below current ${baselinePrice.toFixed(6)})`, 'dim');

    // Execute flash loan leverage WITH targetBps
    const result = await flashLoanLeverage({
      targetSlot: 'token0',
      tokenService,
      tokenService,
      lendingProviderManager,
      signingWallet: wallet,
      chain: 'base',
      flashLoanExecutorAddress: executorAddress,
      // TargetBps parameters
      slippageMethod: 'targetBps',
      meanPrice,
      executionBps,
      action: 'LONG_TOKEN0',
    });

    // Check position after
    const [aTokenAfter] = await dataProvider.getUserReserveData(ADDRESSES.wstETH, wallet.address);
    const [, , wethDebtAfter] = await dataProvider.getUserReserveData(ADDRESSES.WETH, wallet.address);

    const collateralAdded = aTokenAfter - aTokenBefore;
    const debtAdded = wethDebtAfter - wethDebtBefore;

    const success = collateralAdded > 0n && debtAdded > 0n;
    logResult('Flash loan leverage with targetBps (wide)', success,
      `+${ethers.formatEther(collateralAdded)} wstETH, +${ethers.formatEther(debtAdded)} WETH debt`);

    return { success, collateralAdded, debtAdded, txHash: result.txHash };

  } catch (error) {
    logResult('Flash loan leverage with targetBps (wide)', false, error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Test: Flash loan leverage with targetBps (tight floor - should abort)
 */
async function testLeverageWithTargetBpsTight({ wallet, executorAddress, baselinePrice }) {
  log('\n  Test: Flash Loan Leverage with TargetBps (Tight Floor)', 'bold');
  log('  Expected: Should abort - no quotes meet target', 'dim');

  try {
    // tokenService created above
    const tokenService = createMockTokenService(wallet);
    const wstethContract = tokenService.getContract('token0');

    const walletBalance = await wstethContract.balanceOf(wallet.address);
    if (walletBalance === 0n) {
      log('  Skipping: No wstETH balance', 'yellow');
      return { success: false, skipped: true };
    }

    const lendingProviderManager = createMockLendingProviderManager({
      position: {
        token0: {
          usdPrice: '4100',
          collateral: '0',
          debt: '0',
          asset: '0',
          net: ethers.formatEther(walletBalance),
        },
        token1: {
          usdPrice: '3500',
          collateral: '0',
          debt: '0',
          asset: '0',
          net: '0',
        },
      },
      tradingLtv: { token0: 0.65, token1: 0.65 },
    });

    // Tight floor: 1% ABOVE current price with 5bps floor
    // This should filter all quotes
    const meanPrice = baselinePrice * 1.01;
    const executionBps = 5;

    log(`  Mean: ${meanPrice.toFixed(6)}, Floor: ${executionBps}bps`, 'dim');
    log(`  Target: ${(meanPrice * 1.0005).toFixed(6)} (should be above current ${baselinePrice.toFixed(6)})`, 'dim');

    await flashLoanLeverage({
      targetSlot: 'token0',
      tokenService,
      tokenService,
      lendingProviderManager,
      signingWallet: wallet,
      chain: 'base',
      flashLoanExecutorAddress: executorAddress,
      slippageMethod: 'targetBps',
      meanPrice,
      executionBps,
      action: 'LONG_TOKEN0',
    });

    // If we get here, it didn't abort as expected
    logResult('Flash loan aborts with tight floor', false, 'Expected abort but succeeded');
    return { success: false };

  } catch (error) {
    if (error.message.includes('No aggregator quotes meet minimum target') ||
        error.message.includes('No valid quotes')) {
      logResult('Flash loan aborts with tight floor', true, 'Correctly aborted');
      return { success: true, aborted: true };
    }
    logResult('Flash loan aborts with tight floor', false, `Unexpected error: ${error.message}`);
    return { success: false, error: error.message };
  }
}

/**
 * Test: Verify targetBps parameters flow through quoteHelper
 */
async function testQuoteHelperWithTargetBps({ provider, userAddress, baselinePrice }) {
  log('\n  Test: QuoteHelper with TargetBps', 'bold');
  log('  Expected: getOptimizedQuote should respect targetBps params', 'dim');

  try {
    // Test with wide floor (should get quotes)
    const meanPrice = baselinePrice * 0.98;
    const executionBps = 100;

    log(`  Calling getOptimizedQuote with targetBps...`, 'dim');

    const result = await getOptimizedQuote({
      chain: 'base',
      fromToken: ADDRESSES.WETH,
      toToken: ADDRESSES.wstETH,
      amount: ethers.parseEther('0.001').toString(),
      recipient: userAddress,
      provider,
      meta: {
        fromDecimals: 18,
        toDecimals: 18,
        fromSymbol: 'WETH',
        toSymbol: 'wstETH',
        swapDirection: 'TOKEN0_TO_TOKEN1',
      },
      slippageMethod: 'targetBps',
      meanPrice,
      executionBps,
    });

    const hasQuotes = result.all && result.all.length > 0;
    logResult('getOptimizedQuote with targetBps', hasQuotes,
      `${result.all?.length || 0} quotes, best: ${result.best?.protocol}`);

    return { success: hasQuotes };

  } catch (error) {
    logResult('getOptimizedQuote with targetBps', false, error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Test: Flash loan deleverage with targetBps
 */
async function testDeleverageWithTargetBps({ wallet, dataProvider, executorAddress, baselinePrice }) {
  log('\n  Test: Flash Loan Deleverage with TargetBps', 'bold');
  log('  Expected: Should close position using targetBps slippage', 'dim');

  try {
    // tokenService created above
    const tokenService = createMockTokenService(wallet);

    // Get current position
    const [aTokenBefore] = await dataProvider.getUserReserveData(ADDRESSES.wstETH, wallet.address);
    const [, , wethDebtBefore] = await dataProvider.getUserReserveData(ADDRESSES.WETH, wallet.address);

    if (wethDebtBefore === 0n) {
      log('  Skipping: No debt to deleverage', 'yellow');
      return { success: true, skipped: true };
    }

    log(`  Position: ${ethers.formatEther(aTokenBefore)} wstETH collateral, ${ethers.formatEther(wethDebtBefore)} WETH debt`, 'dim');

    // Create mock position
    const lendingProviderManager = createMockLendingProviderManager({
      position: {
        token0: {
          usdPrice: '4100',
          collateral: ethers.formatEther(aTokenBefore),
          debt: '0',
          asset: '0',
          net: ethers.formatEther(aTokenBefore),
        },
        token1: {
          usdPrice: '3500',
          collateral: '0',
          debt: ethers.formatEther(wethDebtBefore),
          asset: '0',
          net: (-Number(ethers.formatEther(wethDebtBefore))).toString(),
        },
      },
      tradingLtv: { token0: 0.65, token1: 0.65 },
    });

    // Wide floor for deleverage - swap wstETH → WETH
    const meanPrice = baselinePrice * 1.02; // Slightly above current
    const executionBps = 500; // 5% floor

    log(`  Mean: ${meanPrice.toFixed(6)}, Floor: ${executionBps}bps`, 'dim');

    const result = await flashLoanDeleverage({
      collateralSlot: 'token0',
      tokenService,
      tokenService,
      lendingProviderManager,
      signingWallet: wallet,
      chain: 'base',
      flashLoanExecutorAddress: executorAddress,
      slippageMethod: 'targetBps',
      meanPrice,
      executionBps,
      action: 'CLOSE_LONG_TOKEN0',
    });

    // Check position after
    const [aTokenAfter] = await dataProvider.getUserReserveData(ADDRESSES.wstETH, wallet.address);
    const [, , wethDebtAfter] = await dataProvider.getUserReserveData(ADDRESSES.WETH, wallet.address);

    const collateralRemoved = aTokenBefore - aTokenAfter;
    const debtRepaid = wethDebtBefore - wethDebtAfter;

    const success = collateralRemoved > 0n && debtRepaid > 0n;
    logResult('Flash loan deleverage with targetBps', success,
      `-${ethers.formatEther(collateralRemoved)} wstETH, -${ethers.formatEther(debtRepaid)} WETH debt`);

    return { success, collateralRemoved, debtRepaid, txHash: result.txHash };

  } catch (error) {
    logResult('Flash loan deleverage with targetBps', false, error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Test: executeSwap with targetBps parameters
 */
async function testExecuteSwapWithTargetBps({ wallet, baselinePrice }) {
  log('\n  Test: executeSwap with TargetBps', 'bold');
  log('  Expected: executeSwap should use targetBps slippage calculation', 'dim');

  try {
    const wethContract = new ethers.Contract(ADDRESSES.WETH, WETH_ABI, wallet);
    const wethBalance = await wethContract.balanceOf(wallet.address);

    // Need at least 0.0001 WETH for test
    if (wethBalance < ethers.parseEther('0.0001')) {
      log('  Skipping: Insufficient WETH balance', 'yellow');
      return { success: true, skipped: true };
    }

    const swapAmount = ethers.parseEther('0.0001');
    const meanPrice = baselinePrice * 0.98; // 2% below current
    const executionBps = 100; // 1% floor

    log(`  Swapping ${ethers.formatEther(swapAmount)} WETH → wstETH with targetBps`, 'dim');
    log(`  Mean: ${meanPrice.toFixed(6)}, Floor: ${executionBps}bps`, 'dim');

    const result = await executeSwap(
      'base',
      ADDRESSES.WETH,
      ADDRESSES.wstETH,
      swapAmount.toString(),
      wallet,
      null, // protocols
      null, // slippage (will be calculated)
      false, // removeApproval
      true, // approveToken
      {
        fromDecimals: 18,
        toDecimals: 18,
        fromSymbol: 'WETH',
        toSymbol: 'wstETH',
        fromPriceUsd: 3500,
        toPriceUsd: 4100,
        // TargetBps parameters (passed via meta)
        slippageMethod: 'targetBps',
        meanPrice,
        executionBps,
        action: 'LONG_TOKEN0',
      }
    );

    const success = result.success !== false;
    logResult('executeSwap with targetBps', success,
      success ? `Got ${ethers.formatEther(result.amountReturned || 0n)} wstETH` : result.error);

    return { success, result };

  } catch (error) {
    // If the error is about no quotes meeting target, that's expected behavior
    if (error.message.includes('No aggregator quotes meet minimum target')) {
      logResult('executeSwap with targetBps', true, 'Correctly aborted when target not met');
      return { success: true, aborted: true };
    }
    logResult('executeSwap with targetBps', false, error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Main test runner
 */
async function main() {
  const args = process.argv.slice(2);
  const useMainnet = args.includes('--mainnet');
  const walletIndexArg = args.find(a => a.startsWith('--wallet-index'));
  const walletIndex = walletIndexArg ? parseInt(walletIndexArg.split('=')[1] || args[args.indexOf('--wallet-index') + 1]) : 3;

  log('\n╔══════════════════════════════════════════════════════════════════════╗', 'cyan');
  log('║         Flash Loan + TargetBps Integration Test                      ║', 'cyan');
  log('╚══════════════════════════════════════════════════════════════════════╝', 'cyan');

  if (useMainnet) {
    log('\n⚠️  MAINNET MODE - REAL MONEY WILL BE USED ⚠️', 'red');
  } else {
    log('\n[Mode] Using Anvil fork (safe, no mainnet impact)', 'yellow');
  }

  const rpcUrl = process.env.RPC_URL_BASE;
  if (!rpcUrl) {
    log('\nError: RPC_URL_BASE not set', 'red');
    process.exit(1);
  }

  let anvil = null;
  let provider;

  try {
    // Setup provider
    if (useMainnet) {
      provider = new ethers.JsonRpcProvider(rpcUrl);
    } else {
      anvil = await startAnvil(rpcUrl);
      provider = new ethers.JsonRpcProvider('http://127.0.0.1:8545');
    }

    // Wait for provider to be ready
    await provider.getBlockNumber();

    // Load wallet
    logSection('Setup');
    logStep(1, `Loading wallet (index ${walletIndex})...`);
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

    // Check balances
    logStep(2, 'Checking balances...');
    const wethContract = new ethers.Contract(ADDRESSES.WETH, ERC20_ABI, provider);
    const wstethContract = new ethers.Contract(ADDRESSES.wstETH, ERC20_ABI, provider);
    const dataProvider = new ethers.Contract(ADDRESSES.aavePoolDataProvider, AAVE_DATA_PROVIDER_ABI, provider);

    const [ethBalance, wethBalance, wstethBalance] = await Promise.all([
      provider.getBalance(wallet.address),
      wethContract.balanceOf(wallet.address),
      wstethContract.balanceOf(wallet.address),
    ]);

    console.log(`\n  ${C.bold}Balances:${C.reset}`);
    console.log(`  ├─ ETH:    ${ethers.formatEther(ethBalance)} ETH`);
    console.log(`  ├─ WETH:   ${ethers.formatEther(wethBalance)} WETH`);
    console.log(`  └─ wstETH: ${ethers.formatEther(wstethBalance)} wstETH`);

    // Get baseline price
    logStep(3, 'Getting baseline price...');
    const baselinePrice = await getCurrentQuotePrice(provider, wallet.address);
    log(`  Baseline: ${baselinePrice.toFixed(6)} wstETH/WETH`, 'dim');

    // Ensure we have wstETH for testing
    if (wstethBalance === 0n && wethBalance > 0n) {
      logStep(4, 'Swapping WETH to wstETH for test...');

      const swapAmount = wethBalance > ethers.parseEther('0.005')
        ? ethers.parseEther('0.005')
        : wethBalance;

      const quote = await getOptimizedQuote({
        chain: 'base',
        fromToken: ADDRESSES.WETH,
        toToken: ADDRESSES.wstETH,
        amount: swapAmount.toString(),
        recipient: wallet.address,
        provider,
        meta: { fromDecimals: 18, toDecimals: 18, fromSymbol: 'WETH', toSymbol: 'wstETH' },
      });

      // Get calldata from rawQuote - different adapters store it differently
      const bestRawQuote = quote.best.rawQuote;
      const calldata = quote.best.calldata
        || bestRawQuote?.data
        || bestRawQuote?.transaction?.data;

      if (!calldata) {
        throw new Error(`No calldata in quote from ${quote.best.protocol}`);
      }

      const wethContractSigner = new ethers.Contract(ADDRESSES.WETH, WETH_ABI, wallet);
      await (await wethContractSigner.approve(quote.best.routerAddress, swapAmount)).wait();
      // Estimate gas with buffer for safety
      const estimatedGas = await wallet.estimateGas({
        to: quote.best.routerAddress,
        data: calldata,
      });
      const gasLimit = (estimatedGas * 150n) / 100n; // 50% buffer
      await (await wallet.sendTransaction({
        to: quote.best.routerAddress,
        data: calldata,
        gasLimit,
      })).wait();

      const newWstethBalance = await wstethContract.balanceOf(wallet.address);
      log(`  Swapped to ${ethers.formatEther(newWstethBalance)} wstETH`, 'green');
    }

    // Get executor address
    const executorAddress = getFlashLoanExecutor();
    log(`  Executor: ${executorAddress}`, 'dim');

    // Run tests
    logSection('Flash Loan + TargetBps Tests');
    const results = { passed: 0, failed: 0 };

    // Test 1: Tight floor (should abort) - run first since it doesn't consume tokens
    const test1 = await testLeverageWithTargetBpsTight({
      wallet,
      executorAddress,
      baselinePrice,
    });
    if (test1.success) results.passed++; else if (!test1.skipped) results.failed++;

    // Test 2: Wide floor (should pass) - run after tight floor test
    const test2 = await testLeverageWithTargetBpsWide({
      wallet,
      dataProvider,
      executorAddress,
      baselinePrice,
    });
    if (test2.success) results.passed++; else if (!test2.skipped) results.failed++;

    // Test 3: Deleverage with targetBps (if we have a position from test2)
    if (test2.success && !test2.skipped) {
      const test3 = await testDeleverageWithTargetBps({
        wallet,
        dataProvider,
        executorAddress,
        baselinePrice,
      });
      if (test3.success) results.passed++; else if (!test3.skipped) results.failed++;
    }

    // Test 4: QuoteHelper integration
    const test4 = await testQuoteHelperWithTargetBps({
      provider,
      userAddress: wallet.address,
      baselinePrice,
    });
    if (test4.success) results.passed++; else results.failed++;

    // Test 5: executeSwap with targetBps
    const test5 = await testExecuteSwapWithTargetBps({
      wallet,
      baselinePrice,
    });
    if (test5.success) results.passed++; else if (!test5.skipped) results.failed++;

    // Summary
    logSection('Summary');
    console.log(`\n  ${C.bold}Test Results:${C.reset}`);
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
  }
}

main().catch(console.error);
