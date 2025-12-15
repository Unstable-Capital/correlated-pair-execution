import { getQuote, swap } from './aggregatorFunctions.js';
import { ethers } from 'ethers';
import { logTrade } from '../services/logger.js';
import { erc20Abi } from '../config/rpcConfig.js';

/**
 * Execute a swap through the selected adapter.
 * @param {string} chain - Network key (e.g. `base`).
 * @param {string} fromToken - Input token address.
 * @param {string} toToken - Output token address.
 * @param {string} amount - Input amount (wei string).
 * @param {import('ethers').Wallet} signingWallet - Wallet that signs and provides the user address.
 * @param {string} [protocol='kyberswap'] - Aggregator adapter to use.
 * @param {string} [slippage='0.3'] - Percent string (0.3 === 0.3%).
 * @param {boolean} [removeApproval=false] - Flag to revoke existing approvals before swapping.
 * @param {boolean} [approveToken=false] - Flag to approve the token in-line before swapping.
 * @param {Object} [meta={}] - Optional metadata for logging (symbols, decimals, USD prices, etc.).
 * @returns {Promise<{txHash: string, settledAmount: string}>} - Executed tx hash + output amount.
 */
export async function executeSwap(chain, fromToken, toToken, amount, signingWallet, protocol = 'kyberswap', slippage = '0.3', removeApproval = false, approveToken = false, meta = {}) {
  try {
    console.log(`[Swap] Executing swap: ${amount} wei from ${fromToken} to ${toToken} on ${chain} via ${protocol}`);
    if (removeApproval) console.log(`[Swap] Will remove existing token approval`);
    if (approveToken) console.log(`[Swap] Will approve token before swap`);
    
    // Get quote first
    const quote = await getQuote({
      protocol: protocol,
      chain: chain,
      from: fromToken,
      to: toToken,
      amount: amount,
      extra: {
        userAddress: signingWallet.address,
        slippage: slippage
      }
    });
    
    console.log(`[Swap] Quote received: ${quote.amountReturned || 'unknown'} output tokens for ${amount} input tokens`);

    // Check current allowance to avoid unnecessary approval transactions
    let isTokenApproved = false;
    if (approveToken) {
      // Get the router address for this protocol
      const tokenApprovalAddress = quote.tokenApprovalAddress;

      if (tokenApprovalAddress) {
        // Check current allowance on-chain
        const tokenContract = new ethers.Contract(fromToken, erc20Abi, signingWallet);
        const currentAllowance = await tokenContract.allowance(signingWallet.address, tokenApprovalAddress);

        // If current allowance >= swap amount, we don't need to approve again
        isTokenApproved = currentAllowance >= BigInt(amount);

        if (isTokenApproved) {
          console.log(`[Swap] Token already approved (current allowance: ${currentAllowance.toString()})`);
        } else {
          console.log(`[Swap] Current allowance insufficient (${currentAllowance.toString()} < ${amount}), will approve`);
        }
      }
    } else {
      // approveToken is false, assume it's already approved (user's responsibility)
      isTokenApproved = true;
    }

    // Prepare EIP-5792 data for approvals if needed
    const eip5792 = {};
    if (removeApproval || !isTokenApproved) {
      eip5792.shouldRemoveApproval = removeApproval;
      eip5792.isTokenApproved = isTokenApproved;
    }
    
    // Execute swap
    const { txHash, settledAmount } = await swap({
      protocol: protocol,
      chain: chain,
      signingWallet: signingWallet,
      from: fromToken,
      to: toToken,
      amount: amount,
      rawQuote: quote.rawQuote || quote,
      extra: {
        slippage: slippage,
        eip5792: Object.keys(eip5792).length > 0 ? eip5792 : undefined
      }
    });

    // Pretty swap log with symbols and USD values if metadata provided
    if (meta && Object.keys(meta).length > 0) {
      const { signalPrice, swapDirection, fromSymbol, toSymbol, fromDecimals, toDecimals, fromPriceUsd, toPriceUsd } = meta;
      const fromAmount = ethers.formatUnits(amount, Number(fromDecimals));
      const toAmount = ethers.formatUnits(settledAmount, Number(toDecimals));
      const quoteAmount = ethers.formatUnits(quote.amountReturned, Number(toDecimals));
      const fromUsd = (Number(fromAmount) * Number(fromPriceUsd)).toFixed(2);
      const toUsd = (Number(toAmount) * Number(toPriceUsd)).toFixed(2);
      const quoteUsd = (Number(quoteAmount) * Number(toPriceUsd)).toFixed(2);
      const comparisonText = buildSignalComparison(signalPrice, swapDirection, Number(fromAmount), Number(toAmount));
      const msg = `[Swap] ${fromAmount} ${fromSymbol} ($${fromUsd}) swapped to ${toAmount} ${toSymbol} ($${toUsd}) ${comparisonText} from quote of ${quoteAmount} ${toSymbol} ($${quoteUsd})`;
      console.log(msg);
      logTrade(msg);
    } else {
      console.log(`[Swap] ${amount} ${fromToken} swapped to ${settledAmount} ${toToken} from quote of ${quote.amountReturned}`)
    }
    return { txHash, settledAmount };
  } catch (error) {
    console.error('[Swap] Error executing swap');
    throw error;
  }
}

