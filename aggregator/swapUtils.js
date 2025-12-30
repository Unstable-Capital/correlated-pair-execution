import { getQuote, swap } from './aggregatorFunctions.js';
import { adapters } from './list.js';
import { ethers } from 'ethers';
import { logTrade } from '../services/logger.js';
import { erc20Abi, chainlinkEthUsdFeed, chainlinkAggregatorV3Abi } from '../config/rpcConfig.js';
import { getBaselineSlippage } from './slippageConfig.js';
import { getSlippageHistoryManager } from './slippageHistory.js';

// Slippage adjustment parameters
const SLIPPAGE_ADJUSTMENT = {
  multiplier: 1.5,              // Multiplier for slippage adjustment
  successRateHigh: 0.95,        // Above this, can try tighter slippage
  successRateLow: 0.88,         // Below this, need more slippage
  minSlippage: 0.05,            // Minimum 0.05%
  maxSlippage: 2.0              // Maximum 2.0%
};

/**
 * Calculate target price for targetBps slippage mode.
 *
 * Exported for unit testing.
 *
 * @param {Object} params
 * @param {number|null} params.meanPrice - Mean price for target calculation
 * @param {number|null} params.executionFloorBps - Execution floor in basis points
 * @param {string} params.swapDirection - 'TOKEN0_TO_TOKEN1' or 'TOKEN1_TO_TOKEN0'
 * @returns {{targetPrice: number|null, warning: string|null, error: string|null}}
 */
export function calculateTargetPrice({ meanPrice, executionFloorBps, swapDirection }) {
  if (meanPrice === null || meanPrice === undefined) {
    return { targetPrice: null, warning: 'meanPrice not set', error: null };
  }

  if (!executionFloorBps || executionFloorBps <= 0) {
    return { targetPrice: null, warning: null, error: 'executionFloorBps required and must be > 0' };
  }

  const bpsFactor = executionFloorBps / 10000;
  let targetPrice;

  if (swapDirection === 'TOKEN1_TO_TOKEN0') {
    // Swapping token1 → token0: want lower price (more token0 output)
    targetPrice = meanPrice * (1 - bpsFactor);
  } else if (swapDirection === 'TOKEN0_TO_TOKEN1') {
    // Swapping token0 → token1: want higher price (more token1 output)
    targetPrice = meanPrice * (1 + bpsFactor);
  } else {
    // No swap direction - use mean as target
    targetPrice = meanPrice;
  }

  return { targetPrice, warning: null, error: null };
}

/**
 * Check if a quote price meets the target price threshold.
 *
 * Exported for unit testing.
 *
 * @param {number} quotePrice - The price from the aggregator quote
 * @param {number} targetPrice - The calculated target price
 * @param {string} swapDirection - 'TOKEN0_TO_TOKEN1' or 'TOKEN1_TO_TOKEN0'
 * @returns {boolean} - True if quote meets the target
 */
export function quoteMeetsTarget(quotePrice, targetPrice, swapDirection) {
  if (swapDirection === 'TOKEN1_TO_TOKEN0') {
    // For TOKEN1_TO_TOKEN0: lower price is better, so quote must be <= target
    return quotePrice <= targetPrice;
  }
  // For TOKEN0_TO_TOKEN1: higher price is better, so quote must be >= target
  return quotePrice >= targetPrice;
}

/**
 * Calculate slippage percentage for targetBps mode.
 *
 * Exported for unit testing.
 *
 * @param {number} quotePrice - The price from the aggregator quote
 * @param {number} targetPrice - The calculated target price
 * @returns {number} - Slippage percentage, bounded by min/max
 */
export function calculateTargetBpsSlippage(quotePrice, targetPrice) {
  const rawSlippage = Math.abs((quotePrice - targetPrice) / quotePrice) * 100;
  return Math.max(SLIPPAGE_ADJUSTMENT.minSlippage, Math.min(SLIPPAGE_ADJUSTMENT.maxSlippage, rawSlippage));
}

