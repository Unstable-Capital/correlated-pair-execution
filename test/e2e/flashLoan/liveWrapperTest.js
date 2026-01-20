/**
 * Flash Loan Live Wrapper Test
 *
 * Live on-chain test using production wrapper functions (flashLoanLeverage, flashLoanDeleverage).
 * Tests all combinations of flash loan providers and lending protocols.
 *
 * Test Matrix (Leverage + Deleverage for each):
 *   Flash Loan Provider | Lending Protocol | Status
 *   --------------------|------------------|--------
 *   Balancer            | Aave             | Always tested
 *   Morpho              | Aave             | Always tested
 *   Balancer            | Morpho           | If liquidity available
 *   Morpho              | Morpho           | If liquidity available
 *
 * Initialization:
 *   1. Clean up any existing positions (Aave and Morpho)
 *   2. Convert any wstETH back to WETH
 *   3. Convert portion of WETH to wstETH for testing
 *   (Test amounts are adaptive to available WETH balance)
 *
 * Prerequisites:
 *   1. FLASH_LOAN_EXECUTOR_ADDRESS in .env (deployed contract)
 *   2. Wallet must OWN the FlashLoanExecutor contract
 *   3. Wallet with sufficient ETH/WETH balance
 *
 * Usage:
 *   node leverage/flashLoan/test/liveWrapperTest.js [command]
 *
 * Commands:
 *   all           - Run all tests (default)
 *   aave          - Test Aave lending (leverage + deleverage)
 *   morpho        - Test Morpho lending (leverage + deleverage)
 *   leverage      - Test leverage only (Aave + Balancer)
 *   deleverage    - Test deleverage only (closes existing position)
 *   check         - Check wallet balance and Morpho liquidity
 *   cleanup       - Just run cleanup (deleverage + convert to WETH)
 */

import { ethers } from 'ethers';
import { config } from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

import { flashLoanLeverage, flashLoanDeleverage } from '../../../leverage/flashLoanLeverage.js';
import { buildSigningWallet } from '../../../services/utils.js';
import {
  createTokenService,
  createMockLendingProviderManager,
  calculateMeanPrice,
  getWalletBalances,
  getAavePosition,
  getMorphoPosition,
  findMorphoMarket,
  runFullCleanup,
  initializeTestBalance,
  DEFAULT_CONFIG,
} from '../../helpers/positionHelper.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '../../..');

// Load .env
config({ path: join(PROJECT_ROOT, '.env') });

// ============================================================
// CONFIGURATION
// ============================================================

const CONFIG = {
  ...DEFAULT_CONFIG,
  walletIndex: 3, // Wallet to use for testing (must own the FlashLoanExecutor contract)
  executorAddress: process.env.FLASH_LOAN_EXECUTOR_ADDRESS,

  // TargetBps slippage configuration (generous for testing)
  slippageMethod: 'targetBps',
  signalBps: 500,          // Signal threshold: 5%
  executionBps: 500,  // Execution floor: 5%

  // Test configuration
  minWethForGas: ethers.parseEther('0.0002'),
};

// ============================================================
// HELPER FUNCTIONS
// ============================================================

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Wrapper to run cleanup using positionHelper
 */
async function runCleanup(wallet, morphoMarket = null) {
  return runFullCleanup(wallet, CONFIG.executorAddress, morphoMarket, CONFIG);
}

// ============================================================
// TEST FUNCTIONS
// ============================================================

/**
 * Check wallet balance and Morpho liquidity
 */
async function checkStatus() {
  console.log('\n' + '─'.repeat(60));
  console.log('  STATUS CHECK');
  console.log('─'.repeat(60));

  if (!CONFIG.executorAddress) {
    console.log('\n  ❌ FLASH_LOAN_EXECUTOR_ADDRESS not set in .env');
    return;
  }
  console.log(`\n  Contract: ${CONFIG.executorAddress}`);

  const wallet = buildSigningWallet(CONFIG.chain, CONFIG.walletIndex);
  console.log(`  Wallet: ${wallet.address}`);

  const balances = await getWalletBalances(wallet, CONFIG);
  console.log(`\n  Balances:`);
  console.log(`    ETH:    ${ethers.formatEther(balances.ethBalance)}`);
  console.log(`    WETH:   ${ethers.formatEther(balances.wethBalance)}`);
  console.log(`    wstETH: ${ethers.formatEther(balances.wstethBalance)}`);

  const position = await getAavePosition(wallet.provider, wallet.address, CONFIG);
  console.log(`\n  Aave Position:`);
  console.log(`    Collateral: ${ethers.formatEther(position.collateral)} wstETH`);
  console.log(`    Debt:       ${ethers.formatEther(position.debt)} WETH`);

  console.log(`\n  Morpho Lending Liquidity:`);
  const minAmount = ethers.parseEther('0.001');
  await findMorphoMarket(minAmount, CONFIG);

  const totalValue = balances.wethBalance + balances.wstethBalance;
  console.log(`\n  Ready to test: ${totalValue > CONFIG.minWethForGas ? '✓ Yes' : '✗ No (need more funds)'}`);
}

