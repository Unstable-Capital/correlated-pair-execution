/**
 * Flash Loan Quote Helper
 *
 * Provides optimized swap quotes for flash loan execution.
 * Integrates with existing aggregator infrastructure to compare quotes
 * across multiple DEX aggregators and returns contract-consumable data.
 */

import { ethers } from 'ethers';
import { getComparedQuotes } from '../../aggregator/swapUtils.js';

/**
 * @typedef {Object} SwapQuote
 * @property {string} protocol - Aggregator protocol name
 * @property {string} amountReturned - Expected output amount (wei string)
 * @property {string} minOutputAmount - Minimum output with slippage (wei string)
 * @property {string} routerAddress - DEX aggregator router address
 * @property {string} calldata - Encoded swap calldata for contract
 * @property {number} estimatedGas - Estimated gas for swap
 * @property {number} slippage - Slippage used for this quote
 * @property {Object} rawQuote - Raw quote data from aggregator
 */

/**
 * @typedef {Object} OptimizedQuoteResult
 * @property {SwapQuote} best - Best quote by net value
 * @property {SwapQuote[]} all - All valid quotes sorted by net value
 * @property {Object} meta - Quote metadata
 */

/**
 * Get optimized swap quote for flash loan execution
 *
 * Compares quotes across multiple aggregators and returns the best one
 * with contract-consumable calldata.
 *
 * @param {Object} params
 * @param {string} params.chain - Chain name (e.g., 'base', 'arbitrum')
 * @param {string} params.fromToken - Input token address
 * @param {string} params.toToken - Output token address
 * @param {string} params.amount - Input amount in wei
 * @param {string} params.recipient - Address that will receive swap output (flash loan contract)
 * @param {string[]} [params.protocols=null] - Specific protocols to use, or null for all
 * @param {number} [params.slippage=null] - Override slippage (percent), or null for adaptive
 * @param {import('ethers').Provider} [params.provider=null] - Provider for gas price lookup
 * @param {Object} [params.meta={}] - Token metadata for USD calculations
 * @param {string} [params.slippageMethod='adaptive'] - Slippage method: 'adaptive' or 'targetBps'
 * @param {number} [params.meanPrice=null] - Mean price for targetBps mode
 * @param {number} [params.executionSignalBpsDiff=null] - BPS adjustment from signal (positive=stricter, negative=looser)
 * @param {string} [params.thresholdMethod='bps'] - Signal threshold method: 'bps' or 'percentile'
 * @param {number} [params.signalBps=0] - Signal BPS for BPS threshold mode
 * @param {number} [params.signalThresholdPrice=null] - Signal threshold price for percentile mode
 * @param {string} [params.signal=null] - Signal type (TOKEN0_BUY, TOKEN1_MEAN_REVERT, etc.) for slippage calculation
 * @param {string} [params.action=null] - Trading action for directional target (LONG_TOKEN0, LONG_TOKEN1, CLOSE_LONG_TOKEN0, CLOSE_LONG_TOKEN1)
 * @param {number|null} [params.pairIndex=null] - Pair index for IP pool binding
 * @returns {Promise<OptimizedQuoteResult>}
 */
