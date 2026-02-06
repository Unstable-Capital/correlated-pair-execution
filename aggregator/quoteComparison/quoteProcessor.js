/**
 * Quote Processor
 *
 * Extracted logic for processing and comparing quotes.
 * Used by both regular (ranked) and late (unranked) quote processing.
 */

import { ethers } from 'ethers';

/**
 * Calculate net values for a single quote.
 * Mutates the quote object to add value fields.
 *
 * @param {Object} quote - Quote object with amountReturned, gasCostWei, historicalSlippage
 * @param {Object} meta - Token metadata (toPriceUsd, toDecimals, toSymbol)
 * @param {number|null} nativeTokenPriceUsd - ETH price in USD
 * @param {string} toToken - Output token address
 */
export function calculateSingleQuoteNetValue(quote, meta, nativeTokenPriceUsd, toToken) {
  const nativeTokenAddress = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  const isOutputNative = toToken.toLowerCase() === nativeTokenAddress.toLowerCase() ||
                         (meta.toSymbol && (meta.toSymbol === 'ETH' || meta.toSymbol === 'WETH'));

  // Adjust for historical slippage
  let adjustedOutput = quote.amountReturned;
  if (quote.historicalSlippage !== null && quote.historicalSlippage > 0) {
    const slippageFactor = BigInt(Math.floor((1 - quote.historicalSlippage / 100) * 10000));
    adjustedOutput = (quote.amountReturned * slippageFactor) / 10000n;
  }
  quote.expectedOutput = adjustedOutput;

  // Calculate net value
  if (nativeTokenPriceUsd && meta.toPriceUsd) {
    const outputValueUsd = Number(ethers.formatUnits(quote.expectedOutput, meta.toDecimals || 18)) * Number(meta.toPriceUsd);
    const gasCostUsd = Number(ethers.formatUnits(quote.gasCostWei, 18)) * nativeTokenPriceUsd;
    quote.outputValueUsd = outputValueUsd;
    quote.gasCostUsd = gasCostUsd;
    quote.netValueUsd = outputValueUsd - gasCostUsd;
  } else if (isOutputNative) {
    quote.netValue = quote.expectedOutput - quote.gasCostWei;
  } else {
    quote.netValue = quote.expectedOutput;
  }
}

/**
 * Calculate net values for all quotes in an array.
 *
 * @param {Array} quotes - Array of quote objects
 * @param {Object} meta - Token metadata
 * @param {number|null} nativeTokenPriceUsd - ETH price in USD
 * @param {string} toToken - Output token address
 */
export function calculateQuoteNetValues(quotes, meta, nativeTokenPriceUsd, toToken) {
  quotes.forEach(q => calculateSingleQuoteNetValue(q, meta, nativeTokenPriceUsd, toToken));
}

/**
 * Get the net value for comparison (handles both USD and non-USD cases).
 *
 * @param {Object} quote - Quote object with netValueUsd or netValue
 * @returns {number} - Comparable net value
 */
export function getQuoteNetValue(quote) {
  return quote.netValueUsd !== undefined ? quote.netValueUsd : Number(quote.netValue ?? quote.expectedOutput ?? 0n);
}

/**
 * Sort quotes by net value (descending - best first).
 *
 * @param {Array} quotes - Array of quote objects
 */
export function sortQuotesByNetValue(quotes) {
  quotes.sort((a, b) => getQuoteNetValue(b) - getQuoteNetValue(a));
}

/**
 * Determine where a late quote would have ranked among existing quotes.
 *
 * @param {Object} lateQuote - The late-arriving quote
 * @param {Array} rankedQuotes - Already ranked quotes (sorted best-first)
 * @returns {number} - The rank position (0-indexed) where the late quote would fit
 */
export function findWouldBeRank(lateQuote, rankedQuotes) {
  const lateValue = getQuoteNetValue(lateQuote);

  for (let i = 0; i < rankedQuotes.length; i++) {
    const rankedValue = getQuoteNetValue(rankedQuotes[i]);
    if (lateValue > rankedValue) {
      return i; // Would be inserted at position i
    }
  }

  return rankedQuotes.length; // Would be at the end
}