/**
 * Test: Aave Lending + Balancer Flash Loan (Leverage)
 */
async function testAaveBalancerLeverage(wallet, testBalance) {
  console.log('\n' + '─'.repeat(60));
  console.log('  TEST: Aave + Balancer (Leverage)');
  console.log('─'.repeat(60));

  const tokenService = createTokenService(wallet, CONFIG);

  console.log(`\n  Test balance: ${ethers.formatEther(testBalance)} wstETH`);

  const lendingProviderManager = createMockLendingProviderManager({
    walletBalance: testBalance,
    collateral: 0n,
    debt: 0n,
    marketId: 'aave:base',
  }, CONFIG);

  const positionBefore = await getAavePosition(wallet.provider, wallet.address, CONFIG);
  console.log(`  Position before: ${ethers.formatEther(positionBefore.collateral)} wstETH / ${ethers.formatEther(positionBefore.debt)} WETH debt`);

  console.log(`\n  Executing flashLoanLeverage (targetBps slippage)...`);
  console.log(`    Signal BPS: ${CONFIG.signalBps}, Execution Floor BPS: ${CONFIG.executionBps}`);

  try {
    const result = await flashLoanLeverage({
      targetSlot: 'token0',
      tokenService: createTokenService(wallet, CONFIG),
      tokenService,
      lendingProviderManager,
      signingWallet: wallet,
      chain: CONFIG.chain,
      flashLoanExecutorAddress: CONFIG.executorAddress,
      signalPrice: null,
      slippageMethod: CONFIG.slippageMethod,
      meanPrice: calculateMeanPrice(CONFIG),
      executionBps: CONFIG.executionBps,
      signal: 'LONG_TOKEN0',
      forceFlashLoanProvider: 'balancer',
    });

    console.log(`  ✓ Tx confirmed: ${result.txHash}`);

    const positionAfter = await getAavePosition(wallet.provider, wallet.address, CONFIG);
    const collateralAdded = positionAfter.collateral - positionBefore.collateral;
    const debtAdded = positionAfter.debt - positionBefore.debt;

    console.log(`\n  Result: +${ethers.formatEther(collateralAdded)} wstETH / +${ethers.formatEther(debtAdded)} WETH debt`);
    console.log('\n  ✅ PASSED');

    return { success: true, txHash: result.txHash, collateralAdded, debtAdded };
  } catch (error) {
    console.log(`\n  ❌ FAILED: ${error.message}`);
    return { success: false, error: error.message };
  }
}

/**
 * Test: Aave Lending + Balancer Flash Loan (Deleverage)
 */
