/**
 * Flash Loan Manual Test
 *
 * This test file allows you to:
 * 1. Test quote fetching and comparison (no contract needed)
 * 2. Simulate flash loan operations (no contract needed)
 * 3. Execute actual flash loan operations (requires deployed contract)
 *
 * Usage:
 *   node leverage/flashLoan/test/testFlashLoan.js [command]
 *
 * Commands:
 *   quote     - Test quote fetching only
 *   simulate  - Simulate leverage operation
 *   execute   - Execute actual flash loan (requires contract)
 */

import { createFixtureAddress } from '../../../test/fixtures/disposable.js';
import { ethers } from 'ethers';
import { getOptimizedQuote, getContractSwapParams, encodeMorphoMarketParams } from '../quoteHelper.js';
import { FlashLoanExecutor, FlashLoanProvider, LendingProtocol, ContributionScenario, simulateLeverage } from '../executor.js';
import { buildSigningWallet, buildProvider } from '../../../services/utils.js';
import { address } from '../../../config/addressConfig.js';

const quoteRecipient = createFixtureAddress();

// ABIs for credit delegation and Aave interactions
const AAVE_POOL_ABI = [
  'function getReserveData(address asset) view returns (tuple(uint256 configuration, uint128 liquidityIndex, uint128 currentLiquidityRate, uint128 variableBorrowIndex, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, uint16 id, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint128 accruedToTreasury, uint128 unbacked, uint128 isolationModeTotalDebt))',
  'function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)'
];

const VARIABLE_DEBT_TOKEN_ABI = [
  'function borrowAllowance(address fromUser, address toUser) view returns (uint256)',
  'function approveDelegation(address delegatee, uint256 amount)',
  'function balanceOf(address account) view returns (uint256)'
];

const ERC20_ABI = [
  'function balanceOf(address account) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)'
];

// ============================================================
// CONFIGURATION - Modify these for your test
// ============================================================

const CONFIG = {
  // Chain to test on
  chain: 'base',

  // Wallet index from .env
  walletIndex: 2,

  // Token addresses (Base mainnet)
  tokens: {
    WETH: '0x4200000000000000000000000000000000000006',
    wstETH: '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452',
    USDC: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
  },

  // Token metadata for USD calculations
  tokenMeta: {
    WETH: { decimals: 18, symbol: 'WETH', priceUsd: 3000 },
    wstETH: { decimals: 18, symbol: 'wstETH', priceUsd: 3600 },
    USDC: { decimals: 6, symbol: 'USDC', priceUsd: 1 }
  },

  // Flash loan executor contract address (set after deployment)
  executorAddress: process.env.FLASH_LOAN_EXECUTOR_ADDRESS_BASE,

  // Known addresses on Base
  balancerVault: '0xBA12222222228d8Ba445958a75a0704d566BF2C8',
  aavePool: address.base?.aave?.poolProxy || '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',

  // Minimum WETH to keep in wallet for gas
  minWethReserve: ethers.parseEther('0.0005'),

  // Target leverage ratio (e.g., 2.0 = 2x leverage)
  targetLeverage: 2.0,
};

// ============================================================
// HELPER FUNCTIONS
// ============================================================

/**
 * Get wallet balances and Aave position
 */
async function getWalletAndPosition(signingWallet) {
  const wethContract = new ethers.Contract(CONFIG.tokens.WETH, ERC20_ABI, signingWallet);
  const aavePool = new ethers.Contract(CONFIG.aavePool, AAVE_POOL_ABI, signingWallet);

  const [wethBalance, accountData, wstETHReserve, wethReserve] = await Promise.all([
    wethContract.balanceOf(signingWallet.address),
    aavePool.getUserAccountData(signingWallet.address),
    aavePool.getReserveData(CONFIG.tokens.wstETH),
    aavePool.getReserveData(CONFIG.tokens.WETH)
  ]);

  // Get aToken and debt token balances
  const aTokenContract = new ethers.Contract(wstETHReserve.aTokenAddress, ERC20_ABI, signingWallet);
  const debtTokenContract = new ethers.Contract(wethReserve.variableDebtTokenAddress, VARIABLE_DEBT_TOKEN_ABI, signingWallet);

  const [aTokenBalance, debtBalance] = await Promise.all([
    aTokenContract.balanceOf(signingWallet.address),
    debtTokenContract.balanceOf(signingWallet.address)
  ]);

  return {
    wethBalance,
    aTokenBalance,      // wstETH aToken (collateral)
    debtBalance,        // WETH variable debt
    totalCollateralBase: accountData.totalCollateralBase,
    totalDebtBase: accountData.totalDebtBase,
    healthFactor: accountData.healthFactor,
    aTokenAddress: wstETHReserve.aTokenAddress,
    variableDebtTokenAddress: wethReserve.variableDebtTokenAddress
  };
}

