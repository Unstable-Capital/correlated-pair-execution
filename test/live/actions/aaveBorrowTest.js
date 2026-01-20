/**
 * Live Aave Borrow Test
 *
 * Borrows a percentage of available borrow capacity from Aave.
 * Requires existing collateral position.
 */

import { ethers } from 'ethers';
import { aaveBorrow } from '../../../leverage/aave.js';
import {
  getAavePool,
  printProtocolPosition,
} from './common.js';

/**
 * Run Aave borrow test
 *
 * @param {Object} context - Test context from common.js
 * @param {Object} config - Test configuration
 * @returns {Promise<Object>} Test result
 */
export async function runBorrowTest(context, config) {
  const { tokenService, signer, percentage, token0Symbol, token1Symbol } = context;

  console.log('\n[Borrow] Checking available borrow capacity...');

  // Get Aave pool and check account data
  const signingAavePool = getAavePool(context);

  const accountData = await signingAavePool.getUserAccountData(signer.address);
  const totalCollateralBase = accountData[0];
  const totalDebtBase = accountData[1];
  const availableBorrowsBase = accountData[2];
  const healthFactor = accountData[5];

  // Aave uses 8 decimals for USD values
  const collateralUsd = Number(ethers.formatUnits(totalCollateralBase, 8));
  const debtUsd = Number(ethers.formatUnits(totalDebtBase, 8));
  const availableBorrowUsd = Number(ethers.formatUnits(availableBorrowsBase, 8));
  const hf = Number(ethers.formatUnits(healthFactor, 18));

  console.log(`  Total collateral: $${collateralUsd.toFixed(2)}`);
  console.log(`  Total debt: $${debtUsd.toFixed(2)}`);
  console.log(`  Available to borrow: $${availableBorrowUsd.toFixed(2)}`);
  console.log(`  Health factor: ${hf.toFixed(4)}`);

  if (availableBorrowUsd < 0.01) {
    throw new Error('No borrow capacity available (need collateral first)');
  }

  // Determine which token to borrow (opposite of collateral)
  // If we have wstETH collateral, borrow WETH
  // Check current position to see which token has collateral
  const position = context.lendingProviderManager.totalPosition;
  const token0 = position?.token0;
  const token1 = position?.token1;
  const t0Collateral = token0?.collateral || 0;
  const t1Collateral = token1?.collateral || 0;

  let borrowTokenSlot, borrowTokenAddress, borrowDecimals, borrowSymbol;

  if (t0Collateral > t1Collateral) {
    // Collateral is token0, borrow token1
    borrowTokenSlot = 'token1';
    borrowTokenAddress = context.token1Address;
    borrowDecimals = context.token1Decimals;
    borrowSymbol = token1Symbol;
    console.log(`  Collateral: ${token0Symbol}, will borrow: ${token1Symbol}`);
  } else if (t1Collateral > t0Collateral) {
    // Collateral is token1, borrow token0
    borrowTokenSlot = 'token0';
    borrowTokenAddress = context.token0Address;
    borrowDecimals = context.token0Decimals;
    borrowSymbol = token0Symbol;
    console.log(`  Collateral: ${token1Symbol}, will borrow: ${token0Symbol}`);
  } else {
    throw new Error('No clear collateral position - cannot determine what to borrow');
  }

  // Calculate borrow amount as percentage of available capacity
  // Use a conservative percentage of available capacity
  const borrowUsd = availableBorrowUsd * (percentage / 100);

  // Get approximate price to convert USD to token amount
  // For wstETH/WETH pair, prices are ~1:1 with ETH (~$3000-4000)
  // Use collateral value to estimate price
  const collateralAmount = t0Collateral > 0 ? t0Collateral : t1Collateral;
  const tokenPriceUsd = collateralUsd / collateralAmount;

  const borrowAmountFloat = borrowUsd / tokenPriceUsd;

  // Convert to wei to avoid floating point precision issues
  // Round down to avoid borrowing more than available
  const borrowAmountRaw = ethers.parseUnits(
    borrowAmountFloat.toFixed(Math.min(8, borrowDecimals)),
    borrowDecimals
  );
  const borrowAmount = Number(ethers.formatUnits(borrowAmountRaw, borrowDecimals));

  console.log(`\n[Borrow] Calculating amount...`);
  console.log(`  Using ${percentage}% of available borrow capacity`);
  console.log(`  Borrow value: $${borrowUsd.toFixed(2)}`);
  console.log(`  Estimated token price: $${tokenPriceUsd.toFixed(2)}`);
  console.log(`  Borrow amount: ${borrowAmount.toFixed(8)} ${borrowSymbol}`);

  if (borrowAmountRaw === 0n) {
    throw new Error(`Calculated borrow amount too small: ${borrowAmountFloat}`);
  }

  // Get borrow token contract
  const borrowTokenContract = tokenService.getContract(borrowTokenSlot);

  console.log('\n[Borrow] Executing borrow...');
  console.log(`  Token: ${borrowSymbol}`);
  console.log(`  Amount: ${borrowAmount.toFixed(8)}`);
  console.log(`  Aave Pool: ${signingAavePool.target}`);

  // Execute borrow
  const txHash = await aaveBorrow({
    borrowTokenContract,
    signingAavePool,
    amount: borrowAmount.toString(),
    assetDecimals: borrowDecimals,
    priceUsd: tokenPriceUsd,
    tokenSymbol: borrowSymbol,
    interestRateMode: 2, // Variable rate
    referralCode: 0,
  });

  console.log(`\n[Borrow] Transaction completed: ${txHash}`);

  // Show updated position
  console.log('\n[Borrow] Updated position:');
  await printProtocolPosition(context);

  return {
    action: 'borrow',
    token: borrowSymbol,
    amount: borrowAmount,
    txHash,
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

    console.log('Running standalone Aave Borrow Test');
    console.log('Config:', config);

    const context = await setupTestContext(config);
    await runBorrowTest(context, config);
  }).catch(console.error);
}