async function testAaveBalancerDeleverage(wallet) {
  console.log('\n' + '─'.repeat(60));
  console.log('  TEST: Aave + Balancer (Deleverage)');
  console.log('─'.repeat(60));

  const tokenService = createTokenService(wallet, CONFIG);
  const positionBefore = await getAavePosition(wallet.provider, wallet.address, CONFIG);

  if (positionBefore.debt === 0n) {
    console.log('\n  ⚠️ SKIPPED: No Aave debt to deleverage');
    return { success: true, skipped: true };
  }

  console.log(`\n  Position: ${ethers.formatEther(positionBefore.collateral)} wstETH / ${ethers.formatEther(positionBefore.debt)} WETH debt`);

  const lendingProviderManager = createMockLendingProviderManager({
    walletBalance: 0n,
    collateral: positionBefore.collateral,
    debt: positionBefore.debt,
    marketId: 'aave:base',
  }, CONFIG);

  console.log(`\n  Executing flashLoanDeleverage (Balancer)...`);

  try {
    const result = await flashLoanDeleverage({
      collateralSlot: 'token0',
      tokenService: createTokenService(wallet, CONFIG),
      tokenService,
      lendingProviderManager,
      signingWallet: wallet,
      chain: CONFIG.chain,
      flashLoanExecutorAddress: CONFIG.executorAddress,
      signalPrice: null,
      slippageMethod: CONFIG.slippageMethod,
      meanPrice: calculateMeanPrice(CONFIG),
      executionBps: CONFIG.executionBps,
      signal: 'TOKEN0_MEAN_REVERT',
      forceFlashLoanProvider: 'balancer',
    });

    console.log(`  ✓ Tx confirmed: ${result.txHash}`);

    const positionAfter = await getAavePosition(wallet.provider, wallet.address, CONFIG);
    const collateralRemoved = positionBefore.collateral - positionAfter.collateral;
    const debtRepaid = positionBefore.debt - positionAfter.debt;

    console.log(`\n  Result: -${ethers.formatEther(collateralRemoved)} wstETH / -${ethers.formatEther(debtRepaid)} WETH debt`);
    console.log(`  Final:  ${ethers.formatEther(positionAfter.collateral)} wstETH / ${ethers.formatEther(positionAfter.debt)} WETH debt`);
    console.log('\n  ✅ PASSED');

    return { success: true, txHash: result.txHash, collateralRemoved, debtRepaid };
  } catch (error) {
    console.log(`\n  ❌ FAILED: ${error.message}`);
    return { success: false, error: error.message };
  }
}

/**
 * Test: Aave Lending + Morpho Flash Loan (Leverage)
 */
async function testAaveMorphoFlashLeverage(wallet, testBalance) {
  console.log('\n' + '─'.repeat(60));
  console.log('  TEST: Aave + Morpho Flash (Leverage)');
  console.log('─'.repeat(60));

  const tokenService = createTokenService(wallet, CONFIG);

  console.log(`\n  Test balance: ${ethers.formatEther(testBalance)} wstETH`);

  const lendingProviderManager = createMockLendingProviderManager({
    walletBalance: testBalance,
    collateral: 0n,
    debt: 0n,
    marketId: 'aave:base',
  }, CONFIG);

  const positionBefore = await getAavePosition(wallet.provider, wallet.address, CONFIG);
  console.log(`  Position before: ${ethers.formatEther(positionBefore.collateral)} wstETH / ${ethers.formatEther(positionBefore.debt)} WETH debt`);

  console.log(`\n  Executing flashLoanLeverage with Morpho flash loan...`);

  try {
    const result = await flashLoanLeverage({
      targetSlot: 'token0',
      tokenService: createTokenService(wallet, CONFIG),
      tokenService,
      lendingProviderManager,
      signingWallet: wallet,
      chain: CONFIG.chain,
      flashLoanExecutorAddress: CONFIG.executorAddress,
      signalPrice: null,
      slippageMethod: CONFIG.slippageMethod,
      meanPrice: calculateMeanPrice(CONFIG),
      executionBps: CONFIG.executionBps,
      signal: 'LONG_TOKEN0',
      forceFlashLoanProvider: 'morpho',
    });

    console.log(`  ✓ Tx confirmed: ${result.txHash}`);

    const positionAfter = await getAavePosition(wallet.provider, wallet.address, CONFIG);
    const collateralAdded = positionAfter.collateral - positionBefore.collateral;
    const debtAdded = positionAfter.debt - positionBefore.debt;

    console.log(`\n  Result: +${ethers.formatEther(collateralAdded)} wstETH / +${ethers.formatEther(debtAdded)} WETH debt`);
    console.log('\n  ✅ PASSED');

    return { success: true, txHash: result.txHash, collateralAdded, debtAdded };
  } catch (error) {
    console.log(`\n  ❌ FAILED: ${error.message}`);
    return { success: false, error: error.message };
  }
}

/**
 * Test: Aave Lending + Morpho Flash Loan (Deleverage)
 */