/**
 * Setup credit delegation for Aave
 */
async function setupCreditDelegation(signingWallet, debtToken, delegatee, amount) {
  console.log('\n--- Setting up Credit Delegation ---');

  const aavePool = new ethers.Contract(CONFIG.aavePool, AAVE_POOL_ABI, signingWallet);
  const reserveData = await aavePool.getReserveData(debtToken);
  const variableDebtTokenAddress = reserveData.variableDebtTokenAddress;
  console.log(`Variable Debt Token: ${variableDebtTokenAddress}`);

  const variableDebtToken = new ethers.Contract(
    variableDebtTokenAddress,
    VARIABLE_DEBT_TOKEN_ABI,
    signingWallet
  );

  const currentAllowance = await variableDebtToken.borrowAllowance(signingWallet.address, delegatee);
  console.log(`Current allowance: ${ethers.formatEther(currentAllowance)}`);

  // Add 10% buffer to amount
  const amountWithBuffer = BigInt(amount) * 110n / 100n;

  if (currentAllowance >= amountWithBuffer) {
    console.log('Sufficient credit delegation already exists');
    return true;
  }

  console.log(`Approving delegation of ${ethers.formatEther(amountWithBuffer)} to ${delegatee}...`);
  const tx = await variableDebtToken.approveDelegation(delegatee, amountWithBuffer);
  console.log(`Transaction: ${tx.hash}`);
  await tx.wait();
  console.log('Credit delegation approved');

  return true;
}

/**
 * Setup aToken approval for deleverage
 */
async function setupATokenApproval(signingWallet, aTokenAddress, delegatee, amount) {
  console.log('\n--- Setting up aToken Approval ---');

  const aToken = new ethers.Contract(aTokenAddress, ERC20_ABI, signingWallet);
  const currentAllowance = await aToken.allowance(signingWallet.address, delegatee);
  console.log(`Current aToken allowance: ${ethers.formatEther(currentAllowance)}`);

  // Add 10% buffer
  const amountWithBuffer = BigInt(amount) * 110n / 100n;

  if (currentAllowance >= amountWithBuffer) {
    console.log('Sufficient aToken approval already exists');
    return true;
  }

  console.log(`Approving ${ethers.formatEther(amountWithBuffer)} aToken to ${delegatee}...`);
  const tx = await aToken.approve(delegatee, amountWithBuffer);
  console.log(`Transaction: ${tx.hash}`);
  await tx.wait();
  console.log('aToken approval granted');

  return true;
}

/**
 * Calculate flash loan amount for target leverage
 *
 * For leverage with contribution:
 * - contribution = WETH in wallet
 * - flash loan amount = contribution * (targetLeverage - 1)
 * - Total position = contribution * targetLeverage
 */
function calculateFlashLoanAmount(contribution, targetLeverage) {
  // flashLoanAmount = contribution * (leverage - 1)
  const multiplier = targetLeverage - 1;
  return BigInt(Math.floor(Number(contribution) * multiplier));
}

// ============================================================
// TEST FUNCTIONS
// ============================================================

/**
 * Test 1: Quote Fetching
 */
