/**
 * Live Aave Repay Test
 *
 * Repays outstanding debt to Aave.
 * Can repay a percentage or full amount.
 */

import { ethers } from 'ethers';
import { aaveRepay } from '../../../leverage/aave.js';
import {
  getAavePool,
  printProtocolPosition,
} from './common.js';

/**
 * Run Aave repay test
 *
 * @param {Object} context - Test context from common.js
 * @param {Object} config - Test configuration
 * @returns {Promise<Object>} Test result
 */
export async function runRepayTest(context, config) {
  const { tokenService, signer, percentage, token0Symbol, token1Symbol } = context;

  console.log('\n[Repay] Checking current debt position...');

  // Refresh position to get current debt
  await context.lendingProviderManager.checkProtocolPositionOnchain(signer.address);
  const position = context.lendingProviderManager.totalPosition;
  const token0 = position?.token0;
  const token1 = position?.token1;

  const t0Debt = token0?.debt || 0;
  const t1Debt = token1?.debt || 0;

  console.log(`  ${token0Symbol} debt: ${t0Debt.toFixed(8)}`);
  console.log(`  ${token1Symbol} debt: ${t1Debt.toFixed(8)}`);

  // Determine which token has debt
  let repayTokenSlot, repayTokenAddress, repayDecimals, repaySymbol, debtAmount;

  if (t0Debt > 0) {
    repayTokenSlot = 'token0';
    repayTokenAddress = context.token0Address;
    repayDecimals = context.token0Decimals;
    repaySymbol = token0Symbol;
    debtAmount = t0Debt;
    console.log(`  Will repay: ${token0Symbol}`);
  } else if (t1Debt > 0) {
    repayTokenSlot = 'token1';
    repayTokenAddress = context.token1Address;
    repayDecimals = context.token1Decimals;
    repaySymbol = token1Symbol;
    debtAmount = t1Debt;
    console.log(`  Will repay: ${token1Symbol}`);
  } else {
    throw new Error('No debt to repay');
  }

  // Check wallet balance of repay token
  const repayTokenContract = tokenService.getContract(repayTokenSlot);
  const walletBalanceRaw = await repayTokenContract.balanceOf(signer.address);
  const walletBalance = Number(ethers.formatUnits(walletBalanceRaw, repayDecimals));

  console.log(`\n[Repay] Wallet ${repaySymbol} balance: ${walletBalance.toFixed(8)}`);

  // Calculate repay amount
  let repayAmount;
  let isMaxRepay = false;

  if (percentage >= 100 || walletBalance >= debtAmount) {
    // Full repay
    repayAmount = 'max';
    isMaxRepay = true;
    console.log(`  Repaying: MAX (full debt of ${debtAmount.toFixed(8)})`);
  } else {
    // Partial repay - use percentage of debt
    repayAmount = debtAmount * (percentage / 100);

    // Cap at wallet balance
    if (repayAmount > walletBalance) {
      repayAmount = walletBalance;
      console.log(`  Limited by wallet balance`);
    }

    console.log(`  Using ${percentage}% of debt`);
    console.log(`  Repay amount: ${repayAmount.toFixed(8)} ${repaySymbol}`);
  }

  if (repayAmount !== 'max' && repayAmount < 0.00001) {
    throw new Error(`Calculated repay amount too small: ${repayAmount}`);
  }

  // Get Aave pool
  const signingAavePool = getAavePool(context);

  console.log('\n[Repay] Executing repay...');
  console.log(`  Token: ${repaySymbol}`);
  console.log(`  Amount: ${isMaxRepay ? 'MAX' : repayAmount.toFixed(8)}`);
  console.log(`  Aave Pool: ${signingAavePool.target}`);

  // Execute repay
  const txHash = await aaveRepay({
    signingRepayTokenContract: repayTokenContract,
    signingAavePool,
    amount: repayAmount === 'max' ? 'max' : repayAmount.toString(),
    assetDecimals: repayDecimals,
    priceUsd: 0,
    tokenSymbol: repaySymbol,
    interestRateMode: 2, // Variable rate
    approve: true,
  });

  console.log(`\n[Repay] Transaction completed: ${txHash}`);

  // Show updated position
  console.log('\n[Repay] Updated position:');
  await printProtocolPosition(context);

  return {
    action: 'repay',
    token: repaySymbol,
    amount: isMaxRepay ? debtAmount : repayAmount,
    isMaxRepay,
    txHash,
  };
}

// Allow running standalone
if (import.meta.url === `file://${process.argv[1]}`) {
  import('./common.js').then(async ({ setupTestContext }) => {
    const config = {
      chain: process.env.CHAIN || 'base',
      walletIndex: parseInt(process.env.WALLET_INDEX || '2', 10),
      percentage: parseFloat(process.env.PERCENTAGE || '100'), // Default to full repay
      maxUsd: parseFloat(process.env.MAX_USD || '10'),
    };

    console.log('Running standalone Aave Repay Test');
    console.log('Config:', config);

    const context = await setupTestContext(config);
    await runRepayTest(context, config);
  }).catch(console.error);
}
