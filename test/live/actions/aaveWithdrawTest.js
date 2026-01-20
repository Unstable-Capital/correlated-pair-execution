/**
 * Live Aave Withdraw Test
 *
 * Withdraws collateral from Aave.
 * Can withdraw a percentage or full amount (if no debt).
 */

import { ethers } from 'ethers';
import { aaveWithdraw } from '../../../leverage/aave.js';
import {
  getAavePool,
  printProtocolPosition,
} from './common.js';

/**
 * Run Aave withdraw test
 *
 * @param {Object} context - Test context from common.js
 * @param {Object} config - Test configuration
 * @returns {Promise<Object>} Test result
 */
export async function runWithdrawTest(context, config) {
  const { tokenService, signer, percentage, token0Symbol, token1Symbol } = context;

  console.log('\n[Withdraw] Checking current collateral position...');

  // Refresh position to get current collateral
  await context.lendingProviderManager.checkProtocolPositionOnchain(signer.address);
  const position = context.lendingProviderManager.totalPosition;
  const token0 = position?.token0;
  const token1 = position?.token1;

  const t0Collateral = token0?.collateral || 0;
  const t1Collateral = token1?.collateral || 0;
  const t0Debt = token0?.debt || 0;
  const t1Debt = token1?.debt || 0;

  console.log(`  ${token0Symbol} collateral: ${t0Collateral.toFixed(8)}`);
  console.log(`  ${token1Symbol} collateral: ${t1Collateral.toFixed(8)}`);
  console.log(`  ${token0Symbol} debt: ${t0Debt.toFixed(8)}`);
  console.log(`  ${token1Symbol} debt: ${t1Debt.toFixed(8)}`);

  // Determine which token has collateral
  let withdrawTokenSlot, withdrawDecimals, withdrawSymbol, collateralAmount;

  if (t0Collateral > 0) {
    withdrawTokenSlot = 'token0';
    withdrawDecimals = context.token0Decimals;
    withdrawSymbol = token0Symbol;
    collateralAmount = t0Collateral;
    console.log(`  Will withdraw: ${token0Symbol}`);
  } else if (t1Collateral > 0) {
    withdrawTokenSlot = 'token1';
    withdrawDecimals = context.token1Decimals;
    withdrawSymbol = token1Symbol;
    collateralAmount = t1Collateral;
    console.log(`  Will withdraw: ${token1Symbol}`);
  } else {
    throw new Error('No collateral to withdraw');
  }

  // Check if we have debt - if so, we can't withdraw everything
  const hasDebt = t0Debt > 0 || t1Debt > 0;

  // Get Aave pool to check health factor
  const signingAavePool = getAavePool(context);
  const accountData = await signingAavePool.getUserAccountData(signer.address);
  const healthFactor = Number(ethers.formatUnits(accountData[5], 18));

  console.log(`\n[Withdraw] Health factor: ${healthFactor.toFixed(4)}`);

  // Calculate withdraw amount
  let withdrawAmount;
  let isMaxWithdraw = false;

  if (!hasDebt && percentage >= 100) {
    // No debt - can withdraw everything
    withdrawAmount = 'max';
    isMaxWithdraw = true;
    console.log(`  Withdrawing: MAX (full collateral of ${collateralAmount.toFixed(8)})`);
  } else if (hasDebt) {
    // Has debt - need to be careful about health factor
    // Only withdraw a percentage to maintain health factor
    withdrawAmount = collateralAmount * (percentage / 100);

    // Safety check - don't withdraw if health factor is low
    if (healthFactor < 1.5) {
      console.log(`  WARNING: Health factor ${healthFactor.toFixed(4)} is low`);
      console.log(`  Limiting withdrawal to maintain safety`);
      withdrawAmount = collateralAmount * 0.05; // Max 5% when HF is low
    }

    console.log(`  Using ${percentage}% of collateral`);
    console.log(`  Withdraw amount: ${withdrawAmount.toFixed(8)} ${withdrawSymbol}`);
  } else {
    // No debt, partial withdrawal requested
    withdrawAmount = collateralAmount * (percentage / 100);
    console.log(`  Using ${percentage}% of collateral`);
    console.log(`  Withdraw amount: ${withdrawAmount.toFixed(8)} ${withdrawSymbol}`);
  }

  if (withdrawAmount !== 'max' && withdrawAmount < 0.00001) {
    throw new Error(`Calculated withdraw amount too small: ${withdrawAmount}`);
  }

  // Get withdraw token contract
  const withdrawTokenContract = tokenService.getContract(withdrawTokenSlot);

  console.log('\n[Withdraw] Executing withdraw...');
  console.log(`  Token: ${withdrawSymbol}`);
  console.log(`  Amount: ${isMaxWithdraw ? 'MAX' : withdrawAmount.toFixed(8)}`);
  console.log(`  Aave Pool: ${signingAavePool.target}`);

  // Execute withdraw
  const txHash = await aaveWithdraw({
    withdrawTokenContract,
    signingAavePool,
    amount: withdrawAmount === 'max' ? 'max' : withdrawAmount.toString(),
    assetDecimals: withdrawDecimals,
    priceUsd: 0,
    tokenSymbol: withdrawSymbol,
  });

  console.log(`\n[Withdraw] Transaction completed: ${txHash}`);

  // Show updated position
  console.log('\n[Withdraw] Updated position:');
  await printProtocolPosition(context);

  return {
    action: 'withdraw',
    token: withdrawSymbol,
    amount: isMaxWithdraw ? collateralAmount : withdrawAmount,
    isMaxWithdraw,
    txHash,
  };
}

// Allow running standalone
if (import.meta.url === `file://${process.argv[1]}`) {
  import('./common.js').then(async ({ setupTestContext }) => {
    const config = {
      chain: process.env.CHAIN || 'base',
      walletIndex: parseInt(process.env.WALLET_INDEX || '2', 10),
      percentage: parseFloat(process.env.PERCENTAGE || '100'), // Default to full withdraw
      maxUsd: parseFloat(process.env.MAX_USD || '10'),
    };

    console.log('Running standalone Aave Withdraw Test');
    console.log('Config:', config);

    const context = await setupTestContext(config);
    await runWithdrawTest(context, config);
  }).catch(console.error);
}
