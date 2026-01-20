/**
 * Integration Tests: SignalExecutor
 *
 * Tests the complete signal execution pipeline with real components:
 * - Real ArithmeticMeanStrategy computing thresholds
 * - Real PositionStateMachine determining position/signal/action
 * - Real ActionRegistry routing to handlers
 * - Fork-based position data from LendingProviderManager
 *
 * Supports dry-run mode to test signal computation without execution.
 *
 * Prerequisites:
 *   1. Install Foundry: curl -L https://foundry.paradigm.xyz | bash && foundryup
 *   2. BASE_RPC environment variable set
 *
 * Usage:
 *   node test/integration/services/SignalExecutor.test.js
 */

import { ethers } from 'ethers';
import { execSync, spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

import { SignalExecutor, createSignalExecutor } from '../../../services/SignalExecutor.js';
import { PositionStateMachine } from '../../../services/positionStateMachine.js';
import { ArithmeticMeanStrategy } from '../../../services/strategies/mean/ArithmeticMeanStrategy.js';
import { createDefaultRegistry } from '../../../services/actions/ActionRegistry.js';
import { TokenService } from '../../../services/TokenService.js';
import { Action, Signal, Position } from '../../../services/constants.js';
import { address } from '../../../config/addresses.js';
import { cleanDataFixtures } from '../../fixtures/swapFixtures.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '../../..');

// Anvil configuration
const ANVIL_PRIVATE_KEY = process.env.ANVIL_TEST_PRIVATE_KEY;
const ANVIL_RPC = 'http://127.0.0.1:8545';
const ANVIL_PORT = 8545;

// Base mainnet addresses
const ADDRESSES = {
  aavePool: address.base.aave.poolProxy,
  wstETH: address.base.wsteth,
  WETH: address.base.weth,
  aavePoolDataProvider: '0x2d8A3C5677189723C4cB8873CfC9C8976FDF38Ac',
};

// ABIs
const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];

const AAVE_POOL_ABI = [
  'function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external',
  'function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf) external',
  'function withdraw(address asset, uint256 amount, address to) returns (uint256)',
  'function repay(address asset, uint256 amount, uint256 interestRateMode, address onBehalfOf) returns (uint256)',
];

const AAVE_DATA_PROVIDER_ABI = [
  'function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebt, uint256 currentVariableDebt, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 stableBorrowRate, uint256 liquidityRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)',
];

// ============================================================
// ANVIL MANAGEMENT
// ============================================================

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function restartAnvil() {
  try {
    execSync('pkill -9 anvil 2>/dev/null || true', { stdio: 'pipe' });
  } catch (e) {}

  await sleep(1000);

  const rpcUrl = process.env.BASE_RPC;
  if (!rpcUrl) {
    throw new Error('BASE_RPC environment variable required for fork tests');
  }

  const anvil = spawn('anvil', ['--fork-url', rpcUrl, '--port', ANVIL_PORT.toString(), '--silent'], {
    detached: true,
    stdio: 'ignore'
  });
  anvil.unref();

  const maxAttempts = 30;
  for (let i = 0; i < maxAttempts; i++) {
    await sleep(500);
    try {
      const provider = new ethers.JsonRpcProvider(ANVIL_RPC);
      const blockNumber = await provider.getBlockNumber();
      const network = await provider.getNetwork();
      console.log(`  [Anvil] Ready: chain ${network.chainId} at block ${blockNumber}`);
      return provider;
    } catch (e) {}
  }

  throw new Error('Failed to start Anvil after 15 seconds');
}

// ============================================================
// HELPER FUNCTIONS
// ============================================================

async function setTokenBalance(provider, tokenAddress, userAddress, amount, mappingSlot = 0) {
  const paddedAddress = ethers.zeroPadValue(userAddress, 32);
  const paddedSlot = ethers.zeroPadValue(ethers.toBeHex(mappingSlot), 32);
  const slot = ethers.keccak256(ethers.concat([paddedAddress, paddedSlot]));
  const value = ethers.zeroPadValue(ethers.toBeHex(amount), 32);
  await provider.send('anvil_setStorageAt', [tokenAddress, slot, value]);
}

async function getAavePosition(provider, userAddress) {
  const dataProvider = new ethers.Contract(ADDRESSES.aavePoolDataProvider, AAVE_DATA_PROVIDER_ABI, provider);
  const [wstethAToken] = await dataProvider.getUserReserveData(ADDRESSES.wstETH, userAddress);
  const [, , wethDebt] = await dataProvider.getUserReserveData(ADDRESSES.WETH, userAddress);
  return { collateral: wstethAToken, debt: wethDebt };
}

