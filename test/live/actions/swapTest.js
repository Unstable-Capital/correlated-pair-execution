/**
 * Live Swap Test
 *
 * Swaps a percentage of wallet balance between token0 and token1.
 * Uses the aggregator to find the best quote.
 */

import { ethers } from 'ethers';
import { executeSwap } from '../../../aggregator/swapUtils.js';
import {
  calculateAmount,
  getWalletBalances,
  printWalletBalances,
} from './common.js';

/**
 * Run swap test
 *
 * @param {Object} context - Test context from common.js
 * @param {Object} config - Test configuration
 * @returns {Promise<Object>} Test result
 */
export async function runSwapTest(context, config) {
  const { signer, chain, token0Address, token1Address, token0Symbol, token1Symbol } = context;

  console.log('\n[Swap] Checking wallet balances...');

  // Get current balances
  const balances = await getWalletBalances(context);

  console.log(`  ${token0Symbol}: ${balances.token0.toFixed(8)}`);
  console.log(`  ${token1Symbol}: ${balances.token1.toFixed(8)}`);

  // Determine direction - swap from token with balance
  let fromTokenSlot, fromToken, toToken, fromSymbol, toSymbol;

  if (balances.token1 > balances.token0) {
    // Swap token1 (WETH) to token0 (wstETH)
    fromTokenSlot = 'token1';
    fromToken = token1Address;
    toToken = token0Address;
    fromSymbol = token1Symbol;
    toSymbol = token0Symbol;
    console.log(`  Direction: ${token1Symbol} -> ${token0Symbol}`);
  } else if (balances.token0 > 0) {
    // Swap token0 (wstETH) to token1 (WETH)
    fromTokenSlot = 'token0';
    fromToken = token0Address;
    toToken = token1Address;
    fromSymbol = token0Symbol;
    toSymbol = token1Symbol;
    console.log(`  Direction: ${token0Symbol} -> ${token1Symbol}`);
  } else {
    throw new Error('No token balance available for swap');
  }

  // Calculate amount based on percentage
  console.log('\n[Swap] Calculating amount...');
  const { amount, amountRaw } = await calculateAmount(context, fromTokenSlot);

  console.log('\n[Swap] Fetching quotes and executing swap...');
  console.log(`  From: ${amount.toFixed(8)} ${fromSymbol}`);
  console.log(`  To: ${toSymbol}`);
  console.log(`  Chain: ${chain}`);

  // Execute swap using aggregator
  const result = await executeSwap(
    chain,
    fromToken,
    toToken,
    amountRaw.toString(),
    signer,
    null, // protocols - use all
    null, // slippage - use adaptive
    false, // removeApproval
    true, // approveToken
    { slippageMethod: 'adaptive' }
  );

  if (!result || !result.txHash) {
    throw new Error('Swap failed - no transaction hash returned');
  }

  console.log(`\n[Swap] Transaction completed: ${result.txHash}`);
  console.log(`  Adapter: ${result.adapter}`);
  console.log(`  Gas used: ${result.gasUsed || 'N/A'}`);

  // Show updated balances
  console.log('\n[Swap] Updated wallet balances:');
  await printWalletBalances(context);

  return {
    action: 'swap',
    fromToken: fromSymbol,
    toToken: toSymbol,
    amount,
    txHash: result.txHash,
    adapter: result.adapter,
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

    console.log('Running standalone Swap Test');
    console.log('Config:', config);

    const context = await setupTestContext(config);
    await runSwapTest(context, config);
  }).catch(console.error);
}