async function testQuoteFetching() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST: Quote Fetching');
  console.log('='.repeat(60) + '\n');

  const provider = buildProvider(CONFIG.chain);
  const signingWallet = buildSigningWallet(CONFIG.chain, CONFIG.walletIndex);

  // Get actual WETH balance
  const wethContract = new ethers.Contract(CONFIG.tokens.WETH, ERC20_ABI, provider);
  const wethBalance = await wethContract.balanceOf(signingWallet.address);

  const availableWeth = wethBalance > CONFIG.minWethReserve
    ? wethBalance - CONFIG.minWethReserve
    : 0n;

  if (availableWeth <= 0n) {
    console.log('No WETH available for testing (after reserving for gas)');
    return;
  }

  console.log(`Wallet WETH balance: ${ethers.formatEther(wethBalance)}`);
  console.log(`Available for test: ${ethers.formatEther(availableWeth)}`);
  console.log(`Testing quote for ${ethers.formatEther(availableWeth)} WETH -> wstETH on ${CONFIG.chain}\n`);

  try {
    const quoteResult = await getOptimizedQuote({
      chain: CONFIG.chain,
      fromToken: CONFIG.tokens.WETH,
      toToken: CONFIG.tokens.wstETH,
      amount: availableWeth.toString(),
      recipient: CONFIG.executorAddress || quoteRecipient,
      protocols: null,
      slippage: 0.5,
      provider: provider,
      meta: {
        fromDecimals: CONFIG.tokenMeta.WETH.decimals,
        fromSymbol: CONFIG.tokenMeta.WETH.symbol,
        fromPriceUsd: CONFIG.tokenMeta.WETH.priceUsd,
        toDecimals: CONFIG.tokenMeta.wstETH.decimals,
        toSymbol: CONFIG.tokenMeta.wstETH.symbol,
        toPriceUsd: CONFIG.tokenMeta.wstETH.priceUsd
      }
    });

    console.log('\n--- Best Quote ---');
    console.log(`Protocol: ${quoteResult.best.protocol}`);
    console.log(`Expected Output: ${ethers.formatEther(quoteResult.best.amountReturned)} wstETH`);
    console.log(`Min Output: ${ethers.formatEther(quoteResult.best.minOutputAmount)} wstETH`);
    console.log(`Router: ${quoteResult.best.routerAddress}`);
    console.log(`Estimated Gas: ${quoteResult.best.estimatedGas}`);
    console.log(`Slippage: ${quoteResult.best.slippage}%`);

    console.log('\n--- Contract-Ready Params ---');
    const contractParams = getContractSwapParams(quoteResult.best);
    console.log(JSON.stringify(contractParams, null, 2));

    console.log('\nQuote fetching test passed!');
    return quoteResult;

  } catch (error) {
    console.error('\nQuote fetching failed:', error.message);
    throw error;
  }
}

/**
 * Test 2: Simulate Leverage
 */
async function testSimulateLeverage() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST: Simulate Leverage');
  console.log('='.repeat(60) + '\n');

  const provider = buildProvider(CONFIG.chain);
  const signingWallet = buildSigningWallet(CONFIG.chain, CONFIG.walletIndex);

  // Get actual WETH balance
  const wethContract = new ethers.Contract(CONFIG.tokens.WETH, ERC20_ABI, provider);
  const wethBalance = await wethContract.balanceOf(signingWallet.address);

  const contribution = wethBalance > CONFIG.minWethReserve
    ? wethBalance - CONFIG.minWethReserve
    : 0n;

  if (contribution <= 0n) {
    console.log('No WETH available for simulation');
    return;
  }

  const flashLoanAmount = calculateFlashLoanAmount(contribution, CONFIG.targetLeverage);
  const totalSwapAmount = contribution + flashLoanAmount;

  console.log(`Wallet WETH: ${ethers.formatEther(wethBalance)}`);
  console.log(`Contribution: ${ethers.formatEther(contribution)} WETH`);
  console.log(`Flash Loan: ${ethers.formatEther(flashLoanAmount)} WETH`);
  console.log(`Total to swap: ${ethers.formatEther(totalSwapAmount)} WETH`);
  console.log(`Target Leverage: ${CONFIG.targetLeverage}x\n`);

  try {
    const simulation = await simulateLeverage({
      chain: CONFIG.chain,
      flashLoanProvider: FlashLoanProvider.BALANCER,
      lendingProtocol: LendingProtocol.AAVE,
      debtToken: CONFIG.tokens.WETH,
      collateralToken: CONFIG.tokens.wstETH,
      flashLoanAmount: flashLoanAmount.toString(),
      contribution: {
        token: CONFIG.tokens.WETH,
        amount: contribution.toString(),
        scenario: ContributionScenario.DEBT_TOKEN
      },
      contractAddress: CONFIG.executorAddress || quoteRecipient,
      provider: provider,
      swapMeta: {
        fromDecimals: CONFIG.tokenMeta.WETH.decimals,
        fromSymbol: CONFIG.tokenMeta.WETH.symbol,
        fromPriceUsd: CONFIG.tokenMeta.WETH.priceUsd,
        toDecimals: CONFIG.tokenMeta.wstETH.decimals,
        toSymbol: CONFIG.tokenMeta.wstETH.symbol,
        toPriceUsd: CONFIG.tokenMeta.wstETH.priceUsd
      }
    });

    console.log('\n--- Simulation Result ---');
    console.log(`Operation: ${simulation.operation}`);
    console.log(`Flash Loan Provider: ${simulation.flashLoanProvider}`);
    console.log(`Lending Protocol: ${simulation.lendingProtocol}`);
    console.log(`Flash Loan Amount: ${ethers.formatEther(simulation.flashLoanAmount)} WETH`);
    console.log(`Contribution: ${ethers.formatEther(simulation.contribution.amount)} WETH`);

    console.log('\n--- Best Swap Quote ---');
    console.log(`Protocol: ${simulation.swap.protocol}`);
    console.log(`Expected Collateral: ${ethers.formatEther(simulation.swap.expectedOutput)} wstETH`);
    console.log(`Min Collateral: ${ethers.formatEther(simulation.swap.minOutput)} wstETH`);
    console.log(`Slippage: ${simulation.swap.slippage}%`);

    console.log('\nSimulation test passed!');
    return simulation;

  } catch (error) {
    console.error('\nSimulation failed:', error.message);
    throw error;
  }
}