async function testAaveMorphoFlashDeleverage(wallet) {
  console.log('\n' + '─'.repeat(60));
  console.log('  TEST: Aave + Morpho Flash (Deleverage)');
  console.log('─'.repeat(60));

  const tokenService = createTokenService(wallet, CONFIG);
  const positionBefore = await getAavePosition(wallet.provider, wallet.address, CONFIG);

  if (positionBefore.debt === 0n) {
    console.log('\n  ⚠️ SKIPPED: No Aave debt to deleverage');
    return { success: true, skipped: true };
  }

  console.log(`\n  Position: ${ethers.formatEther(positionBefore.collateral)} wstETH / ${ethers.formatEther(positionBefore.debt)} WETH debt`);

  const lendingProviderManager = createMockLendingProviderManager({
    walletBalance: 0n,
    collateral: positionBefore.collateral,
    debt: positionBefore.debt,
    marketId: 'aave:base',
  }, CONFIG);

  console.log(`\n  Executing flashLoanDeleverage (Morpho flash)...`);

  try {
    const result = await flashLoanDeleverage({
      collateralSlot: 'token0',
      tokenService: createTokenService(wallet, CONFIG),
      tokenService,
      lendingProviderManager,
      signingWallet: wallet,
      chain: CONFIG.chain,
      flashLoanExecutorAddress: CONFIG.executorAddress,
      signalPrice: null,
      slippageMethod: CONFIG.slippageMethod,
      meanPrice: calculateMeanPrice(CONFIG),
      executionBps: CONFIG.executionBps,
      signal: 'TOKEN0_MEAN_REVERT',
      forceFlashLoanProvider: 'morpho',
    });

    console.log(`  ✓ Tx confirmed: ${result.txHash}`);

    const positionAfter = await getAavePosition(wallet.provider, wallet.address, CONFIG);
    const collateralRemoved = positionBefore.collateral - positionAfter.collateral;
    const debtRepaid = positionBefore.debt - positionAfter.debt;

    console.log(`\n  Result: -${ethers.formatEther(collateralRemoved)} wstETH / -${ethers.formatEther(debtRepaid)} WETH debt`);
    console.log(`  Final:  ${ethers.formatEther(positionAfter.collateral)} wstETH / ${ethers.formatEther(positionAfter.debt)} WETH debt`);
    console.log('\n  ✅ PASSED');

    return { success: true, txHash: result.txHash, collateralRemoved, debtRepaid };
  } catch (error) {
    console.log(`\n  ❌ FAILED: ${error.message}`);
    return { success: false, error: error.message };
  }
}

/**
 * Test: Morpho Lending + Balancer Flash Loan (Leverage)
 */
async function testMorphoBalancerLeverage(wallet, testBalance) {
  console.log('\n' + '─'.repeat(60));
  console.log('  TEST: Morpho Lending + Balancer (Leverage)');
  console.log('─'.repeat(60));

  const tokenService = createTokenService(wallet, CONFIG);

  console.log(`\n  Test balance: ${ethers.formatEther(testBalance)} wstETH`);

  // Find Morpho market with liquidity
  const morphoMarket = await findMorphoMarket(testBalance / 2n, CONFIG);
  if (!morphoMarket) {
    console.log('\n  ⚠️ SKIPPED: No Morpho market with sufficient liquidity');
    return { success: true, skipped: true };
  }

  const lendingProviderManager = createMockLendingProviderManager({
    walletBalance: testBalance,
    collateral: 0n,
    debt: 0n,
    marketId: `morpho:${morphoMarket.uniqueKey}`,
    morphoMarketParams: morphoMarket.marketParams,
  }, CONFIG);

  console.log(`\n  Executing flashLoanLeverage with Morpho lending...`);

  try {
    const result = await flashLoanLeverage({
      targetSlot: 'token0',
      tokenService: createTokenService(wallet, CONFIG),
      tokenService,
      lendingProviderManager,
      signingWallet: wallet,
      chain: CONFIG.chain,
      flashLoanExecutorAddress: CONFIG.executorAddress,
      signalPrice: null,
      slippageMethod: CONFIG.slippageMethod,
      meanPrice: calculateMeanPrice(CONFIG),
      executionBps: CONFIG.executionBps,
      signal: 'LONG_TOKEN0',
      forceFlashLoanProvider: 'balancer',
    });

    console.log(`  ✓ Tx confirmed: ${result.txHash}`);
    console.log('\n  ✅ PASSED');

    return { success: true, txHash: result.txHash, morphoMarket };
  } catch (error) {
    console.log(`\n  ❌ FAILED: ${error.message}`);
    return { success: false, error: error.message };
  }
}

/**
 * Test: Morpho Lending + Balancer Flash Loan (Deleverage)
 */