/**
 * @typedef {Object} ComparedQuote
 * @property {string} protocol - Adapter protocol name
 * @property {Object} quote - Raw quote from adapter
 * @property {bigint} amountReturned - Quoted output amount
 * @property {bigint} expectedOutput - Output adjusted for historical slippage
 * @property {number} quotedSlippage - Slippage used for this quote
 * @property {number|null} historicalSlippage - Historical slippage for this adapter
 * @property {bigint} estimatedGas - Estimated gas units
 * @property {bigint} gasCostWei - Gas cost in wei
 * @property {number} [outputValueUsd] - Output value in USD (if meta provided)
 * @property {number} [gasCostUsd] - Gas cost in USD (if meta provided)
 * @property {number} [netValueUsd] - Net value in USD (if meta provided)
 * @property {bigint} [netValue] - Net value in wei (fallback)
 */

/**
 * @typedef {Object} ComparedQuotesResult
 * @property {ComparedQuote[]} quotes - Sorted quotes (best first)
 * @property {bigint} gasPrice - Current gas price
 * @property {number|null} nativeTokenPriceUsd - ETH price in USD
 * @property {number|null} amountInUsd - Input amount in USD
 */

/**
 * Get quotes from multiple adapters, compare them, and return sorted by net value.
 *
 * This is the core quote comparison logic used by both executeSwap and flash loan operations.
 *
 * @param {Object} params
 * @param {string} params.chain - Network key (e.g. 'base')
 * @param {string} params.fromToken - Input token address
 * @param {string} params.toToken - Output token address
 * @param {string} params.amount - Input amount (wei string)
 * @param {string} params.userAddress - Address that will receive output (wallet or contract)
 * @param {import('ethers').Provider} params.provider - Provider for gas/price lookups
 * @param {string|string[]|null} [params.protocols=null] - Specific protocols or null for all
 * @param {number|null} [params.slippage=null] - Override slippage or null for adaptive
 * @param {Object} [params.meta={}] - Token metadata for USD calculations
 * @param {boolean} [params.logComparison=true] - Whether to log the comparison table
 * @param {string} [params.slippageMethod='adaptive'] - 'adaptive' or 'targetBps'
 * @param {number|null} [params.meanPrice=null] - Mean price for targetBps mode
 * @param {number|null} [params.executionFloorBps=null] - Execution floor BPS for targetBps mode
 * @param {string|null} [params.action=null] - Trading action for directional target calculation (TOKEN0_LEVERAGE, TOKEN1_LEVERAGE, TOKEN0_DELEVERAGE, TOKEN1_DELEVERAGE)
 * @returns {Promise<ComparedQuotesResult>}
 */