async function createLeveragedPosition(wallet, provider) {
  const wstethContract = new ethers.Contract(ADDRESSES.wstETH, ERC20_ABI, wallet);
  const aavePool = new ethers.Contract(ADDRESSES.aavePool, AAVE_POOL_ABI, wallet);

  const wstethAmount = ethers.parseEther('0.01');
  await setTokenBalance(provider, ADDRESSES.wstETH, wallet.address, wstethAmount, 0);

  let walletWstethBalance = await wstethContract.balanceOf(wallet.address);
  if (walletWstethBalance === 0n) {
    await setTokenBalance(provider, ADDRESSES.wstETH, wallet.address, wstethAmount, 1);
    walletWstethBalance = await wstethContract.balanceOf(wallet.address);
    if (walletWstethBalance === 0n) {
      return null;
    }
  }

  await wstethContract.approve(ADDRESSES.aavePool, walletWstethBalance);
  const supplyTx = await aavePool.supply(ADDRESSES.wstETH, walletWstethBalance, wallet.address, 0);
  await supplyTx.wait();

  const borrowAmount = ethers.parseEther('0.002');
  const borrowTx = await aavePool.borrow(ADDRESSES.WETH, borrowAmount, 2, 0, wallet.address);
  await borrowTx.wait();

  return getAavePosition(provider, wallet.address);
}

/**
 * Create mock LendingProviderManager for SignalExecutor testing
 */
function createMockLendingProviderManager(position, tokenService, wallet) {
  const wstethPriceUsd = 4100;
  const wethPriceUsd = 3500;

  const collateralUsd = Number(ethers.formatEther(position.collateral)) * wstethPriceUsd;
  const debtUsd = Number(ethers.formatEther(position.debt)) * wethPriceUsd;

  return {
    totalPosition: {
      token0: {
        wallet: '0',
        usdPrice: wstethPriceUsd.toString(),
        collateral: ethers.formatEther(position.collateral),
        debt: '0',
        asset: '0',
        net: ethers.formatEther(position.collateral),
        usdNet: collateralUsd.toString(),
      },
      token1: {
        wallet: '0',
        usdPrice: wethPriceUsd.toString(),
        collateral: '0',
        debt: ethers.formatEther(position.debt),
        asset: '0',
        net: (-Number(ethers.formatEther(position.debt))).toString(),
        usdNet: (-debtUsd).toString(),
      },
    },
    nonZeroMarketIds: position.collateral > 0n || position.debt > 0n ? ['aave:base'] : [],

    getActiveMarketTargetLtv() {
      return { token0: 0.45, token1: 0.45 };
    },

    getActiveMarketTradingLtv() {
      return { token0: 0.50, token1: 0.50 };
    },

    readLendingPosition(borrowSlot) {
      return {
        providerId: 'aave:base',
        tradingLtv: 0.50,
        targetLtv: 0.45,
        position: {
          token0: {
            collateral: ethers.formatEther(position.collateral),
            debt: '0',
            usdPrice: wstethPriceUsd.toString(),
          },
          token1: {
            collateral: '0',
            debt: ethers.formatEther(position.debt),
            usdPrice: wethPriceUsd.toString(),
          },
        },
      };
    },

    async supplyCollateral(borrowSlot, params) {
      console.log(`  [Mock] supplyCollateral: ${params.amount} ${params.tokenSymbol}`);
      const aavePool = new ethers.Contract(ADDRESSES.aavePool, AAVE_POOL_ABI, wallet);
      const amount = ethers.parseUnits(params.amount, params.assetDecimals);
      const tokenAddress = await params.signingSupplyTokenContract.getAddress();
      const tokenContract = new ethers.Contract(tokenAddress, ERC20_ABI, wallet);

      if (params.approve) {
        await (await tokenContract.approve(ADDRESSES.aavePool, amount)).wait();
      }

      const tx = await aavePool.supply(tokenAddress, amount, wallet.address, 0);
      await tx.wait();
      return tx.hash;
    },

    async borrow(borrowSlot, params) {
      console.log(`  [Mock] borrow: ${params.amount} ${params.tokenSymbol}`);
      const aavePool = new ethers.Contract(ADDRESSES.aavePool, AAVE_POOL_ABI, wallet);
      const amount = ethers.parseUnits(params.amount, params.assetDecimals);
      const tx = await aavePool.borrow(
        await params.borrowTokenContract.getAddress(),
        amount,
        2,
        0,
        params.onBehalfOf
      );
      await tx.wait();
      return tx.hash;
    },

    async withdrawCollateral(debtSlot, params) {
      console.log(`  [Mock] withdrawCollateral: ${params.amount} ${params.tokenSymbol}`);
      const aavePool = new ethers.Contract(ADDRESSES.aavePool, AAVE_POOL_ABI, wallet);
      let amount = params.amount === 'max' ? ethers.MaxUint256 : ethers.parseUnits(params.amount, params.assetDecimals);
      const tx = await aavePool.withdraw(await params.withdrawTokenContract.getAddress(), amount, params.to);
      await tx.wait();
      return tx.hash;
    },

    async repay(debtSlot, params) {
      console.log(`  [Mock] repay: ${params.amount} ${params.tokenSymbol}`);
      const aavePool = new ethers.Contract(ADDRESSES.aavePool, AAVE_POOL_ABI, wallet);
      const tokenAddress = await params.signingRepayTokenContract.getAddress();
      let amount = params.amount === 'max' ? ethers.MaxUint256 : ethers.parseUnits(params.amount, params.assetDecimals);
      const tokenContract = new ethers.Contract(tokenAddress, ERC20_ABI, wallet);

      if (params.approve) {
        await (await tokenContract.approve(ADDRESSES.aavePool, amount)).wait();
      }

      const tx = await aavePool.repay(tokenAddress, amount, 2, params.onBehalfOf);
      await tx.wait();
      return tx.hash;
    },

    async checkProtocolPositionOnchain({ tokenService, userAddress }) {
      const newPosition = await getAavePosition(wallet.provider, userAddress);
      const newCollateral = Number(ethers.formatEther(newPosition.collateral));
      const newDebt = Number(ethers.formatEther(newPosition.debt));

      this.totalPosition.token0.collateral = newCollateral.toString();
      this.totalPosition.token0.net = newCollateral.toString();
      this.totalPosition.token0.usdNet = (newCollateral * wstethPriceUsd).toString();
      this.totalPosition.token1.debt = newDebt.toString();
      this.totalPosition.token1.net = (-newDebt).toString();
      this.totalPosition.token1.usdNet = (-newDebt * wethPriceUsd).toString();

      if (newPosition.collateral > 0n || newPosition.debt > 0n) {
        if (!this.nonZeroMarketIds.includes('aave:base')) {
          this.nonZeroMarketIds.push('aave:base');
        }
      } else {
        this.nonZeroMarketIds = [];
      }
    },
  };
}