async function testMorphoBalancerDeleverage(wallet, morphoMarket) {
  console.log('\n' + '─'.repeat(60));
  console.log('  TEST: Morpho Lending + Balancer (Deleverage)');
  console.log('─'.repeat(60));

  if (!morphoMarket) {
    console.log('\n  ⚠️ SKIPPED: No Morpho market specified');
    return { success: true, skipped: true };
  }

  const tokenService = createTokenService(wallet, CONFIG);
  const positionBefore = await getMorphoPosition(wallet.provider, wallet.address, morphoMarket.uniqueKey, CONFIG);

  if (positionBefore.debt === 0n) {
    console.log('\n  ⚠️ SKIPPED: No Morpho debt to deleverage');
    return { success: true, skipped: true };
  }

  console.log(`\n  Position: ${ethers.formatEther(positionBefore.collateral)} wstETH / ${ethers.formatEther(positionBefore.debt)} WETH debt`);
  console.log(`  Borrow shares: ${positionBefore.borrowShares.toString()}`);

  const lendingProviderManager = createMockLendingProviderManager({
    walletBalance: 0n,
    collateral: positionBefore.collateral,
    debt: positionBefore.debt,
    marketId: `morpho:${morphoMarket.uniqueKey}`,
    morphoMarketParams: morphoMarket.marketParams,
    borrowShares: positionBefore.borrowShares,
  }, CONFIG);

  console.log(`\n  Executing flashLoanDeleverage (Morpho lending + Balancer flash)...`);

  try {
    const result = await flashLoanDeleverage({
      collateralSlot: 'token0',
      tokenService: createTokenService(wallet, CONFIG),
      tokenService,
      lendingProviderManager,
      signingWallet: wallet,
      chain: CONFIG.chain,
      flashLoanExecutorAddress: CONFIG.executorAddress,
      signalPrice: null,
      slippageMethod: CONFIG.slippageMethod,
      meanPrice: calculateMeanPrice(CONFIG),
      executionBps: CONFIG.executionBps,
      signal: 'TOKEN0_MEAN_REVERT',
      forceFlashLoanProvider: 'balancer',
    });

    console.log(`  ✓ Tx confirmed: ${result.txHash}`);

    const positionAfter = await getMorphoPosition(wallet.provider, wallet.address, morphoMarket.uniqueKey, CONFIG);
    const collateralRemoved = positionBefore.collateral - positionAfter.collateral;
    const debtRepaid = positionBefore.debt - positionAfter.debt;

    console.log(`\n  Result: -${ethers.formatEther(collateralRemoved)} wstETH / -${ethers.formatEther(debtRepaid)} WETH debt`);
    console.log(`  Final:  ${ethers.formatEther(positionAfter.collateral)} wstETH / ${ethers.formatEther(positionAfter.debt)} WETH debt`);
    console.log('\n  ✅ PASSED');

    return { success: true, txHash: result.txHash, collateralRemoved, debtRepaid };
  } catch (error) {
    console.log(`\n  ❌ FAILED: ${error.message}`);
    return { success: false, error: error.message };
  }
}

/**
 * Test: Morpho Lending + Morpho Flash Loan (Leverage)
 */
async function testMorphoMorphoLeverage(wallet, testBalance) {
  console.log('\n' + '─'.repeat(60));
  console.log('  TEST: Morpho Lending + Morpho Flash (Leverage)');
  console.log('─'.repeat(60));

  const tokenService = createTokenService(wallet, CONFIG);

  console.log(`\n  Test balance: ${ethers.formatEther(testBalance)} wstETH`);

  // Find Morpho market with liquidity
  const morphoMarket = await findMorphoMarket(testBalance / 2n, CONFIG);
  if (!morphoMarket) {
    console.log('\n  ⚠️ SKIPPED: No Morpho market with sufficient liquidity');
    return { success: true, skipped: true };
  }

  const lendingProviderManager = createMockLendingProviderManager({
    walletBalance: testBalance,
    collateral: 0n,
    debt: 0n,
    marketId: `morpho:${morphoMarket.uniqueKey}`,
    morphoMarketParams: morphoMarket.marketParams,
  }, CONFIG);

  console.log(`\n  Executing flashLoanLeverage with Morpho flash + Morpho lending...`);

  try {
    const result = await flashLoanLeverage({
      targetSlot: 'token0',
      tokenService: createTokenService(wallet, CONFIG),
      tokenService,
      lendingProviderManager,
      signingWallet: wallet,
      chain: CONFIG.chain,
      flashLoanExecutorAddress: CONFIG.executorAddress,
      signalPrice: null,
      slippageMethod: CONFIG.slippageMethod,
      meanPrice: calculateMeanPrice(CONFIG),
      executionBps: CONFIG.executionBps,
      signal: 'LONG_TOKEN0',
      forceFlashLoanProvider: 'morpho',
    });

    console.log(`  ✓ Tx confirmed: ${result.txHash}`);
    console.log('\n  ✅ PASSED');

    return { success: true, txHash: result.txHash, morphoMarket };
  } catch (error) {
    console.log(`\n  ❌ FAILED: ${error.message}`);
    return { success: false, error: error.message };
  }
}