/**
 * Test 3: Execute Flash Loan Leverage + Deleverage
 *
 * Uses wallet WETH as contribution, leverages up, then deleverages back.
 */
async function testExecuteLeverage() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST: Execute Flash Loan Leverage + Deleverage');
  console.log('='.repeat(60) + '\n');

  if (!CONFIG.executorAddress) {
    console.log('No executor contract address configured!');
    console.log('Set CONFIG.executorAddress after deploying the contract.');
    return;
  }

  const signingWallet = buildSigningWallet(CONFIG.chain, CONFIG.walletIndex);
  const executor = new FlashLoanExecutor(CONFIG.executorAddress, signingWallet);

  // Get initial state
  console.log('--- Initial State ---');
  const initialState = await getWalletAndPosition(signingWallet);
  console.log(`Wallet: ${signingWallet.address}`);
  console.log(`WETH Balance: ${ethers.formatEther(initialState.wethBalance)}`);
  console.log(`wstETH Collateral (aToken): ${ethers.formatEther(initialState.aTokenBalance)}`);
  console.log(`WETH Debt: ${ethers.formatEther(initialState.debtBalance)}`);
  console.log(`Health Factor: ${initialState.healthFactor > 0n ? ethers.formatEther(initialState.healthFactor) : 'N/A'}`);

  // Calculate contribution (WETH available minus reserve)
  const contribution = initialState.wethBalance > CONFIG.minWethReserve
    ? initialState.wethBalance - CONFIG.minWethReserve
    : 0n;

  if (contribution <= 0n) {
    console.log('\nNo WETH available for leverage (need more than gas reserve)');
    return;
  }

  // Calculate flash loan for target leverage
  const flashLoanAmount = calculateFlashLoanAmount(contribution, CONFIG.targetLeverage);
  const totalSwapAmount = contribution + flashLoanAmount;

  console.log('\n--- Leverage Plan ---');
  console.log(`Contribution: ${ethers.formatEther(contribution)} WETH`);
  console.log(`Flash Loan: ${ethers.formatEther(flashLoanAmount)} WETH`);
  console.log(`Total to swap: ${ethers.formatEther(totalSwapAmount)} WETH`);
  console.log(`Target Leverage: ${CONFIG.targetLeverage}x`);

  // Verify contract ownership
  const info = await executor.getInfo();
  if (info.owner.toLowerCase() !== signingWallet.address.toLowerCase()) {
    throw new Error(`Wallet ${signingWallet.address} is not contract owner ${info.owner}`);
  }

  // Setup approvals
  await setupCreditDelegation(
    signingWallet,
    CONFIG.tokens.WETH,
    CONFIG.executorAddress,
    flashLoanAmount.toString()
  );

  console.log('\nAbout to execute LEVERAGE transaction!');
  console.log('Press Ctrl+C within 5 seconds to cancel...\n');
  await new Promise(resolve => setTimeout(resolve, 5000));

  // ============================================================
  // STEP 1: LEVERAGE
  // ============================================================
  console.log('\n' + '-'.repeat(40));
  console.log('STEP 1: Executing Leverage...');
  console.log('-'.repeat(40));

  const leverageResult = await executor.leverage({
    chain: CONFIG.chain,
    flashLoanProvider: FlashLoanProvider.BALANCER,
    lendingProtocol: LendingProtocol.AAVE,
    debtToken: CONFIG.tokens.WETH,
    collateralToken: CONFIG.tokens.wstETH,
    flashLoanAmount: flashLoanAmount.toString(),
    contribution: {
      token: CONFIG.tokens.WETH,
      amount: contribution.toString(),
      scenario: ContributionScenario.DEBT_TOKEN
    },
    swapMeta: {
      fromDecimals: CONFIG.tokenMeta.WETH.decimals,
      fromSymbol: CONFIG.tokenMeta.WETH.symbol,
      fromPriceUsd: CONFIG.tokenMeta.WETH.priceUsd,
      toDecimals: CONFIG.tokenMeta.wstETH.decimals,
      toSymbol: CONFIG.tokenMeta.wstETH.symbol,
      toPriceUsd: CONFIG.tokenMeta.wstETH.priceUsd
    }
  });

  console.log('\nLeverage executed!');
  console.log(`Transaction: ${leverageResult.txHash}`);
  console.log(`Gas Used: ${leverageResult.receipt.gasUsed.toString()}`);

  // Check position after leverage
  console.log('\n--- Position After Leverage ---');
  const afterLeverage = await getWalletAndPosition(signingWallet);
  console.log(`WETH Balance: ${ethers.formatEther(afterLeverage.wethBalance)}`);
  console.log(`wstETH Collateral: ${ethers.formatEther(afterLeverage.aTokenBalance)}`);
  console.log(`WETH Debt: ${ethers.formatEther(afterLeverage.debtBalance)}`);
  console.log(`Health Factor: ${afterLeverage.healthFactor > 0n ? ethers.formatEther(afterLeverage.healthFactor) : 'N/A'}`);

  // Wait a moment before deleveraging
  console.log('\nWaiting 3 seconds before deleveraging...');
  await new Promise(resolve => setTimeout(resolve, 3000));

  // ============================================================
  // STEP 2: DELEVERAGE
  // ============================================================
  console.log('\n' + '-'.repeat(40));
  console.log('STEP 2: Executing Deleverage...');
  console.log('-'.repeat(40));

  // Setup aToken approval for deleverage (contract needs to pull aTokens)
  await setupATokenApproval(
    signingWallet,
    afterLeverage.aTokenAddress,
    CONFIG.executorAddress,
    afterLeverage.aTokenBalance.toString()
  );

  // For deleverage, flash loan the debt amount to repay
  // Add small buffer for interest accrued
  const debtToRepay = afterLeverage.debtBalance * 101n / 100n; // 1% buffer

  const deleverageResult = await executor.deleverage({
    chain: CONFIG.chain,
    flashLoanProvider: FlashLoanProvider.BALANCER,
    lendingProtocol: LendingProtocol.AAVE,
    debtToken: CONFIG.tokens.WETH,
    collateralToken: CONFIG.tokens.wstETH,
    flashLoanAmount: debtToRepay.toString(),
    collateralAmount: afterLeverage.aTokenBalance.toString(),
    repayMaxDebt: true,
    swapMeta: {
      fromDecimals: CONFIG.tokenMeta.wstETH.decimals,
      fromSymbol: CONFIG.tokenMeta.wstETH.symbol,
      fromPriceUsd: CONFIG.tokenMeta.wstETH.priceUsd,
      toDecimals: CONFIG.tokenMeta.WETH.decimals,
      toSymbol: CONFIG.tokenMeta.WETH.symbol,
      toPriceUsd: CONFIG.tokenMeta.WETH.priceUsd
    }
  });

  console.log('\nDeleverage executed!');
  console.log(`Transaction: ${deleverageResult.txHash}`);
  console.log(`Gas Used: ${deleverageResult.receipt.gasUsed.toString()}`);

  // ============================================================
  // FINAL STATE
  // ============================================================
  console.log('\n--- Final State ---');
  const finalState = await getWalletAndPosition(signingWallet);
  console.log(`WETH Balance: ${ethers.formatEther(finalState.wethBalance)}`);
  console.log(`wstETH Collateral: ${ethers.formatEther(finalState.aTokenBalance)}`);
  console.log(`WETH Debt: ${ethers.formatEther(finalState.debtBalance)}`);
  console.log(`Health Factor: ${finalState.healthFactor > 0n ? ethers.formatEther(finalState.healthFactor) : 'N/A'}`);

  // Compare initial vs final
  const wethDiff = finalState.wethBalance - initialState.wethBalance;
  console.log('\n--- Summary ---');
  console.log(`Initial WETH: ${ethers.formatEther(initialState.wethBalance)}`);
  console.log(`Final WETH: ${ethers.formatEther(finalState.wethBalance)}`);
  console.log(`Difference: ${ethers.formatEther(wethDiff)} WETH (${wethDiff >= 0n ? 'profit' : 'loss from fees/slippage'})`);

  console.log('\nFlash loan leverage + deleverage test completed!');

  return { leverageResult, deleverageResult, initialState, finalState };
}