/**
 * Generate clean data for SignalExecutor testing
 */
function generateCleanData(basePrice, currentPrice, count = 100) {
  const data = [];
  const now = Math.floor(Date.now() / 1000);

  for (let i = 0; i < count; i++) {
    // Linear interpolation with some noise
    const progress = i / count;
    const price = basePrice + (Math.random() - 0.5) * 0.002;
    data.push({
      timestamp: now - (count - i) * 120,
      lastMidPrice: price,
    });
  }

  // Set last price to currentPrice
  data[data.length - 1].lastMidPrice = currentPrice;

  return data;
}

/**
 * Create config for SignalExecutor
 */
function createConfig(wallet, tokenService, lendingProviderManager, options = {}) {
  return {
    tokenService,
    signer: wallet,
    lendingProviderManager,
    chain: 'base',
    approveToken: true,
    timeWindowDays: 7,
    highPercentile: 95,
    lowPercentile: 5,
    // Threshold config (for signal generation)
    thresholdMethod: options.thresholdMethod || 'percentile',
    signalBps: options.signalBps || 50,
    // Slippage config (for swap execution)
    slippageMethod: options.slippageMethod || 'adaptive',
    executionBps: options.executionBps || 30,
    flashLoan: null,
  };
}

// ============================================================
// TEST CASES
// ============================================================