export async function getComparedQuotes({
  chain,
  fromToken,
  toToken,
  amount,
  userAddress,
  provider,
  protocols = null,
  slippage = null,
  meta = {},
  logComparison = true,
  // Parameters for targetBps mode
  slippageMethod = 'adaptive',
  meanPrice = null,
  executionFloorBps = null,
  action = null
}) {
  const historyManager = getSlippageHistoryManager();

  // Determine baseline slippage
  let baselineSlippage;
  if (slippage !== null) {
    baselineSlippage = typeof slippage === 'string' ? parseFloat(slippage) : slippage;
  } else {
    baselineSlippage = getBaselineSlippage(chain, fromToken, toToken, 0.5);
  }

  // Calculate target price for targetBps mode
  let targetPrice = null;
  if (slippageMethod === 'targetBps') {
    // Fix Medium: Warn if meanPrice is missing in targetBps mode
    if (meanPrice === null) {
      console.warn('[Quote] targetBps mode enabled but meanPrice not set - falling back to adaptive slippage behavior');
    } else {
      if (!executionFloorBps || executionFloorBps <= 0) {
        throw new Error('[Quote] executionFloorBps required and must be > 0 for targetBps slippage method');
      }

      // meanPrice is already converted for Lido pairs (done in meanRevertSignal.js)
      const bpsFactor = executionFloorBps / 10000;

      // Calculate directional target price based on swap direction
      // Flash loan swaps only handle 4 Action enums:
      // - TOKEN0_LEVERAGE: borrow token1, swap token1 → token0, deposit token0 (TOKEN1_TO_TOKEN0)
      // - TOKEN1_LEVERAGE: borrow token0, swap token0 → token1, deposit token1 (TOKEN0_TO_TOKEN1)
      // - TOKEN0_DELEVERAGE: withdraw token0, swap token0 → token1, repay token1 (TOKEN0_TO_TOKEN1)
      // - TOKEN1_DELEVERAGE: withdraw token1, swap token1 → token0, repay token0 (TOKEN1_TO_TOKEN0)
      //
      // Target price direction:
      // - TOKEN1_TO_TOKEN0: buying token0, want price BELOW mean (more token0 per token1)
      // - TOKEN0_TO_TOKEN1: buying token1, want price ABOVE mean (more token1 per token0)
      let swapDirection = meta.swapDirection;
      if (!swapDirection && action) {
        // Map Action to swap direction
        if (action === 'TOKEN0_LEVERAGE' || action === 'TOKEN1_DELEVERAGE') {
          swapDirection = 'TOKEN1_TO_TOKEN0';
        } else if (action === 'TOKEN1_LEVERAGE' || action === 'TOKEN0_DELEVERAGE') {
          swapDirection = 'TOKEN0_TO_TOKEN1';
        }
      }

      if (swapDirection === 'TOKEN1_TO_TOKEN0') {
        // Swapping token1 → token0: want lower price (more token0 output)
        targetPrice = meanPrice * (1 - bpsFactor);
      } else if (swapDirection === 'TOKEN0_TO_TOKEN1') {
        // Swapping token0 → token1: want higher price (more token1 output)
        targetPrice = meanPrice * (1 + bpsFactor);
      } else {
        // No swap direction provided - use mean as target (neutral)
        console.warn(`[Quote] targetBps mode but swapDirection not set (action=${action}) - using mean as target`);
        targetPrice = meanPrice;
      }

      console.log(`[Quote] Using targetBps mode: mean=${meanPrice.toFixed(10)}, floor=${executionFloorBps}bps, direction=${swapDirection}, target=${targetPrice.toFixed(10)}`);
    }
  }

  // Filter adapters
  let allowedAdapters = adapters;
  if (protocols !== null) {
    const protocolArray = Array.isArray(protocols) ? protocols : [protocols];
    const normalizedProtocols = protocolArray.map(p => p.toLowerCase());
    allowedAdapters = adapters.filter(a => normalizedProtocols.includes(a.name.toLowerCase()));
    if (allowedAdapters.length === 0) {
      throw new Error(`No adapters found for protocols: ${protocolArray.join(', ')}`);
    }
  }

  // Get gas price
  let gasPrice = BigInt(0);
  if (provider) {
    try {
      const feeData = await provider.getFeeData();
      if (feeData.gasPrice) {
        gasPrice = feeData.gasPrice;
      } else if (feeData.maxFeePerGas && feeData.maxPriorityFeePerGas) {
        const latestBlock = await provider.getBlock('latest');
        gasPrice = latestBlock?.baseFeePerGas
          ? latestBlock.baseFeePerGas + feeData.maxPriorityFeePerGas
          : feeData.maxFeePerGas;
      }
    } catch {
      // Keep gasPrice as 0
    }
  }

  // Get ETH price
  let nativeTokenPriceUsd = meta.nativeTokenPriceUsd || null;
  if (!nativeTokenPriceUsd && provider && chainlinkEthUsdFeed[chain]) {
    try {
      const priceFeed = new ethers.Contract(
        chainlinkEthUsdFeed[chain],
        chainlinkAggregatorV3Abi,
        provider
      );
      const roundData = await priceFeed.latestRoundData();
      const decimals = await priceFeed.decimals();
      nativeTokenPriceUsd = Number(ethers.formatUnits(roundData.answer, decimals));
    } catch {
      // Keep as null
    }
  }

  // Calculate input USD
  let amountInUsd = null;
  if (meta.fromPriceUsd && meta.fromDecimals) {
    const fromAmountFormatted = Number(ethers.formatUnits(amount, meta.fromDecimals));
    amountInUsd = fromAmountFormatted * Number(meta.fromPriceUsd);
  }

  // Fetch quotes from all adapters
  const quotePromises = allowedAdapters.map(async (adapter) => {
    try {
      // For adaptive mode, use historical success rate adjustment
      // For targetBps mode, use baseline slippage (actual slippage calculated after quote)
      let adapterSlippage;
      if (slippageMethod === 'adaptive') {
        adapterSlippage = getAdapterAdjustedSlippage(
          adapter.name,
          baselineSlippage,
          historyManager,
          chain,
          fromToken,
          toToken,
          amountInUsd
        );
      } else {
        adapterSlippage = baselineSlippage;
      }

      const quote = await getQuote({
        protocol: adapter.name,
        chain: chain,
        from: fromToken,
        to: toToken,
        amount: amount,
        extra: {
          userAddress: userAddress,
          slippage: adapterSlippage.toString()
        }
      });

      // Validate required field - amountReturned must exist
      if (!quote.amountReturned) {
        if (logComparison) {
          console.warn(`[Quote] ${adapter.name} returned no amountReturned, skipping`);
        }
        return null;
      }

      // For targetBps mode: check if quote meets minimum target
      // Fix Low: Guard both meta.toDecimals and meta.fromDecimals
      if (slippageMethod === 'targetBps' && targetPrice !== null && meta.toDecimals && meta.fromDecimals) {
        // Convert quote output to human-readable number to compare with target price
        // quotePrice = output tokens per input token
        const quoteOutputNum = Number(ethers.formatUnits(quote.amountReturned, meta.toDecimals));
        const inputNum = Number(ethers.formatUnits(amount, meta.fromDecimals));
        const quotePrice = quoteOutputNum / inputNum;

        // meanPrice and targetPrice are in token1/token0 terms
        // We need to compare correctly based on swap direction:
        // - TOKEN1_TO_TOKEN0 swap: quotePrice = token0/token1, targetPrice is in token1/token0
        //   Convert quotePrice to token1/token0: 1/quotePrice, then check 1/quotePrice <= targetPrice
        //   Or equivalently: quotePrice >= 1/targetPrice
        // - TOKEN0_TO_TOKEN1 swap: quotePrice = token1/token0, targetPrice is in token1/token0
        //   Check directly: quotePrice >= targetPrice

        let meetTarget = false;
        let effectiveQuotePrice; // In token1/token0 terms for logging
        let effectiveTargetPrice; // In output/input terms for comparison
        const swapDirection = meta.swapDirection;

        if (swapDirection === 'TOKEN1_TO_TOKEN0') {
          // Swapping token1 → token0
          // quotePrice = token0/token1 (output/input)
          // targetPrice = mean * (1 - bpsFactor) = max token1/token0 we're willing to pay
          // Convert to token0/token1: min we need to receive = 1/targetPrice
          effectiveQuotePrice = 1 / quotePrice; // Convert to token1/token0 for logging
          effectiveTargetPrice = 1 / targetPrice; // Min token0/token1 we need
          meetTarget = quotePrice >= effectiveTargetPrice;
        } else if (swapDirection === 'TOKEN0_TO_TOKEN1') {
          // Swapping token0 → token1
          // quotePrice = token1/token0 (output/input), same as targetPrice format
          // targetPrice = mean * (1 + bpsFactor) = min token1/token0 we need
          effectiveQuotePrice = quotePrice;
          effectiveTargetPrice = targetPrice;
          meetTarget = quotePrice >= effectiveTargetPrice;
        } else {
          // No swap direction - use direct comparison
          effectiveQuotePrice = quotePrice;
          effectiveTargetPrice = targetPrice;
          meetTarget = quotePrice >= effectiveTargetPrice;
        }

        if (!meetTarget) {
          if (logComparison) {
            console.log(`[Quote] ${adapter.name} quote price ${effectiveQuotePrice.toFixed(10)} doesn't meet target ${targetPrice.toFixed(10)} (token1/token0), filtering out`);
          }
          return null;
        }

        // Calculate slippage as distance from target
        // slippage = how much the quote exceeds target (buffer room)
        const slippagePct = ((quotePrice - effectiveTargetPrice) / quotePrice) * 100;
        adapterSlippage = Math.max(
          SLIPPAGE_ADJUSTMENT.minSlippage,
          Math.min(SLIPPAGE_ADJUSTMENT.maxSlippage, slippagePct)
        );

        if (logComparison) {
          console.log(`[Quote] ${adapter.name}: effective price ${effectiveQuotePrice.toFixed(10)} (token1/token0), target ${targetPrice.toFixed(10)}, slippage ${adapterSlippage.toFixed(2)}%`);
        }
      }

      // estimatedGas is optional - use ?? for nullish coalescing (0 is valid)
      const estimatedGas = BigInt(quote.estimatedGas ?? '0');
      const gasCostWei = estimatedGas * gasPrice;
      const historicalSlippage = slippageMethod === 'adaptive'
        ? historyManager.getHistoricalSlippage(adapter.name, chain, fromToken, toToken, amountInUsd)
        : null; // Don't use historical slippage in targetBps mode

      return {
        protocol: adapter.name,
        quote: quote,
        amountReturned: BigInt(quote.amountReturned),
        quotedSlippage: adapterSlippage,
        historicalSlippage: historicalSlippage,
        estimatedGas,
        gasCostWei
      };
    } catch (error) {
      if (logComparison) {
        console.warn(`[Quote] Failed to get quote from ${adapter.name}:`, error.message);
      }
      return null;
    }
  });

  const quoteResults = await Promise.all(quotePromises);
  const validQuotes = quoteResults.filter(q => q !== null && q.amountReturned > 0n);

  // For targetBps mode: if NO quotes meet target, abort trade
  if (slippageMethod === 'targetBps' && targetPrice !== null && validQuotes.length === 0) {
    throw new Error(`[Quote] No aggregator quotes meet minimum target price ${targetPrice.toFixed(10)}. Aborting trade - will retry in next execution loop.`);
  }

  if (validQuotes.length === 0) {
    throw new Error('No valid quotes received from any adapter');
  }

  // Calculate net values
  const nativeTokenAddress = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  const isOutputNative = toToken.toLowerCase() === nativeTokenAddress.toLowerCase() ||
                         (meta.toSymbol && (meta.toSymbol === 'ETH' || meta.toSymbol === 'WETH'));

  validQuotes.forEach(q => {
    // Adjust for historical slippage
    let adjustedOutput = q.amountReturned;
    if (q.historicalSlippage !== null && q.historicalSlippage > 0) {
      const slippageFactor = BigInt(Math.floor((1 - q.historicalSlippage / 100) * 10000));
      adjustedOutput = (q.amountReturned * slippageFactor) / 10000n;
    }
    q.expectedOutput = adjustedOutput;

    // Calculate net value
    if (nativeTokenPriceUsd && meta.toPriceUsd) {
      const outputValueUsd = Number(ethers.formatUnits(q.expectedOutput, meta.toDecimals || 18)) * Number(meta.toPriceUsd);
      const gasCostUsd = Number(ethers.formatUnits(q.gasCostWei, 18)) * nativeTokenPriceUsd;
      q.outputValueUsd = outputValueUsd;
      q.gasCostUsd = gasCostUsd;
      q.netValueUsd = outputValueUsd - gasCostUsd;
    } else if (isOutputNative) {
      q.netValue = q.expectedOutput - q.gasCostWei;
    } else {
      q.netValue = q.expectedOutput;
    }
  });

  // Sort by net value (descending)
  validQuotes.sort((a, b) => {
    const aValue = a.netValueUsd !== undefined ? a.netValueUsd : Number(a.netValue);
    const bValue = b.netValueUsd !== undefined ? b.netValueUsd : Number(b.netValue);
    return bValue - aValue;
  });

  // Log comparison
  if (logComparison) {
    logQuoteComparison(validQuotes, meta);
  }

  return {
    quotes: validQuotes,
    gasPrice,
    nativeTokenPriceUsd,
    amountInUsd
  };
}