/**
 * Test 4: Quote Multiple Pairs
 */
async function testMultiplePairs() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST: Multiple Token Pairs');
  console.log('='.repeat(60) + '\n');

  const provider = buildProvider(CONFIG.chain);
  const amount = ethers.parseEther('0.01');

  const pairs = [
    { from: 'WETH', to: 'wstETH' },
    { from: 'wstETH', to: 'WETH' },
    { from: 'WETH', to: 'USDC' },
    { from: 'USDC', to: 'WETH' }
  ];

  for (const pair of pairs) {
    console.log(`\nTesting ${pair.from} -> ${pair.to}...`);

    const fromToken = CONFIG.tokens[pair.from];
    const toToken = CONFIG.tokens[pair.to];
    const fromMeta = CONFIG.tokenMeta[pair.from];
    const toMeta = CONFIG.tokenMeta[pair.to];

    const testAmount = pair.from === 'USDC'
      ? ethers.parseUnits('10', 6).toString()
      : amount.toString();

    try {
      const result = await getOptimizedQuote({
        chain: CONFIG.chain,
        fromToken,
        toToken,
        amount: testAmount,
        recipient: quoteRecipient,
        slippage: 0.5,
        provider,
        meta: {
          fromDecimals: fromMeta.decimals,
          fromSymbol: fromMeta.symbol,
          fromPriceUsd: fromMeta.priceUsd,
          toDecimals: toMeta.decimals,
          toSymbol: toMeta.symbol,
          toPriceUsd: toMeta.priceUsd
        }
      });

      const inputFormatted = pair.from === 'USDC'
        ? ethers.formatUnits(testAmount, 6)
        : ethers.formatEther(testAmount);
      const outputFormatted = ethers.formatUnits(result.best.amountReturned, toMeta.decimals);

      console.log(`  ${inputFormatted} ${pair.from} -> ${outputFormatted} ${pair.to} via ${result.best.protocol}`);

    } catch (error) {
      console.log(`  Failed: ${error.message}`);
    }
  }

  console.log('\nMultiple pairs test completed!');
}