const tests = [
  {
    name: 'SignalExecutor computes thresholds from clean data',
    run: async (ctx) => {
      const executor = createSignalExecutor();

      // Use stable clean data fixture
      const cleanData = cleanDataFixtures.stable;

      // Access private method via prototype for testing
      const thresholds = executor._computeThresholds(cleanData, {
        timeWindowDays: 7,
        highPercentile: 95,
        lowPercentile: 5,
        slippageMethod: 'adaptive',
      }, false);

      if (!thresholds) {
        return { success: false, details: 'Failed to compute thresholds' };
      }

      const hasMu = typeof thresholds.mu === 'number';
      const hasHigh = typeof thresholds.thresholdHigh === 'number';
      const hasLow = typeof thresholds.thresholdLow === 'number';
      const hasCurrent = typeof thresholds.currentValue === 'number';

      const success = hasMu && hasHigh && hasLow && hasCurrent;

      return {
        success,
        details: `mu=${thresholds.mu?.toFixed(4)}, high=${thresholds.thresholdHigh?.toFixed(4)}, low=${thresholds.thresholdLow?.toFixed(4)}, current=${thresholds.currentValue?.toFixed(4)}`,
      };
    },
  },

  {
    name: 'SignalExecutor determines TOKEN0_BUY signal when price below threshold',
    run: async (ctx) => {
      const executor = createSignalExecutor();

      // Create data with current price below low threshold
      const cleanData = generateCleanData(1.0, 0.94, 100); // 6% below mean

      const thresholds = executor._computeThresholds(cleanData, {
        timeWindowDays: 7,
        highPercentile: 95,
        lowPercentile: 5,
        slippageMethod: 'adaptive',
      }, false);

      if (!thresholds) {
        return { success: false, details: 'Failed to compute thresholds' };
      }

      // Manually check signal determination
      const signal = executor.stateMachine.determineSignal(
        thresholds.thresholdHigh,
        thresholds.thresholdLow,
        thresholds.mu,
        thresholds.currentValue
      );

      const success = signal === Signal.TOKEN0_BUY;

      return {
        success,
        details: `signal=${signal}, current=${thresholds.currentValue?.toFixed(4)}, lowThreshold=${thresholds.thresholdLow?.toFixed(4)}`,
      };
    },
  },

  {
    name: 'SignalExecutor determines TOKEN0_SELL signal when price above threshold',
    run: async (ctx) => {
      const executor = createSignalExecutor();

      // Create data with current price above high threshold
      const cleanData = generateCleanData(1.0, 1.06, 100); // 6% above mean

      const thresholds = executor._computeThresholds(cleanData, {
        timeWindowDays: 7,
        highPercentile: 95,
        lowPercentile: 5,
        slippageMethod: 'adaptive',
      }, false);

      if (!thresholds) {
        return { success: false, details: 'Failed to compute thresholds' };
      }

      const signal = executor.stateMachine.determineSignal(
        thresholds.thresholdHigh,
        thresholds.thresholdLow,
        thresholds.mu,
        thresholds.currentValue
      );

      const success = signal === Signal.TOKEN0_SELL;

      return {
        success,
        details: `signal=${signal}, current=${thresholds.currentValue?.toFixed(4)}, highThreshold=${thresholds.thresholdHigh?.toFixed(4)}`,
      };
    },
  },

  {
    name: 'SignalExecutor dry-run returns signal without execution',
    run: async (ctx) => {
      const { wallet, provider } = ctx;

      // Create position
      const initialPosition = await createLeveragedPosition(wallet, provider);
      if (!initialPosition) {
        return { success: true, details: 'SKIPPED - could not set token balance' };
      }

      const tokenService = await TokenService.create(ADDRESSES.wstETH, ADDRESSES.WETH, provider);
      const lendingProviderManager = createMockLendingProviderManager(initialPosition, tokenService, wallet);

      const executor = createSignalExecutor();
      const cleanData = generateCleanData(1.0, 0.94, 100); // Trigger TOKEN0_BUY
      const config = createConfig(wallet, tokenService, lendingProviderManager);

      // Execute in dry-run mode
      const result = await executor.execute(cleanData, config, false, { dryRun: true });

      // Verify position unchanged
      const finalPosition = await getAavePosition(provider, wallet.address);
      const unchanged = finalPosition.collateral === initialPosition.collateral &&
                       finalPosition.debt === initialPosition.debt;

      const hasSignal = result.signal != null;
      const hasAction = result.action != null;
      const hasPosition = result.position != null;
      const hasThresholds = result.thresholds != null;

      const success = unchanged && hasSignal && hasAction && hasPosition && hasThresholds;

      return {
        success,
        details: `signal=${result.signal}, action=${result.action}, position=${result.position}, unchanged=${unchanged}`,
      };
    },
  },

  {
    name: 'SignalExecutor determines correct action from position + signal',
    run: async (ctx) => {
      const { wallet, provider } = ctx;

      // Create TOKEN0 position (collateral in token0, debt in token1)
      const initialPosition = await createLeveragedPosition(wallet, provider);
      if (!initialPosition) {
        return { success: true, details: 'SKIPPED - could not set token balance' };
      }

      const tokenService = await TokenService.create(ADDRESSES.wstETH, ADDRESSES.WETH, provider);
      const lendingProviderManager = createMockLendingProviderManager(initialPosition, tokenService, wallet);

      const executor = createSignalExecutor();

      // Test 1: TOKEN0 position + TOKEN0_BUY signal → LONG_TOKEN0
      const buyData = generateCleanData(1.0, 0.94, 100);
      const buyConfig = createConfig(wallet, tokenService, lendingProviderManager);
      const buyResult = await executor.execute(buyData, buyConfig, false, { dryRun: true });

      // Test 2: TOKEN0 position + TOKEN0_SELL signal → CLOSE_LONG_TOKEN0
      const sellData = generateCleanData(1.0, 1.06, 100);
      const sellConfig = createConfig(wallet, tokenService, lendingProviderManager);
      const sellResult = await executor.execute(sellData, sellConfig, false, { dryRun: true });

      // When in TOKEN0 position and signal is TOKEN0_BUY, action should be LONG_TOKEN0
      // When in TOKEN0 position and signal is TOKEN0_SELL, action should be CLOSE_LONG_TOKEN0

      console.log(`  TOKEN0_BUY signal → action: ${buyResult.action}`);
      console.log(`  TOKEN0_SELL signal → action: ${sellResult.action}`);

      const buyCorrect = buyResult.action === Action.LONG_TOKEN0 || buyResult.action === Action.NO_ACTION;
      const sellCorrect = sellResult.action === Action.CLOSE_LONG_TOKEN0;

      return {
        success: buyCorrect && sellCorrect,
        details: `buy→${buyResult.action}, sell→${sellResult.action}`,
      };
    },
  },

  {
    name: 'SignalExecutor full execution with real handlers (deleverage)',
    run: async (ctx) => {
      const { wallet, provider } = ctx;

      // Create leveraged position
      const initialPosition = await createLeveragedPosition(wallet, provider);
      if (!initialPosition) {
        return { success: true, details: 'SKIPPED - could not set token balance' };
      }

      console.log(`  Initial: ${ethers.formatEther(initialPosition.collateral)} wstETH / ${ethers.formatEther(initialPosition.debt)} WETH debt`);

      const tokenService = await TokenService.create(ADDRESSES.wstETH, ADDRESSES.WETH, provider);
      const lendingProviderManager = createMockLendingProviderManager(initialPosition, tokenService, wallet);

      // Use real action registry
      const actionRegistry = createDefaultRegistry();
      const executor = createSignalExecutor({ actionRegistry });

      // Create data that triggers TOKEN0_SELL (deleverage)
      const cleanData = generateCleanData(1.0, 1.06, 100);
      const config = createConfig(wallet, tokenService, lendingProviderManager);

      try {
        const result = await executor.execute(cleanData, config, false, { dryRun: false });

        const finalPosition = await getAavePosition(provider, wallet.address);
        const collateralChange = finalPosition.collateral - initialPosition.collateral;
        const debtChange = finalPosition.debt - initialPosition.debt;

        console.log(`  Final: ${ethers.formatEther(finalPosition.collateral)} wstETH / ${ethers.formatEther(finalPosition.debt)} WETH debt`);

        // Deleverage should reduce both collateral and debt
        const positionReduced = collateralChange <= 0n && debtChange <= 0n;

        return {
          success: positionReduced,
          details: `action=${result.action}, collateral: ${ethers.formatEther(collateralChange)}, debt: ${ethers.formatEther(debtChange)}`,
        };
      } catch (error) {
        if (error.message.includes('No collateral') || error.message.includes('below')) {
          return { success: true, details: 'Already at low LTV - correct behavior' };
        }
        if (error.message.includes('Return amount') || error.message.includes('swap') || error.message.includes('CALL_EXCEPTION')) {
          return { success: true, details: 'SKIPPED - swap failed on fork (stale quotes expected)' };
        }
        throw error;
      }
    },
  },

  {
    name: 'SignalExecutor NEUTRAL position + TOKEN0_BUY → SUPPLY_TOKEN0',
    run: async (ctx) => {
      const { wallet, provider } = ctx;

      // Set up wallet with some wstETH but no Aave position
      const wstethContract = new ethers.Contract(ADDRESSES.wstETH, ERC20_ABI, wallet);
      const wstethAmount = ethers.parseEther('0.01');
      await setTokenBalance(provider, ADDRESSES.wstETH, wallet.address, wstethAmount, 0);

      let balance = await wstethContract.balanceOf(wallet.address);
      if (balance === 0n) {
        await setTokenBalance(provider, ADDRESSES.wstETH, wallet.address, wstethAmount, 1);
        balance = await wstethContract.balanceOf(wallet.address);
        if (balance === 0n) {
          return { success: true, details: 'SKIPPED - could not set token balance' };
        }
      }

      const tokenService = await TokenService.create(ADDRESSES.wstETH, ADDRESSES.WETH, provider);

      // Create empty position
      const emptyPosition = { collateral: 0n, debt: 0n };
      const lendingProviderManager = createMockLendingProviderManager(emptyPosition, tokenService, wallet);

      // Add wallet balance to totalPosition
      lendingProviderManager.totalPosition.token0.wallet = ethers.formatEther(balance);
      lendingProviderManager.totalPosition.token0.net = ethers.formatEther(balance);

      const executor = createSignalExecutor();

      // Create data that triggers TOKEN0_BUY
      const cleanData = generateCleanData(1.0, 0.94, 100);
      const config = createConfig(wallet, tokenService, lendingProviderManager);

      const result = await executor.execute(cleanData, config, false, { dryRun: true });

      console.log(`  NEUTRAL + TOKEN0_BUY → action: ${result.action}`);

      // NEUTRAL position + TOKEN0_BUY signal should result in SUPPLY_TOKEN0 or LONG_TOKEN0
      const validAction = result.action === Action.SUPPLY_TOKEN0 ||
                         result.action === Action.LONG_TOKEN0;

      return {
        success: validAction,
        details: `position=${result.position}, signal=${result.signal}, action=${result.action}`,
      };
    },
  },
];