export async function getOptimizedQuote({
  chain,
  fromToken,
  toToken,
  amount,
  recipient,
  protocols = null,
  slippage = null,
  provider = null,
  meta = {},
  slippageMethod = 'adaptive',
  meanPrice = null,
  executionSignalBpsDiff = null,
  thresholdMethod = 'bps',
  signalBps = 0,
  signalThresholdPrice = null,
  signal = null,
  action = null,
  pairIndex = null,
}) {
  console.log(`[FlashLoan Quote] Getting optimized quote for ${amount} wei ${fromToken} → ${toToken} on ${chain}${slippageMethod === 'targetBps' ? ` (targetBps mode)` : ''}`);

  // Use shared quote comparison logic
  const { quotes, gasPrice, nativeTokenPriceUsd, pendingCount } = await getComparedQuotes({
    chain,
    fromToken,
    toToken,
    amount,
    userAddress: recipient,
    provider,
    protocols,
    slippage,
    meta,
    logComparison: false, // We'll log our own format
    slippageMethod,
    meanPrice,
    executionSignalBpsDiff,
    thresholdMethod,
    signalBps,
    signalThresholdPrice,
    signal,
    action,
    pairIndex,
  });

  // Transform quotes to flash-loan-specific format with calldata
  const flashLoanQuotes = quotes
    .filter(q => q.quote?.rawQuote?.data || q.quote?.rawQuote?.transaction?.data) // Must have calldata
    .map(q => {
      const slippageBps = Math.max(1, Math.floor(q.quotedSlippage * 100)); // Floor of 1 BPS to avoid exact-match reverts
      const minOutputAmount = q.amountReturned * BigInt(10000 - slippageBps) / BigInt(10000);

      // For swap target (the contract to call), use routerAddress:
      // - Odos: rawQuote.transaction.to
      // - Paraswap: rawQuote.to (Augustus)
      // - Kyberswap: rawQuote.routerAddress
      const swapTarget = q.quote.routerAddress
        || q.quote.rawQuote.to
        || q.quote.rawQuote.transaction?.to
        || q.quote.rawQuote.routerAddress;

      // For approval target (where to approve tokens), use tokenApprovalAddress if available:
      // - ParaSwap: tokenTransferProxy (separate from Augustus!)
      // - KyberSwap: same as router
      // - Odos: same as router
      const approvalTarget = q.quote.tokenApprovalAddress
        || q.quote.rawQuote.tokenApprovalAddress
        || swapTarget;

      // Debug log for approval/swap targets
      if (approvalTarget !== swapTarget) {
        console.log(`[FlashLoan Quote] ${q.protocol}: separate targets - approval=${approvalTarget}, swap=${swapTarget}`);
      }

      return {
        protocol: q.protocol,
        amountReturned: q.amountReturned.toString(),
        minOutputAmount: minOutputAmount.toString(),
        routerAddress: swapTarget,
        approvalTarget: approvalTarget,
        calldata: q.quote.rawQuote.data || q.quote.rawQuote.transaction?.data,
        estimatedGas: Number(q.estimatedGas),
        gasCostWei: q.gasCostWei,
        slippage: q.quotedSlippage,
        outputValueUsd: q.outputValueUsd,
        gasCostUsd: q.gasCostUsd,
        netValueUsd: q.netValueUsd,
        rawQuote: q.quote.rawQuote
      };
    });

  if (flashLoanQuotes.length === 0) {
    throw new Error('No valid quotes with calldata received from any adapter');
  }

  // Log comparison
  _logQuoteComparison(flashLoanQuotes, meta);

  return {
    best: flashLoanQuotes[0],
    all: flashLoanQuotes,
    pendingCount: pendingCount ?? 0,
    meta: {
      chain,
      fromToken,
      toToken,
      amount,
      recipient,
      gasPrice: gasPrice.toString(),
      nativeTokenPriceUsd,
      timestamp: Date.now()
    }
  };
}

/**
 * Get contract-ready swap parameters from a quote
 *
 * @param {SwapQuote} quote - Quote from getOptimizedQuote
 * @returns {Object} Parameters ready for contract call
 */
export function getContractSwapParams(quote) {
  return {
    swapTarget: quote.routerAddress,
    approvalTarget: quote.approvalTarget,
    swapCalldata: quote.calldata,
    minOutputAmount: quote.minOutputAmount
  };
}

/**
 * Encode Morpho market parameters for contract
 *
 * @param {Object} params
 * @param {string} params.loanToken - Loan token address
 * @param {string} params.collateralToken - Collateral token address
 * @param {string} params.oracle - Oracle address
 * @param {string} params.irm - Interest rate model address
 * @param {string} params.lltv - LLTV in wei (e.g., "860000000000000000" for 86%)
 * @returns {string} ABI-encoded market params
 */
export function encodeMorphoMarketParams({ loanToken, collateralToken, oracle, irm, lltv }) {
  const abiCoder = ethers.AbiCoder.defaultAbiCoder();
  return abiCoder.encode(
    ['tuple(address,address,address,address,uint256)'],
    [[loanToken, collateralToken, oracle, irm, lltv]]
  );
}

// ============================================================
// INTERNAL HELPERS
// ============================================================

function _logQuoteComparison(quotes, meta) {
  console.log(`\n[FlashLoan Quote] Comparison (${quotes.length} valid):`);
  console.log('─'.repeat(90));

  quotes.forEach((q, i) => {
    const rank = `${i + 1}.`.padStart(3);
    const protocol = q.protocol.padEnd(12);

    if (meta.toDecimals && meta.toSymbol) {
      const outputFormatted = Number(ethers.formatUnits(q.amountReturned, meta.toDecimals)).toFixed(6);
      const minOutputFormatted = Number(ethers.formatUnits(q.minOutputAmount, meta.toDecimals)).toFixed(6);

      if (q.netValueUsd !== undefined) {
        console.log(
          `  ${rank} ${protocol} → ${outputFormatted} ${meta.toSymbol} ` +
          `($${q.outputValueUsd.toFixed(2)}) - Gas: $${q.gasCostUsd.toFixed(4)} = ` +
          `Net: $${q.netValueUsd.toFixed(2)} [slip: ${q.slippage.toFixed(2)}%]`
        );
      } else {
        console.log(
          `  ${rank} ${protocol} → ${outputFormatted} ${meta.toSymbol} ` +
          `(min: ${minOutputFormatted}) [slip: ${q.slippage.toFixed(2)}%]`
        );
      }
    } else {
      console.log(`  ${rank} ${protocol} → ${q.amountReturned} wei [slip: ${q.slippage.toFixed(2)}%]`);
    }
  });

  console.log('─'.repeat(90));
  console.log(`[FlashLoan Quote] Best: ${quotes[0].protocol}\n`);
}