/**
 * Get a quote for a swap without executing it
 * @param {string} chain - The blockchain network
 * @param {string} fromToken - Source token address
 * @param {string} toToken - Destination token address
 * @param {string} amount - Amount to swap in wei
 * @param {string} userAddress - User's wallet address
 * @param {string} protocol - Aggregator protocol to use (default: 'kyberswap')
 * @param {string} slippage - Slippage tolerance in percent (default: '0.3')
 * @returns {Promise<Object>} - Quote data
 */
export async function getSwapQuote(chain, fromToken, toToken, amount, userAddress, protocol = 'kyberswap', slippage = '0.3') {
  try {
    console.log(`[Quote] Getting quote: ${amount} wei from ${fromToken} to ${toToken} on ${chain} via ${protocol}`);
    
    const quote = await getQuote({
      protocol: protocol,
      chain: chain,
      from: fromToken,
      to: toToken,
      amount: amount,
      extra: {
        userAddress: userAddress,
        slippage: slippage
      }
    });
    
    console.log(`[Quote] Quote received: ${quote.amountReturned || 'unknown'} output tokens for ${amount} input tokens`);
    return quote;
    
  } catch (error) {
    console.error('[Quote] Error getting quote');
    throw error;
  }
} 

export const TradeDirection = {
  TOKEN0_TO_TOKEN1: 'TOKEN0_TO_TOKEN1',
  TOKEN1_TO_TOKEN0: 'TOKEN1_TO_TOKEN0'
};

// `signalPrice` is always token1 / token0
function buildSignalComparison(signalPrice, swapDirection, fromAmount, toAmount) {
  if (!signalPrice || !swapDirection || !fromAmount || !toAmount 
    || !Number.isFinite(signalPrice) || signalPrice <= 0
    || !Number.isFinite(fromAmount) || fromAmount <= 0
    || !Number.isFinite(toAmount) || toAmount <= 0) return '';

  const settledPrice = swapDirection === TradeDirection.TOKEN0_TO_TOKEN1 ? toAmount / fromAmount : fromAmount / toAmount;
  if (!settledPrice || !Number.isFinite(settledPrice) || settledPrice <= 0) return '';

  const pctDiff = ((settledPrice - signalPrice) / signalPrice) * 100;
  if (!Number.isFinite(pctDiff)) return '';

  const better = swapDirection === TradeDirection.TOKEN0_TO_TOKEN1 ? pctDiff >= 0 : pctDiff <= 0;
  const label = better ? 'better than signal' : 'worse than signal';

  return ` (${Math.abs(pctDiff).toFixed(2)}% ${label})`;
}