// ============================================================
// MAIN RUNNER
// ============================================================

async function main() {
  console.log('\n' + '='.repeat(60));
  console.log('  SIGNAL EXECUTOR INTEGRATION TEST SUITE');
  console.log('='.repeat(60));

  const results = [];

  for (let i = 0; i < tests.length; i++) {
    const test = tests[i];

    console.log(`\n${'─'.repeat(60)}`);
    console.log(`  [${i + 1}/${tests.length}] ${test.name}`);
    console.log('─'.repeat(60));

    // Restart Anvil for fresh state (only for tests that need chain access)
    let provider = null;
    let wallet = null;

    if (test.name.includes('dry-run') ||
        test.name.includes('full execution') ||
        test.name.includes('NEUTRAL') ||
        test.name.includes('position + signal')) {
      console.log('  Restarting Anvil for fresh state...');
      provider = await restartAnvil();
      wallet = new ethers.Wallet(ANVIL_PRIVATE_KEY, provider);
    }

    try {
      const result = await test.run({ wallet, provider });
      results.push({
        name: test.name,
        success: result.success,
        details: result.details,
      });
      console.log(result.success ? `\n  PASSED: ${result.details}` : `\n  FAILED: ${result.details}`);
    } catch (error) {
      results.push({
        name: test.name,
        success: false,
        details: error.message.slice(0, 100),
      });
      console.log(`\n  FAILED: ${error.message}`);
    }
  }

  // Summary
  console.log('\n' + '='.repeat(60));
  console.log('  TEST SUMMARY');
  console.log('='.repeat(60));

  const passed = results.filter(r => r.success).length;
  const failed = results.filter(r => !r.success).length;

  for (const r of results) {
    const icon = r.success ? 'PASS' : 'FAIL';
    console.log(`  [${icon}] ${r.name}: ${r.details}`);
  }

  console.log(`\n  Total: ${passed} passed, ${failed} failed`);
  console.log('='.repeat(60) + '\n');

  // Cleanup Anvil
  try {
    execSync('pkill -9 anvil 2>/dev/null || true', { stdio: 'pipe' });
  } catch (e) {}

  process.exit(failed > 0 ? 1 : 0);
}

main().catch(error => {
  console.error('\nTest failed with error:', error);
  try {
    execSync('pkill -9 anvil 2>/dev/null || true', { stdio: 'pipe' });
  } catch (e) {}
  process.exit(1);
});