// ============================================================
// MAIN
// ============================================================

async function main() {
  const command = process.argv[2] || 'quote';

  console.log('\n' + '='.repeat(60));
  console.log('  FLASH LOAN TEST SUITE');
  console.log('='.repeat(60));
  console.log(`\nChain: ${CONFIG.chain}`);
  console.log(`Command: ${command}`);
  console.log(`Target Leverage: ${CONFIG.targetLeverage}x`);

  try {
    switch (command) {
      case 'quote':
        await testQuoteFetching();
        break;

      case 'simulate':
        await testSimulateLeverage();
        break;

      case 'execute':
        await testExecuteLeverage();
        break;

      case 'pairs':
        await testMultiplePairs();
        break;

      case 'all':
        await testQuoteFetching();
        await testSimulateLeverage();
        await testMultiplePairs();
        break;

      default:
        console.log(`\nUnknown command: ${command}`);
        console.log('\nAvailable commands:');
        console.log('  quote     - Test quote fetching (uses wallet WETH balance)');
        console.log('  simulate  - Simulate leverage operation');
        console.log('  execute   - Execute leverage + deleverage round-trip');
        console.log('  pairs     - Test multiple token pairs');
        console.log('  all       - Run all tests (except execute)');
    }

    console.log('\n' + '='.repeat(60));
    console.log('TEST COMPLETE');
    console.log('='.repeat(60) + '\n');

  } catch (error) {
    console.error('\n' + '='.repeat(60));
    console.error('TEST FAILED');
    console.error('='.repeat(60));
    console.error(error);
    process.exit(1);
  }
}

main();