/**
 * Test: Morpho Lending + Morpho Flash Loan (Deleverage)
 */
async function testMorphoMorphoDeleverage(wallet, morphoMarket) {
  console.log('\n' + '─'.repeat(60));
  console.log('  TEST: Morpho Lending + Morpho Flash (Deleverage)');
  console.log('─'.repeat(60));

  if (!morphoMarket) {
    console.log('\n  ⚠️ SKIPPED: No Morpho market specified');
    return { success: true, skipped: true };
  }

  const tokenService = createTokenService(wallet, CONFIG);
  const positionBefore = await getMorphoPosition(wallet.provider, wallet.address, morphoMarket.uniqueKey, CONFIG);

  if (positionBefore.debt === 0n) {
    console.log('\n  ⚠️ SKIPPED: No Morpho debt to deleverage');
    return { success: true, skipped: true };
  }

  console.log(`\n  Position: ${ethers.formatEther(positionBefore.collateral)} wstETH / ${ethers.formatEther(positionBefore.debt)} WETH debt`);
  console.log(`  Borrow shares: ${positionBefore.borrowShares.toString()}`);

  const lendingProviderManager = createMockLendingProviderManager({
    walletBalance: 0n,
    collateral: positionBefore.collateral,
    debt: positionBefore.debt,
    marketId: `morpho:${morphoMarket.uniqueKey}`,
    morphoMarketParams: morphoMarket.marketParams,
    borrowShares: positionBefore.borrowShares,
  }, CONFIG);

  console.log(`\n  Executing flashLoanDeleverage (Morpho lending + Morpho flash)...`);

  try {
    const result = await flashLoanDeleverage({
      collateralSlot: 'token0',
      tokenService: createTokenService(wallet, CONFIG),
      tokenService,
      lendingProviderManager,
      signingWallet: wallet,
      chain: CONFIG.chain,
      flashLoanExecutorAddress: CONFIG.executorAddress,
      signalPrice: null,
      slippageMethod: CONFIG.slippageMethod,
      meanPrice: calculateMeanPrice(CONFIG),
      executionBps: CONFIG.executionBps,
      signal: 'TOKEN0_MEAN_REVERT',
      forceFlashLoanProvider: 'morpho',
    });

    console.log(`  ✓ Tx confirmed: ${result.txHash}`);

    const positionAfter = await getMorphoPosition(wallet.provider, wallet.address, morphoMarket.uniqueKey, CONFIG);
    const collateralRemoved = positionBefore.collateral - positionAfter.collateral;
    const debtRepaid = positionBefore.debt - positionAfter.debt;

    console.log(`\n  Result: -${ethers.formatEther(collateralRemoved)} wstETH / -${ethers.formatEther(debtRepaid)} WETH debt`);
    console.log(`  Final:  ${ethers.formatEther(positionAfter.collateral)} wstETH / ${ethers.formatEther(positionAfter.debt)} WETH debt`);
    console.log('\n  ✅ PASSED');

    return { success: true, txHash: result.txHash, collateralRemoved, debtRepaid };
  } catch (error) {
    console.log(`\n  ❌ FAILED: ${error.message}`);
    return { success: false, error: error.message };
  }
}

// ============================================================
// MAIN
// ============================================================