/**
 * Format a quote for logging.
 *
 * @param {Object} quote - Quote object
 * @param {Object} meta - Token metadata
 * @param {number} rankIndex - 0-indexed rank position
 * @param {Object} options
 * @param {boolean} [options.isLate=false] - Whether this is a late quote
 * @param {number|null} [options.wouldBeRank=null] - Rank it would have had (for late quotes)
 * @returns {string} - Formatted log line
 */
export function formatQuoteForLog(quote, meta, rankIndex, options = {}) {
  const { isLate = false, wouldBeRank = null } = options;

  let rankLabel;
  if (isLate) {
    if (wouldBeRank !== null && wouldBeRank < rankIndex) {
      rankLabel = `unranked (would-be #${wouldBeRank + 1})`;
    } else {
      rankLabel = 'unranked';
    }
  } else {
    rankLabel = `ranked #${rankIndex + 1}`;
  }

  if (meta.toSymbol && meta.toDecimals) {
    const quotedAmount = ethers.formatUnits(quote.amountReturned, meta.toDecimals);

    if (quote.netValueUsd !== undefined) {
      const rank = `${rankIndex + 1}.`.padStart(3);
      const protocol = quote.protocol.padEnd(10);
      const quotedStr = `${Number(quotedAmount).toFixed(6)} ${meta.toSymbol}`.padEnd(18);
      const outputUsd = `$${quote.outputValueUsd.toFixed(2)}`.padStart(8);
      const gasUsdStr = quote.gasCostUsd < 0.01 ? quote.gasCostUsd.toFixed(4) : quote.gasCostUsd.toFixed(2);
      const gasUsd = `$${gasUsdStr}`.padStart(8);
      const netUsd = `$${quote.netValueUsd.toFixed(2)}`.padStart(8);
      let adjNote = '';
      if (quote.historicalSlippage !== null && quote.historicalSlippage > 0) {
        adjNote = ` [adj: -${quote.historicalSlippage.toFixed(2)}%]`;
      }
      return `  ${rank} ${protocol} → ${quotedStr} (${outputUsd}) - Gas: ${gasUsd} = Net: ${netUsd}${adjNote} [${rankLabel}]`;
    } else {
      const outputStr = `${Number(quotedAmount).toFixed(6)} ${meta.toSymbol}`;
      const gasCostEth = ethers.formatUnits(quote.gasCostWei, 18);
      const gasStr = `${Number(gasCostEth).toFixed(6)} ETH`;
      return `  ${rankIndex + 1}. ${quote.protocol.padEnd(10)} → ${outputStr.padEnd(20)} (gas: ${gasStr}) [${rankLabel}]`;
    }
  } else {
    const gasCostEth = ethers.formatUnits(quote.gasCostWei, 18);
    return `  ${rankIndex + 1}. ${quote.protocol.padEnd(10)} → ${quote.amountReturned.toString().padEnd(25)} (gas: ${Number(gasCostEth).toFixed(6)} ETH) [${rankLabel}]`;
  }
}

/**
 * Log quote comparison table.
 *
 * @param {Array} quotes - Sorted quotes array
 * @param {Object} meta - Token metadata
 * @param {Object} options
 * @param {number} [options.pendingCount=0] - Number of quotes still pending
 */
export function logQuoteComparison(quotes, meta, options = {}) {
  const { pendingCount = 0 } = options;

  const pendingNote = pendingCount > 0 ? ` (+${pendingCount} pending)` : '';
  console.log(`\n[Swap] Quotes comparison (${quotes.length} received${pendingNote}):`);
  console.log('─'.repeat(105));

  quotes.forEach((q, i) => {
    console.log(formatQuoteForLog(q, meta, i, { isLate: false }));
  });

  console.log('─'.repeat(105) + '\n');
}

/**
 * Log a late-arriving quote with its would-be rank.
 *
 * @param {Object} quote - Late quote
 * @param {Array} rankedQuotes - Already ranked quotes
 * @param {Object} meta - Token metadata
 */
export function logLateQuote(quote, rankedQuotes, meta) {
  const wouldBeRank = findWouldBeRank(quote, rankedQuotes);
  const currentLastRank = rankedQuotes.length;

  console.log(`[Swap] Late quote arrived: ${formatQuoteForLog(quote, meta, currentLastRank, { isLate: true, wouldBeRank })}`);
}
