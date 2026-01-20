/**
 * Live Aave Supply Test
 *
 * Supplies a percentage of wallet balance to Aave as collateral.
 * Uses the token with balance (wstETH or WETH).
 */

import { ethers } from 'ethers';
import { aaveSupply } from '../../../leverage/aave.js';
import { address } from '../../../config/addresses.js';
import {
  calculateAmount,
  getAavePool,
  printProtocolPosition,
} from './common.js';

/**
 * Run Aave supply test
 *
 * @param {Object} context - Test context from common.js
 * @param {Object} config - Test configuration
 * @returns {Promise<Object>} Test result
 */
export async function runSupplyTest(context, config) {
  const { tokenService, signer, chain, token0Symbol, token1Symbol } = context;

  console.log('\n[Supply] Determining which token to supply...');

  // Get balances to decide which token to supply
  const token0Contract = tokenService.getContract('token0');
  const token1Contract = tokenService.getContract('token1');

  const [bal0Raw, bal1Raw] = await Promise.all([
    token0Contract.balanceOf(signer.address),
    token1Contract.balanceOf(signer.address),
  ]);

  const bal0 = Number(ethers.formatUnits(bal0Raw, context.token0Decimals));
  const bal1 = Number(ethers.formatUnits(bal1Raw, context.token1Decimals));

  console.log(`  ${token0Symbol}: ${bal0.toFixed(8)}`);
  console.log(`  ${token1Symbol}: ${bal1.toFixed(8)}`);

  // Prefer token0 (wstETH) as collateral, fall back to token1 (WETH)
  let tokenSlot, tokenAddress, tokenDecimals, tokenSymbol, signingTokenContract;

  if (bal0 > 0) {
    tokenSlot = 'token0';
    tokenAddress = context.token0Address;
    tokenDecimals = context.token0Decimals;
    tokenSymbol = token0Symbol;
    signingTokenContract = token0Contract;
    console.log(`  Selected: ${token0Symbol} (has balance)`);
  } else if (bal1 > 0) {
    tokenSlot = 'token1';
    tokenAddress = context.token1Address;
    tokenDecimals = context.token1Decimals;
    tokenSymbol = token1Symbol;
    signingTokenContract = token1Contract;
    console.log(`  Selected: ${token1Symbol} (has balance)`);
  } else {
    throw new Error('No token balance available for supply');
  }

  // Calculate amount based on percentage
  console.log('\n[Supply] Calculating amount...');
  const { amount, amountRaw } = await calculateAmount(context, tokenSlot);

  // Get Aave pool
  const signingAavePool = getAavePool(context);

  console.log('\n[Supply] Executing supply...');
  console.log(`  Token: ${tokenSymbol}`);
  console.log(`  Amount: ${amount.toFixed(8)}`);
  console.log(`  Aave Pool: ${signingAavePool.target}`);

  // Execute supply using existing aaveSupply function
  const txHash = await aaveSupply({
    signingSupplyTokenContract: signingTokenContract,
    signingAavePool,
    amount: amount.toString(),
    assetDecimals: tokenDecimals,
    priceUsd: 0, // Not used for logging in this context
    tokenSymbol,
    approve: true,
    referralCode: 0,
  });

  console.log(`\n[Supply] Transaction completed: ${txHash}`);

  // Show updated position
  console.log('\n[Supply] Updated position:');
  await printProtocolPosition(context);

  return {
    action: 'supply',
    token: tokenSymbol,
    amount,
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

    console.log('Running standalone Aave Supply Test');
    console.log('Config:', config);

    const context = await setupTestContext(config);
    await runSupplyTest(context, config);
  }).catch(console.error);
}
