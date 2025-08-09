import { getQuote, swap } from './aggregatorFunctions.js';

/**
 * Wrapper function to execute swaps using the aggregator API
 * @param {string} chain - The blockchain network
 * @param {string} fromToken - Source token address
 * @param {string} toToken - Destination token address
 * @param {string} amount - Amount to swap in wei
 * @param {string} userAddress - User's wallet address
 * @param {string} protocol - Aggregator protocol to use (default: 'kyberswap')
 * @param {string} slippage - Slippage tolerance in percent (default: '0.3')
 * @param {boolean} removeApproval - Whether to remove existing token approval (default: false)
 * @param {boolean} approveToken - Whether to approve token before swap (default: false)
 * @returns {Promise<Object>} - Swap transaction data
 */
export async function executeSwap(chain, fromToken, toToken, amount, userAddress, protocol = 'kyberswap', slippage = '0.3', removeApproval = false, approveToken = false) {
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
        userAddress: userAddress,
        slippage: slippage
      }
    });
    
    console.log(`[Swap] Quote received: ${quote.toTokenAmount} ${quote.toTokenSymbol} for ${quote.fromTokenAmount} ${quote.fromTokenSymbol}`);
    
    // Prepare EIP-5792 data for approvals if needed
    const eip5792 = {};
    if (removeApproval || approveToken) {
      eip5792.shouldRemoveApproval = removeApproval;
      eip5792.isTokenApproved = !approveToken; // If we need to approve, then it's not currently approved
    }
    
    // Execute swap
    const swapTx = await swap({
      protocol: protocol,
      chain: chain,
      from: fromToken,
      to: toToken,
      amount: amount,
      rawQuote: quote.rawQuote || quote,
      extra: {
        userAddress: userAddress,
        slippage: slippage,
        eip5792: Object.keys(eip5792).length > 0 ? eip5792 : undefined
      }
    });
    
    console.log(`[Swap] Swap transaction prepared:`, swapTx);
    return swapTx;
    
  } catch (error) {
    console.error('[Swap] Error executing swap:', error);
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
    
    console.log(`[Quote] Quote received: ${quote.toTokenAmount} ${quote.toTokenSymbol} for ${quote.fromTokenAmount} ${quote.fromTokenSymbol}`);
    return quote;
    
  } catch (error) {
    console.error('[Quote] Error getting quote:', error);
    throw error;
  }
} 