/**
 * Log quote comparison table
 */
function logQuoteComparison(quotes, meta) {
  console.log(`\n[Swap] Quotes comparison (${quotes.length} received):`);
  console.log('─'.repeat(95));

  if (meta.toSymbol && meta.toDecimals) {
    quotes.forEach((q, i) => {
      const quotedAmount = ethers.formatUnits(q.amountReturned, meta.toDecimals);
      const gasCostEth = ethers.formatUnits(q.gasCostWei, 18);

      if (q.netValueUsd !== undefined) {
        const rank = `${i + 1}.`.padStart(3);
        const protocol = q.protocol.padEnd(10);
        const quotedStr = `${Number(quotedAmount).toFixed(6)} ${meta.toSymbol}`.padEnd(18);
        const outputUsd = `$${q.outputValueUsd.toFixed(2)}`.padStart(8);
        const gasUsdStr = q.gasCostUsd < 0.01 ? q.gasCostUsd.toFixed(4) : q.gasCostUsd.toFixed(2);
        const gasUsd = `$${gasUsdStr}`.padStart(8);
        const netUsd = `$${q.netValueUsd.toFixed(2)}`.padStart(8);
        let adjNote = '';
        if (q.historicalSlippage !== null && q.historicalSlippage > 0) {
          adjNote = ` [adj: -${q.historicalSlippage.toFixed(2)}%]`;
        }
        console.log(`  ${rank} ${protocol} → ${quotedStr} (${outputUsd}) - Gas: ${gasUsd} = Net: ${netUsd}${adjNote}`);
      } else {
        const outputStr = `${Number(quotedAmount).toFixed(6)} ${meta.toSymbol}`;
        const gasStr = `${Number(gasCostEth).toFixed(6)} ETH`;
        console.log(`  ${i + 1}. ${q.protocol.padEnd(10)} → ${outputStr.padEnd(20)} (gas: ${gasStr})`);
      }
    });
  } else {
    quotes.forEach((q, i) => {
      const gasCostEth = ethers.formatUnits(q.gasCostWei, 18);
      console.log(`  ${i + 1}. ${q.protocol.padEnd(10)} → ${q.amountReturned.toString().padEnd(25)} (gas: ${Number(gasCostEth).toFixed(6)} ETH)`);
    });
  }

  console.log('─'.repeat(95) + '\n');
}

