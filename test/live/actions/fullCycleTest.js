/**
 * Full Cycle Test with State Restoration
 *
 * Runs a complete supply -> borrow -> repay -> withdraw cycle and
 * restores the wallet to its original state.
 *
 * Key features:
 * 1. Saves initial wallet state
 * 2. Swaps to get buffer token for debt repayment
 * 3. Executes full lending cycle
 * 4. Uses repay MAX and withdraw MAX
 * 5. Swaps remaining buffer back to restore state
 */

import { ethers } from 'ethers';
import { executeSwap } from '../../../aggregator/swapUtils.js';
import { aaveSupply, aaveBorrow, aaveRepay, aaveWithdraw } from '../../../leverage/aave.js';
import { getAavePool, getWalletBalances } from './common.js';

/**
 * Run full cycle test with state restoration
 *
 * @param {Object} context - Test context from common.js
 * @param {Object} config - Test configuration
 * @returns {Promise<Object>} Test result
 */
export async function runFullCycleTest(context, config) {
  const {
    signer,
    chain,
    tokenService,
    token0Address,
    token1Address,
    token0Symbol,
    token1Symbol,
    token0Decimals,
    token1Decimals,
    percentage,
  } = context;

  const results = [];

  // Step 0: Save initial state
  console.log('\n[FullCycle] Step 0: Saving initial state...');
  const initialBalances = await getWalletBalances(context);
  console.log(`  Initial ${token0Symbol}: ${initialBalances.token0.toFixed(8)}`);
  console.log(`  Initial ${token1Symbol}: ${initialBalances.token1.toFixed(8)}`);

  // Get Aave pool
  const signingAavePool = getAavePool(context);

  // Check initial position
  const initialAccountData = await signingAavePool.getUserAccountData(signer.address);
  const initialCollateralUsd = Number(ethers.formatUnits(initialAccountData[0], 8));
  const initialDebtUsd = Number(ethers.formatUnits(initialAccountData[1], 8));

  console.log(`  Initial Collateral USD: $${initialCollateralUsd.toFixed(4)}`);
  console.log(`  Initial Debt USD: $${initialDebtUsd.toFixed(4)}`);

  if (initialCollateralUsd > 0 || initialDebtUsd > 0) {
    console.log('  WARNING: Existing position detected. Test may not restore perfectly.');
  }

  // Determine which token to use as collateral (the one with balance)
  let collateralSlot, collateralAddress, collateralDecimals, collateralSymbol;
  let borrowSlot, borrowAddress, borrowDecimals, borrowSymbol;

  if (initialBalances.token0 > initialBalances.token1) {
    collateralSlot = 'token0';
    collateralAddress = token0Address;
    collateralDecimals = token0Decimals;
    collateralSymbol = token0Symbol;
    borrowSlot = 'token1';
    borrowAddress = token1Address;
    borrowDecimals = token1Decimals;
    borrowSymbol = token1Symbol;
  } else {
    collateralSlot = 'token1';
    collateralAddress = token1Address;
    collateralDecimals = token1Decimals;
    collateralSymbol = token1Symbol;
    borrowSlot = 'token0';
    borrowAddress = token0Address;
    borrowDecimals = token0Decimals;
    borrowSymbol = token0Symbol;
  }

  console.log(`  Collateral token: ${collateralSymbol}`);
  console.log(`  Borrow token: ${borrowSymbol}`);

  // Step 1: Swap some collateral token to borrow token (creates buffer for repayment)
  console.log('\n[FullCycle] Step 1: Creating repayment buffer...');
  const bufferPercentage = Math.min(percentage, 20); // Use up to 20% for buffer
  const collateralContract = tokenService.getContract(collateralSlot);
  const collateralBalanceRaw = await collateralContract.balanceOf(signer.address);
  const bufferAmountRaw = (collateralBalanceRaw * BigInt(bufferPercentage * 100)) / 10000n;

  console.log(`  Swapping ${bufferPercentage}% of ${collateralSymbol} to ${borrowSymbol}...`);
  const swapResult = await executeSwap(
    chain,
    collateralAddress,
    borrowAddress,
    bufferAmountRaw.toString(),
    signer,
    null, null, false, true, {}
  );
  console.log(`  Swap tx: ${swapResult.txHash}`);
  results.push({ action: 'swap_buffer', success: true, txHash: swapResult.txHash });

  // Step 2: Supply collateral to Aave
  console.log('\n[FullCycle] Step 2: Supplying collateral...');
  const newCollateralBalance = await collateralContract.balanceOf(signer.address);
  const supplyAmountRaw = (newCollateralBalance * BigInt(percentage * 100)) / 10000n;
  const supplyAmount = Number(ethers.formatUnits(supplyAmountRaw, collateralDecimals));

  console.log(`  Supplying ${supplyAmount.toFixed(8)} ${collateralSymbol}...`);
  const supplyTxHash = await aaveSupply({
    signingSupplyTokenContract: collateralContract,
    signingAavePool,
    amount: supplyAmount.toString(),
    assetDecimals: collateralDecimals,
    priceUsd: 0,
    tokenSymbol: collateralSymbol,
    approve: true,
    referralCode: 0,
  });
  console.log(`  Supply tx: ${supplyTxHash}`);
  results.push({ action: 'supply', success: true, txHash: supplyTxHash });

  // Step 3: Borrow against collateral
  console.log('\n[FullCycle] Step 3: Borrowing...');
  const accountDataAfterSupply = await signingAavePool.getUserAccountData(signer.address);
  const availableBorrowUsd = Number(ethers.formatUnits(accountDataAfterSupply[2], 8));
  const collateralUsd = Number(ethers.formatUnits(accountDataAfterSupply[0], 8));

  // Borrow 30% of available capacity (conservative)
  const borrowUsd = availableBorrowUsd * 0.3;
  const estimatedPrice = collateralUsd / supplyAmount; // Rough price estimate
  const borrowAmount = borrowUsd / estimatedPrice;

  // Round to safe decimal places
  const borrowAmountRounded = Number(borrowAmount.toFixed(Math.min(6, borrowDecimals)));

  console.log(`  Available borrow: $${availableBorrowUsd.toFixed(4)}`);
  console.log(`  Borrowing ${borrowAmountRounded.toFixed(8)} ${borrowSymbol}...`);

  const borrowTokenContract = tokenService.getContract(borrowSlot);
  const borrowTxHash = await aaveBorrow({
    borrowTokenContract,
    signingAavePool,
    amount: borrowAmountRounded.toString(),
    assetDecimals: borrowDecimals,
    priceUsd: estimatedPrice,
    tokenSymbol: borrowSymbol,
    interestRateMode: 2,
    referralCode: 0,
  });
  console.log(`  Borrow tx: ${borrowTxHash}`);
  results.push({ action: 'borrow', success: true, txHash: borrowTxHash });

  // Small delay to let interest accrue (for test completeness)
  console.log('\n[FullCycle] Waiting 3 seconds for interest to accrue...');
  await new Promise(r => setTimeout(r, 3000));

  // Step 4: Repay debt (MAX)
  console.log('\n[FullCycle] Step 4: Repaying debt (MAX)...');
  const repayTxHash = await aaveRepay({
    signingRepayTokenContract: borrowTokenContract,
    signingAavePool,
    amount: 'max',
    assetDecimals: borrowDecimals,
    priceUsd: estimatedPrice,
    tokenSymbol: borrowSymbol,
    interestRateMode: 2,
    approve: true,
  });
  console.log(`  Repay tx: ${repayTxHash}`);
  results.push({ action: 'repay', success: true, txHash: repayTxHash });

  // Step 5: Withdraw collateral (MAX)
  console.log('\n[FullCycle] Step 5: Withdrawing collateral (MAX)...');
  const withdrawTxHash = await aaveWithdraw({
    withdrawTokenContract: collateralContract,
    signingAavePool,
    amount: 'max',
    assetDecimals: collateralDecimals,
    priceUsd: 0,
    tokenSymbol: collateralSymbol,
  });
  console.log(`  Withdraw tx: ${withdrawTxHash}`);
  results.push({ action: 'withdraw', success: true, txHash: withdrawTxHash });

  // Step 6: Swap remaining borrow token back to collateral token
  console.log('\n[FullCycle] Step 6: Restoring original state...');
  const remainingBorrowToken = await borrowTokenContract.balanceOf(signer.address);

  if (remainingBorrowToken > 0n) {
    console.log(`  Swapping ${ethers.formatUnits(remainingBorrowToken, borrowDecimals)} ${borrowSymbol} back to ${collateralSymbol}...`);
    const swapBackResult = await executeSwap(
      chain,
      borrowAddress,
      collateralAddress,
      remainingBorrowToken.toString(),
      signer,
      null, null, false, true, {}
    );
    console.log(`  Swap back tx: ${swapBackResult.txHash}`);
    results.push({ action: 'swap_restore', success: true, txHash: swapBackResult.txHash });
  }

  // Final state check
  console.log('\n[FullCycle] Final state:');
  const finalBalances = await getWalletBalances(context);
  console.log(`  Final ${token0Symbol}: ${finalBalances.token0.toFixed(8)}`);
  console.log(`  Final ${token1Symbol}: ${finalBalances.token1.toFixed(8)}`);

  const finalAccountData = await signingAavePool.getUserAccountData(signer.address);
  const finalCollateralUsd = Number(ethers.formatUnits(finalAccountData[0], 8));
  const finalDebtUsd = Number(ethers.formatUnits(finalAccountData[1], 8));
  console.log(`  Final Collateral USD: $${finalCollateralUsd.toFixed(4)}`);
  console.log(`  Final Debt USD: $${finalDebtUsd.toFixed(4)}`);

  // Compare with initial
  const token0Diff = finalBalances.token0 - initialBalances.token0;
  const token1Diff = finalBalances.token1 - initialBalances.token1;
  console.log(`\n[FullCycle] State change:`);
  console.log(`  ${token0Symbol} change: ${token0Diff >= 0 ? '+' : ''}${token0Diff.toFixed(8)}`);
  console.log(`  ${token1Symbol} change: ${token1Diff >= 0 ? '+' : ''}${token1Diff.toFixed(8)}`);

  return {
    action: 'full_cycle',
    results,
    initialState: { token0: initialBalances.token0, token1: initialBalances.token1 },
    finalState: { token0: finalBalances.token0, token1: finalBalances.token1 },
    success: finalDebtUsd === 0 && finalCollateralUsd === 0,
  };
}

// Allow running standalone
if (import.meta.url === `file://${process.argv[1]}`) {
  import('./common.js').then(async ({ setupTestContext }) => {
    const config = {
      chain: process.env.CHAIN || 'base',
      walletIndex: parseInt(process.env.WALLET_INDEX || '2', 10),
      percentage: parseFloat(process.env.PERCENTAGE || '10'),
      maxUsd: parseFloat(process.env.MAX_USD || '10'),
    };

    console.log('Running Full Cycle Test with State Restoration');
    console.log('Config:', config);

    const context = await setupTestContext(config);
    const result = await runFullCycleTest(context, config);

    console.log('\n' + '='.repeat(70));
    console.log('Full Cycle Test Complete');
    console.log('='.repeat(70));
    console.log(`Position restored: ${result.success ? 'YES' : 'NO'}`);
  }).catch(console.error);
}