async function main() {
  const command = process.argv[2] || 'all';

  console.log('\n' + '█'.repeat(60));
  console.log('  FLASH LOAN LIVE TEST');
  console.log('  (Using production wrappers with targetBps slippage)');
  console.log('█'.repeat(60));

  if (!CONFIG.executorAddress) {
    console.error('\n❌ FLASH_LOAN_EXECUTOR_ADDRESS not set in .env');
    console.error('   Deploy the contract first and set the address.\n');
    process.exit(1);
  }

  console.log(`\n  Chain: ${CONFIG.chain}`);
  console.log(`  Contract: ${CONFIG.executorAddress}`);
  console.log(`  Slippage Method: ${CONFIG.slippageMethod}`);
  console.log(`  Signal BPS: ${CONFIG.signalBps}`);
  console.log(`  Execution Floor BPS: ${CONFIG.executionBps}`);

  const wallet = buildSigningWallet(CONFIG.chain, CONFIG.walletIndex);
  console.log(`  Wallet: ${wallet.address}`);

  const results = [];

  try {
    switch (command) {
      case 'check':
        await checkStatus();
        break;

      case 'cleanup':
        await runCleanup(wallet);
        break;

      case 'aave': {
        console.log('\n  Running Aave lending tests (leverage + deleverage)...');
        console.log('\n  ⚠️ WARNING: This will execute REAL transactions on mainnet!');
        console.log('  Press Ctrl+C within 5 seconds to cancel...\n');
        await sleep(5000);

        // Test 1: Aave + Balancer (Leverage then Deleverage)
        await runCleanup(wallet);
        let testBalance = await initializeTestBalance(wallet, CONFIG.minWethForGas, CONFIG);
        results.push({ name: 'Aave+Balancer Leverage', ...await testAaveBalancerLeverage(wallet, testBalance) });
        results.push({ name: 'Aave+Balancer Deleverage', ...await testAaveBalancerDeleverage(wallet) });

        // Test 2: Aave + Morpho Flash (Leverage then Deleverage)
        await runCleanup(wallet);
        testBalance = await initializeTestBalance(wallet, CONFIG.minWethForGas, CONFIG);
        results.push({ name: 'Aave+MorphoFlash Leverage', ...await testAaveMorphoFlashLeverage(wallet, testBalance) });
        results.push({ name: 'Aave+MorphoFlash Deleverage', ...await testAaveMorphoFlashDeleverage(wallet) });

        // Final cleanup
        await runCleanup(wallet);
        break;
      }

      case 'morpho': {
        console.log('\n  Running Morpho lending tests (leverage + deleverage)...');
        console.log('\n  ⚠️ WARNING: This will execute REAL transactions on mainnet!');
        console.log('  Press Ctrl+C within 5 seconds to cancel...\n');
        await sleep(5000);

        // Test 1: Morpho + Balancer (Leverage then Deleverage)
        await runCleanup(wallet);
        let testBalance = await initializeTestBalance(wallet, CONFIG.minWethForGas, CONFIG);
        const morphoResult1 = await testMorphoBalancerLeverage(wallet, testBalance);
        results.push({ name: 'Morpho+Balancer Leverage', ...morphoResult1 });
        if (morphoResult1.success && morphoResult1.morphoMarket) {
          results.push({ name: 'Morpho+Balancer Deleverage', ...await testMorphoBalancerDeleverage(wallet, morphoResult1.morphoMarket) });
        }

        // Test 2: Morpho + Morpho Flash (Leverage then Deleverage)
        await runCleanup(wallet);
        testBalance = await initializeTestBalance(wallet, CONFIG.minWethForGas, CONFIG);
        const morphoResult2 = await testMorphoMorphoLeverage(wallet, testBalance);
        results.push({ name: 'Morpho+MorphoFlash Leverage', ...morphoResult2 });
        if (morphoResult2.success && morphoResult2.morphoMarket) {
          results.push({ name: 'Morpho+MorphoFlash Deleverage', ...await testMorphoMorphoDeleverage(wallet, morphoResult2.morphoMarket) });
        }

        // Final cleanup
        await runCleanup(wallet);
        break;
      }

      case 'leverage': {
        console.log('\n  Running leverage test (Aave + Balancer)...');
        console.log('\n  ⚠️ WARNING: This will execute REAL transactions on mainnet!');
        console.log('  Press Ctrl+C within 5 seconds to cancel...\n');
        await sleep(5000);

        await runCleanup(wallet);
        const testBalance = await initializeTestBalance(wallet, CONFIG.minWethForGas, CONFIG);
        results.push({ name: 'Aave+Balancer Leverage', ...await testAaveBalancerLeverage(wallet, testBalance) });
        break;
      }

      case 'deleverage':
        console.log('\n  Running deleverage test (closes existing Aave position)...');
        console.log('\n  ⚠️ WARNING: This will execute REAL transactions on mainnet!');
        console.log('  Press Ctrl+C within 5 seconds to cancel...\n');
        await sleep(5000);

        results.push({ name: 'Aave Deleverage', ...await testAaveBalancerDeleverage(wallet) });
        break;

      case 'all':
      default: {
        console.log('\n  Running FULL TEST MATRIX (all combinations)...');
        console.log('\n  Test Matrix:');
        console.log('    1. Aave + Balancer    (Leverage → Deleverage)');
        console.log('    2. Aave + Morpho Flash (Leverage → Deleverage)');
        console.log('    3. Morpho + Balancer   (Leverage → Deleverage)');
        console.log('    4. Morpho + Morpho Flash (Leverage → Deleverage)');
        console.log('\n  ⚠️ WARNING: This will execute REAL transactions on mainnet!');
        console.log('  Press Ctrl+C within 5 seconds to cancel...\n');
        await sleep(5000);

        // Test 1: Aave + Balancer (Leverage → Deleverage)
        console.log('\n  ══════════════════════════════════════════════════════════');
        console.log('  TEST SET 1/4: Aave + Balancer');
        console.log('  ══════════════════════════════════════════════════════════');
        await runCleanup(wallet);
        let testBalance = await initializeTestBalance(wallet, CONFIG.minWethForGas, CONFIG);
        results.push({ name: 'Aave+Balancer Leverage', ...await testAaveBalancerLeverage(wallet, testBalance) });
        results.push({ name: 'Aave+Balancer Deleverage', ...await testAaveBalancerDeleverage(wallet) });

        // Test 2: Aave + Morpho Flash (Leverage → Deleverage)
        console.log('\n  ══════════════════════════════════════════════════════════');
        console.log('  TEST SET 2/4: Aave + Morpho Flash');
        console.log('  ══════════════════════════════════════════════════════════');
        await runCleanup(wallet);
        testBalance = await initializeTestBalance(wallet, CONFIG.minWethForGas, CONFIG);
        results.push({ name: 'Aave+MorphoFlash Leverage', ...await testAaveMorphoFlashLeverage(wallet, testBalance) });
        results.push({ name: 'Aave+MorphoFlash Deleverage', ...await testAaveMorphoFlashDeleverage(wallet) });

        // Test 3: Morpho Lending + Balancer (Leverage → Deleverage)
        console.log('\n  ══════════════════════════════════════════════════════════');
        console.log('  TEST SET 3/4: Morpho Lending + Balancer');
        console.log('  ══════════════════════════════════════════════════════════');
        await runCleanup(wallet);
        testBalance = await initializeTestBalance(wallet, CONFIG.minWethForGas, CONFIG);
        const morphoResult1 = await testMorphoBalancerLeverage(wallet, testBalance);
        results.push({ name: 'Morpho+Balancer Leverage', ...morphoResult1 });
        if (morphoResult1.success && morphoResult1.morphoMarket) {
          results.push({ name: 'Morpho+Balancer Deleverage', ...await testMorphoBalancerDeleverage(wallet, morphoResult1.morphoMarket) });
        }

        // Test 4: Morpho Lending + Morpho Flash (Leverage → Deleverage)
        console.log('\n  ══════════════════════════════════════════════════════════');
        console.log('  TEST SET 4/4: Morpho Lending + Morpho Flash');
        console.log('  ══════════════════════════════════════════════════════════');
        await runCleanup(wallet);
        testBalance = await initializeTestBalance(wallet, CONFIG.minWethForGas, CONFIG);
        const morphoResult2 = await testMorphoMorphoLeverage(wallet, testBalance);
        results.push({ name: 'Morpho+MorphoFlash Leverage', ...morphoResult2 });
        if (morphoResult2.success && morphoResult2.morphoMarket) {
          results.push({ name: 'Morpho+MorphoFlash Deleverage', ...await testMorphoMorphoDeleverage(wallet, morphoResult2.morphoMarket) });
        }

        // Final cleanup
        await runCleanup(wallet);
        break;
      }
    }

    // Print summary
    if (results.length > 0) {
      console.log('\n' + '═'.repeat(60));
      console.log('  TEST SUMMARY');
      console.log('═'.repeat(60));

      const passed = results.filter(r => r.success && !r.skipped).length;
      const failed = results.filter(r => !r.success).length;
      const skipped = results.filter(r => r.skipped).length;

      for (const r of results) {
        const status = r.skipped ? '⚠️' : (r.success ? '✅' : '❌');
        const details = r.skipped ? 'SKIPPED' : (r.success ? `tx: ${r.txHash?.slice(0, 10)}...` : r.error);
        console.log(`  ${status} ${r.name}: ${details}`);
      }

      console.log(`\n  Total: ${passed} passed, ${failed} failed, ${skipped} skipped`);
      console.log('═'.repeat(60) + '\n');

      process.exit(failed > 0 ? 1 : 0);
    }
  } catch (error) {
    console.error('\n❌ Test failed with error:', error);
    process.exit(1);
  }
}

main();