/**
 * Execute a swap through the best available adapter from the specified protocols.
 * @param {string} chain - Network key (e.g. `base`).
 * @param {string} fromToken - Input token address.
 * @param {string} toToken - Output token address.
 * @param {string} amount - Input amount (wei string).
 * @param {import('ethers').Wallet} signingWallet - Wallet that signs and provides the user address.
 * @param {string|string[]} [protocols=null] - Single protocol name, array of protocol names, or null for all adapters.
 * @param {string} [slippage='0.3'] - Percent string (0.3 === 0.3%).
 * @param {boolean} [removeApproval=false] - Flag to revoke existing approvals before swapping.
 * @param {boolean} [approveToken=false] - Flag to approve the token in-line before swapping.
 * @param {Object} [meta={}] - Optional metadata for logging (symbols, decimals, USD prices, nativeTokenPriceUsd for gas accounting).
 * @returns {Promise<{txHash: string, settledAmount: string, protocol: string}>} - Executed tx hash, output amount, and protocol used.
 */
export async function executeSwap(chain, fromToken, toToken, amount, signingWallet, protocols = null, slippage = null, removeApproval = false, approveToken = false, meta = {}) {
  const historyManager = getSlippageHistoryManager();

  try {
    console.log(`[Swap] Executing swap: ${amount} wei from ${fromToken} to ${toToken} on ${chain}`);
    if (removeApproval) console.log(`[Swap] Will remove existing token approval`);
    if (approveToken) console.log(`[Swap] Will approve token before swap`);

    // Extract slippage config from meta (passed from leverage/deleverage functions)
    const slippageMethod = meta.slippageMethod || 'adaptive';
    const meanPrice = meta.meanPrice || null;
    const executionFloorBps = meta.executionFloorBps || null;
    const action = meta.action || null;

    // Get compared quotes from all adapters
    const { quotes: validQuotes, gasPrice, nativeTokenPriceUsd, amountInUsd } = await getComparedQuotes({
      chain,
      fromToken,
      toToken,
      amount,
      userAddress: signingWallet.address,
      provider: signingWallet.provider,
      protocols,
      slippage,
      meta,
      logComparison: true,
      // Pass slippage config for targetBps mode
      slippageMethod,
      meanPrice,
      executionFloorBps,
      action
    });

    // Try each quote in order until one succeeds
    let lastError;
    for (let i = 0; i < validQuotes.length; i++) {
      const { protocol: selectedProtocol, quote } = validQuotes[i];

      try {
        console.log(`[Swap] Attempting swap with ${selectedProtocol} (rank ${i + 1}/${validQuotes.length})...`);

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
              console.log(`[Swap] Token already approved for ${selectedProtocol} (current allowance: ${currentAllowance.toString()})`);
            } else {
              console.log(`[Swap] Current allowance insufficient for ${selectedProtocol} (${currentAllowance.toString()} < ${amount}), will approve`);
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
        const swapStartTime = Date.now();
        const { txHash, settledAmount, gasUsed } = await swap({
          protocol: selectedProtocol,
          chain: chain,
          signingWallet: signingWallet,
          from: fromToken,
          to: toToken,
          amount: amount,
          rawQuote: quote.rawQuote || quote,
          extra: {
            slippage: validQuotes[i].quotedSlippage.toString(),
            eip5792: Object.keys(eip5792).length > 0 ? eip5792 : undefined
          }
        });

        // Record successful swap execution in history (with USD amount for bucket tracking)
        historyManager.recordSwap({
          protocol: selectedProtocol,
          chain: chain,
          fromToken: fromToken,
          toToken: toToken,
          amountIn: amount,
          amountInUsd: amountInUsd,
          quotedOutput: quote.amountReturned,
          actualOutput: settledAmount,
          quotedSlippage: validQuotes[i].quotedSlippage,
          success: true,
          gasUsed: gasUsed,
          gasPrice: gasPrice.toString(),
          timestamp: swapStartTime,
          txHash: txHash
        });

        // Success! Log and return
        console.log(`\n[Swap] ✅ Successfully executed swap via ${selectedProtocol}`);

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

          // Calculate percentage difference between actual and quoted output
          const outputDiffPct = ((Number(toAmount) - Number(quoteAmount)) / Number(quoteAmount) * 100).toFixed(2);
          const diffText = Number(outputDiffPct) >= 0 ? `+${outputDiffPct}%` : `${outputDiffPct}%`;

          // Calculate gas cost if we have native token price
          let finalMsg;
          if (nativeTokenPriceUsd && validQuotes[i].gasCostUsd !== undefined) {
            const actualOutputUsd = Number(toUsd);
            const actualGasCostUsd = validQuotes[i].gasCostUsd;
            const actualNetUsd = actualOutputUsd - actualGasCostUsd;

            // Show more precision for gas if it's very small
            const gasUsdStr = actualGasCostUsd < 0.01 ? actualGasCostUsd.toFixed(4) : actualGasCostUsd.toFixed(2);

            finalMsg = `[Swap] ${fromAmount} ${fromSymbol} ($${fromUsd}) → ${toAmount} ${toSymbol} ($${actualOutputUsd.toFixed(2)}) - Gas: $${gasUsdStr} = Net: $${actualNetUsd.toFixed(2)} [${diffText}] via ${selectedProtocol}`;
          } else {
            finalMsg = `[Swap] ${fromAmount} ${fromSymbol} ($${fromUsd}) swapped to ${toAmount} ${toSymbol} ($${toUsd}) ${comparisonText} from quote of ${quoteAmount} ${toSymbol} ($${quoteUsd}) [${diffText}] via ${selectedProtocol}`;
          }

          console.log(finalMsg);
          logTrade(finalMsg);
        } else {
          console.log(`[Swap] ${amount} ${fromToken} swapped to ${settledAmount} ${toToken} from quote of ${quote.amountReturned} via ${selectedProtocol}`)
        }

        return { txHash, settledAmount, protocol: selectedProtocol };

      } catch (error) {
        console.error(`[Swap] Failed to execute swap with ${selectedProtocol}:`, error.message);
        lastError = error;

        // Record failed swap execution in history (with USD amount for bucket tracking)
        historyManager.recordSwap({
          protocol: selectedProtocol,
          chain: chain,
          fromToken: fromToken,
          toToken: toToken,
          amountIn: amount,
          amountInUsd: amountInUsd,
          quotedOutput: quote.amountReturned,
          actualOutput: null,
          quotedSlippage: validQuotes[i].quotedSlippage,
          success: false,
          gasUsed: null,
          gasPrice: gasPrice.toString(),
          timestamp: Date.now(),
          txHash: null,
          error: error.message
        });

        // If this wasn't the last quote, try the next one
        if (i < validQuotes.length - 1) {
          console.log(`[Swap] Falling back to next best quote...`);
          continue;
        }
      }
    }

    // If we get here, all quotes failed
    throw new Error(`All ${validQuotes.length} adapter(s) failed to execute swap. Last error: ${lastError?.message}`);

  } catch (error) {
    console.error('[Swap] Error executing swap:', error.message);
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

/**
 * Get adapter-specific adjusted slippage based on historical success rate
 * Uses bucket-specific data when available for more accurate adjustment
 * @param {string} protocol - Adapter name
 * @param {number} baselineSlippage - Baseline slippage from config
 * @param {SlippageHistoryManager} historyManager - History manager instance
 * @param {string} chain - Chain name (optional, for bucket lookup)
 * @param {string} fromToken - From token (optional, for bucket lookup)
 * @param {string} toToken - To token (optional, for bucket lookup)
 * @param {number} amountUsd - Amount in USD (optional, for bucket lookup)
 * @returns {number} Adjusted slippage percentage
 */
function getAdapterAdjustedSlippage(protocol, baselineSlippage, historyManager, chain = null, fromToken = null, toToken = null, amountUsd = null) {
  const successRate = historyManager.getSuccessRate(protocol, chain, fromToken, toToken, amountUsd);

  // If no historical data, use baseline
  if (successRate === null) {
    return baselineSlippage;
  }

  let adjustedSlippage = baselineSlippage;

  // If success rate is low, increase slippage
  if (successRate < SLIPPAGE_ADJUSTMENT.successRateLow) {
    adjustedSlippage = baselineSlippage * SLIPPAGE_ADJUSTMENT.multiplier;
    console.log(`[Slippage] ${protocol} success rate ${(successRate * 100).toFixed(1)}% is low, increasing slippage: ${baselineSlippage}% → ${adjustedSlippage.toFixed(2)}%`);
  }
  // If success rate is very high, can try tighter slippage
  else if (successRate > SLIPPAGE_ADJUSTMENT.successRateHigh) {
    adjustedSlippage = baselineSlippage / SLIPPAGE_ADJUSTMENT.multiplier;
    console.log(`[Slippage] ${protocol} success rate ${(successRate * 100).toFixed(1)}% is high, decreasing slippage: ${baselineSlippage}% → ${adjustedSlippage.toFixed(2)}%`);
  }

  // Apply bounds
  adjustedSlippage = Math.max(
    SLIPPAGE_ADJUSTMENT.minSlippage,
    Math.min(SLIPPAGE_ADJUSTMENT.maxSlippage, adjustedSlippage)
  );

  return adjustedSlippage;
}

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
