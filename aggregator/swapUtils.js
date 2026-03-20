import { getQuote, swap } from './aggregatorFunctions.js';
import { adapters } from './list.js';
import { getQuote as getUniswapDirectQuote } from './adapters/uniswapDirect.js';
import { ethers } from 'ethers';
import { logTrade, logFetchPrice, logFetchBuild, logFetchTimeout, logFetchFail, logQuoteResult, logStructured } from '../services/logger.js';
import { erc20Abi, chainlinkAggregatorV3Abi } from '../config/abis/index.js';
import { chainlinkEthUsdFeed } from '../config/addresses.js';
import { getBaselineSlippage } from './slippageConfig.js';
import { getSlippageHistoryManager } from './slippageHistory.js';
import { isMeanRevertSignal } from '../services/constants.js';
import { getNextIp, recordResult } from './ipPool.js';

// Import shared utilities from services/swap
import {
  TradeDirection,
  SLIPPAGE_BOUNDS,
  actionToSwapDirection,
  calculateTargetPrice,
  applySlippageBounds,
} from '../services/swap/swapConstants.js';

// Import quote comparison utilities
import {
  raceToThreshold,
  MIN_QUOTES_THRESHOLD,
  calculateSingleQuoteNetValue,
  sortQuotesByNetValue,
  findWouldBeRank,
  logQuoteComparison,
  logLateQuote,
} from './quoteComparison/index.js';

// Slippage adjustment parameters (adaptive mode specific)
const SLIPPAGE_ADJUSTMENT = {
  multiplier: 1.5,              // Multiplier for slippage adjustment
  successRateHigh: 0.95,        // Above this, can try tighter slippage
  successRateLow: 0.88,         // Below this, need more slippage
  ...SLIPPAGE_BOUNDS,           // Use shared min/max bounds
};

// Timeout for individual adapter quote requests (ms)
const QUOTE_TIMEOUT_MS = 5000;

// Minimum slippage (%) passed to adapter build APIs. Prevents ParaSwap from
// rejecting slippage=0 with "Missing slippage or destAmount".
const SLIPPAGE_FLOOR = 0.01;

/**
 * Calculate slippage as the buffer between quote price and target price.
 * Used both in the getSlippage callback (for KyberSwap/ParaSwap) and post-quote validation.
 * @param {number} quotePrice - Quote price in output/input terms
 * @param {number} effectiveTargetPrice - Target price in output/input terms (same units as quotePrice)
 * @returns {number} - Slippage percentage, bounded by min/max
 */
function calculateSlippageFromPrices(quotePrice, effectiveTargetPrice) {
  if (!Number.isFinite(quotePrice) || quotePrice <= 0) {
    return SLIPPAGE_ADJUSTMENT.minSlippage;
  }
  const slippagePct = ((quotePrice - effectiveTargetPrice) / quotePrice) * 100;
  return Math.max(
    SLIPPAGE_ADJUSTMENT.minSlippage,
    Math.min(SLIPPAGE_ADJUSTMENT.maxSlippage, slippagePct)
  );
}

/**
 * Calculate slippage based on quote output vs target price.
 * Used as a callback for adapters that allow slippage to be set after getting the price quote.
 * @param {Object} params
 * @param {bigint} params.amountReturned - Quote output amount (raw, with decimals)
 * @param {bigint} params.inputAmount - Input amount (raw, with decimals)
 * @param {number} params.toDecimals - Output token decimals
 * @param {number} params.fromDecimals - Input token decimals
 * @param {number} params.targetPrice - Target price in token1/token0 terms
 * @param {string} params.swapDirection - TradeDirection value
 * @param {number} params.fallbackSlippage - Fallback slippage if calculation fails
 * @returns {number} - Calculated slippage percentage, bounded by min/max
 */
function calculateSlippageFromQuote({
  amountReturned,
  inputAmount,
  toDecimals,
  fromDecimals,
  targetPrice,
  swapDirection,
  fallbackSlippage,
}) {
  try {
    const quoteOutputNum = Number(ethers.formatUnits(amountReturned, toDecimals));
    const inputNum = Number(ethers.formatUnits(inputAmount, fromDecimals));

    if (!Number.isFinite(inputNum) || inputNum <= 0) {
      return fallbackSlippage;
    }

    const quotePrice = quoteOutputNum / inputNum;
    if (!Number.isFinite(quotePrice) || quotePrice <= 0) {
      return fallbackSlippage;
    }

    // Convert targetPrice to output/input terms based on swap direction
    let effectiveTargetPrice;
    if (swapDirection === TradeDirection.TOKEN1_TO_TOKEN0) {
      // targetPrice is in token1/token0, quotePrice is token0/token1 (output/input)
      // Convert: effectiveTargetPrice = 1/targetPrice
      if (targetPrice <= 0) return fallbackSlippage;
      effectiveTargetPrice = 1 / targetPrice;
    } else {
      // TOKEN0_TO_TOKEN1: quotePrice is token1/token0, same as targetPrice format
      effectiveTargetPrice = targetPrice;
    }

    return calculateSlippageFromPrices(quotePrice, effectiveTargetPrice);
  } catch {
    return fallbackSlippage;
  }
}

/**
 * Wrap a promise with a timeout. Returns null if timeout is reached.
 * @param {Promise} promise - The promise to wrap
 * @param {number} timeoutMs - Timeout in milliseconds
 * @param {string} label - Label for logging
 * @returns {Promise} - Resolves to the promise result or null on timeout
 */
async function withTimeout(promise, timeoutMs, label) {
  let timeoutId;
  const timeoutPromise = new Promise((resolve) => {
    timeoutId = setTimeout(() => {
      console.warn(`[Quote] ${label} timed out after ${timeoutMs}ms`);
      resolve(null);
    }, timeoutMs);
  });

  try {
    const result = await Promise.race([promise, timeoutPromise]);
    clearTimeout(timeoutId);
    return result;
  } catch (error) {
    clearTimeout(timeoutId);
    throw error;
  }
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
 * @param {number|null} [params.executionSignalBpsDiff=null] - BPS adjustment from signal for targetBps mode
 * @param {string|null} [params.thresholdMethod='bps'] - 'bps' or 'percentile'
 * @param {number|null} [params.signalBps=0] - Signal BPS (for BPS threshold mode)
 * @param {number|null} [params.signalThresholdPrice=null] - Signal threshold price (for percentile mode)
 * @param {string|null} [params.action=null] - Trading action for directional target calculation (LONG_TOKEN0, LONG_TOKEN1, CLOSE_LONG_TOKEN0, CLOSE_LONG_TOKEN1)
 * @param {string|null} [params.signal=null] - Signal type (TOKEN0_BUY, TOKEN1_MEAN_REVERT, etc.) for slippage calculation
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
  // Minimum quotes before returning (null = use MIN_QUOTES_THRESHOLD default)
  minQuotes = null,
  // Parameters for targetBps mode
  slippageMethod = 'adaptive',
  meanPrice = null,
  executionSignalBpsDiff = null,
  thresholdMethod = 'bps',
  signalBps = 0,
  signalThresholdPrice = null,
  action = null,
  signal = null,
  pairIndex = null,
}) {
  const historyManager = getSlippageHistoryManager();

  // Determine baseline slippage
  let baselineSlippage;
  if (slippage !== null) {
    baselineSlippage = typeof slippage === 'string' ? parseFloat(slippage) : slippage;
  } else {
    baselineSlippage = getBaselineSlippage(chain, fromToken, toToken);
  }

  // Calculate target price for targetBps mode
  let targetPrice = null;
  // Determine swap direction from meta or action (needed for BPS calculation in fetchAdapterQuote)
  const swapDirection = meta.swapDirection || actionToSwapDirection(action);

  if (slippageMethod === 'targetBps') {
    // Fix Medium: Warn if meanPrice is missing in targetBps mode
    if (meanPrice === null) {
      console.warn('[Quote] targetBps mode enabled but meanPrice not set - falling back to adaptive slippage behavior');
    } else {
      const isMeanRevert = isMeanRevertSignal(signal);

      if (executionSignalBpsDiff === null) {
        throw new Error('[Quote] executionSignalBpsDiff required for targetBps slippage method');
      }

      // Use shared calculateTargetPrice utility with full signal context
      const { targetPrice: calcTarget, effectiveBps, warning } = calculateTargetPrice({
        meanPrice,
        executionSignalBpsDiff,
        swapDirection,
        isMeanRevert,
        thresholdMethod,
        signalBps,
        signalThresholdPrice,
      });

      if (warning) {
        console.warn(`[Quote] targetBps mode: ${warning} - using mean as target`);
      }

      targetPrice = calcTarget ?? meanPrice;

      const targetType = isMeanRevert ? 'mean-revert' : 'buy-signal';
      console.log(`[Quote] Using targetBps mode (${targetType}): mean=${meanPrice.toFixed(10)}, effectiveBps=${effectiveBps?.toFixed(2) ?? 'N/A'}, direction=${swapDirection}, target=${targetPrice.toFixed(10)}`);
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

  // Gas price and ETH/USD price for net-of-gas quote ranking.
  // These start as defaults (gasPrice=0, nativeTokenPriceUsd=null) so quote fetching can
  // start immediately. When meta.quoteNetGas is true, promises are resolved AFTER quotes
  // return but BEFORE ranking — so RPC and quote fetching run in parallel.
  let gasPrice = BigInt(0);
  let nativeTokenPriceUsd = meta.nativeTokenPriceUsd || null;

  // Calculate input USD
  let amountInUsd = null;
  if (meta.fromPriceUsd && meta.fromDecimals) {
    const fromAmountFormatted = Number(ethers.formatUnits(amount, meta.fromDecimals));
    amountInUsd = fromAmountFormatted * Number(meta.fromPriceUsd);
  }

  // Helper to fetch and process a single adapter quote
  const fetchAdapterQuote = async (adapter) => {
    // Annotate cycle events with context label (e.g. "ParaSwap [blk=1000 T0→T1 0.0001]")
    const logName = meta.quoteLabel ? `${adapter.name} [${meta.quoteLabel}]` : adapter.name;
    const quoteStart = Date.now();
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
      const initialSlippage = adapterSlippage; // Snapshot before getSlippage callback may override

      // Wrap quote fetch with timeout to prevent hanging on unresponsive APIs
      let priceCompleteTime = null;

      // IP binding for this quote invocation (resolved before try so catch can access it)
      const ipBinding = pairIndex != null ? getNextIp(pairIndex) : null;

      // targetBps mode slippage calculation:
      //
      // KyberSwap & ParaSwap: Use getSlippage callback to calculate slippage AFTER getting
      // the price quote but BEFORE building the tx. This sets on-chain slippage protection
      // to the quote-to-target buffer (e.g., if quote is 0.5% better than target, slippage = 0.5%).
      //
      // Odos: Cannot use callback since slippage is locked in the first API call. Uses baseline
      // slippage instead. On-chain protection is less precise but post-quote filtering still applies.
      //
      // Post-quote filtering (below): ALL adapters' quotes are checked against targetPrice.
      // Quotes that don't meet target are rejected. This is the primary enforcement mechanism
      // and catches any quotes that slip through (including Odos with baseline slippage).
      // Floor (SLIPPAGE_FLOOR) ensures adapters always get a valid slippage for the build
      // API call. Without this, ParaSwap rejects slippage=0 with "Missing slippage or destAmount".
      // Quotes that don't meet target are still filtered by the post-quote meetsTarget check.
      const getSlippageCallback = (slippageMethod === 'targetBps' && targetPrice !== null && meta.toDecimals && meta.fromDecimals)
        ? (priceQuote) => {
            const slip = calculateSlippageFromQuote({
              amountReturned: BigInt(priceQuote.amountReturned),
              inputAmount: BigInt(amount),
              toDecimals: meta.toDecimals,
              fromDecimals: meta.fromDecimals,
              targetPrice,
              swapDirection,
              fallbackSlippage: adapterSlippage,
            });
            return !Number.isFinite(slip) || slip <= 0 ? SLIPPAGE_FLOOR : slip;
          }
        : null;

      const quote = await withTimeout(
        getQuote({
          protocol: adapter.name,
          chain: chain,
          from: fromToken,
          to: toToken,
          amount: amount,
          extra: {
            userAddress: userAddress,
            slippage: adapterSlippage.toString(),
            onPriceComplete: () => { priceCompleteTime = Date.now(); },
            getSlippage: getSlippageCallback,
            ...(ipBinding && { dispatcher: ipBinding.dispatcher, httpsAgent: ipBinding.httpsAgent }),
          }
        }),
        QUOTE_TIMEOUT_MS,
        adapter.name
      );
      const quoteEnd = Date.now();
      const totalDuration = quoteEnd - quoteStart;

      // Handle timeout (returns null) or missing amountReturned
      if (!quote) {
        // If price phase completed before timeout, log it
        if (priceCompleteTime) {
          logFetchPrice(logName, priceCompleteTime - quoteStart, quoteStart);
        }
        logFetchTimeout(logName, totalDuration, quoteStart);
        if (ipBinding?.ip) recordResult(ipBinding.ip, adapter.name, false);
        return { _failed: true, protocol: adapter.name, error: `timeout after ${totalDuration}ms`, fetchDurationMs: totalDuration };
      }
      const priceDuration = priceCompleteTime ? priceCompleteTime - quoteStart : null;
      const buildDuration = priceCompleteTime ? quoteEnd - priceCompleteTime : null;
      // Log with start times for correct elapsed time in timeline
      if (priceDuration != null) logFetchPrice(logName, priceDuration, quoteStart);
      if (buildDuration != null) logFetchBuild(logName, buildDuration, priceCompleteTime);

      // Validate required field - amountReturned must exist
      if (!quote.amountReturned) {
        if (logComparison) {
          console.warn(`[Quote] ${adapter.name} returned no amountReturned, skipping`);
        }
        logFetchFail(logName, totalDuration, 'no amountReturned', quoteStart);
        if (ipBinding?.ip) recordResult(ipBinding.ip, adapter.name, false);
        return { _failed: true, protocol: adapter.name, error: 'no amountReturned', fetchDurationMs: totalDuration };
      }

      // Post-quote filtering for targetBps mode:
      // This runs for ALL adapters (KyberSwap, ParaSwap, Odos) after fetching quotes.
      // Quotes that don't meet targetPrice are rejected here. This is the primary enforcement.
      // For KyberSwap/ParaSwap, slippage was already calculated via getSlippage callback above.
      // For Odos, this is the only check since it uses baseline slippage.
      if (slippageMethod === 'targetBps' && targetPrice !== null && meta.toDecimals && meta.fromDecimals) {
        // Convert quote output to human-readable number to compare with target price
        // quotePrice = output tokens per input token
        const quoteOutputNum = Number(ethers.formatUnits(quote.amountReturned, meta.toDecimals));
        const inputNum = Number(ethers.formatUnits(amount, meta.fromDecimals));

        // Validate denominators before division
        if (!Number.isFinite(inputNum) || inputNum <= 0) {
          console.warn(`[Quote] ${adapter.name} invalid input amount: ${inputNum}, skipping`);
          return null;
        }
        const quotePrice = quoteOutputNum / inputNum;
        if (!Number.isFinite(quotePrice) || quotePrice <= 0) {
          console.warn(`[Quote] ${adapter.name} invalid quote price: ${quotePrice}, skipping`);
          return null;
        }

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
        // swapDirection is already calculated in outer scope from meta.swapDirection || actionToSwapDirection(action)

        // Validate targetPrice before any potential division by it
        if (!Number.isFinite(targetPrice) || targetPrice <= 0) {
          console.warn(`[Quote] ${adapter.name} invalid target price: ${targetPrice}, skipping`);
          return null;
        }

        // Calculate BPS from mean based on swap direction
        // meanPrice is always in token1/token0 terms
        let bpsFromMean;
        if (swapDirection === 'TOKEN1_TO_TOKEN0') {
          // Swapping token1 → token0
          // quotePrice = token0/token1 (output/input)
          // targetPrice = mean * (1 - bpsFactor) = max token1/token0 we're willing to pay
          // Convert to token0/token1: min we need to receive = 1/targetPrice
          effectiveQuotePrice = 1 / quotePrice; // Convert to token1/token0 for logging
          effectiveTargetPrice = 1 / targetPrice; // Min token0/token1 we need
          meetTarget = quotePrice >= effectiveTargetPrice;
          // BPS: deviation from mean in token1/token0 terms (same frame as target)
          // Negative = price below mean (good for wanting low price)
          // Positive = price above mean (bad for wanting low price)
          bpsFromMean = meanPrice > 0 ? ((effectiveQuotePrice - meanPrice) / meanPrice) * 10000 : 0;
        } else if (swapDirection === 'TOKEN0_TO_TOKEN1') {
          // Swapping token0 → token1
          // quotePrice = token1/token0 (output/input), same as targetPrice format
          // targetPrice = mean * (1 + bpsFactor) = min token1/token0 we need
          effectiveQuotePrice = quotePrice;
          effectiveTargetPrice = targetPrice;
          meetTarget = quotePrice >= effectiveTargetPrice;
          // BPS: direct comparison since both in token1/token0 terms
          bpsFromMean = meanPrice > 0 ? ((quotePrice - meanPrice) / meanPrice) * 10000 : 0;
        } else {
          // No swap direction - use direct comparison
          effectiveQuotePrice = quotePrice;
          effectiveTargetPrice = targetPrice;
          meetTarget = quotePrice >= effectiveTargetPrice;
          bpsFromMean = meanPrice > 0 ? ((quotePrice - meanPrice) / meanPrice) * 10000 : 0;
        }

        // Compute direction-aware display values for target breakdown
        // baseBps: signed threshold in token1/token0 terms
        // adjustBps: signed adjustment for execution tolerance
        const isMeanRevertSignalType = signal && ['TOKEN0_MEAN_REVERT', 'TOKEN1_MEAN_REVERT'].includes(signal);
        const wantsHighPrice = signal && ['TOKEN1_BUY', 'TOKEN0_MEAN_REVERT'].includes(signal);

        let displayBaseBps;
        if (isMeanRevertSignalType) {
          displayBaseBps = 0; // Mean revert baseline is the mean
        } else if (wantsHighPrice) {
          displayBaseBps = signalBps; // TOKEN1_BUY: signal at +signalBps
        } else {
          displayBaseBps = -signalBps; // TOKEN0_BUY: signal at -signalBps
        }

        // For "want high price" signals, worse = lower price, so adjustment = execDiff
        // For "want low price" signals, worse = higher price, so adjustment = -execDiff
        const displayAdjustBps = wantsHighPrice ? executionSignalBpsDiff : -executionSignalBpsDiff;

        // Log quote result for cycle analysis
        // wantsHighPrice: true = price should be >= target, false = price should be <= target
        logQuoteResult(logName, effectiveQuotePrice, bpsFromMean, displayBaseBps, displayAdjustBps, wantsHighPrice, meetTarget);

        // Build-phase slippage: quote-to-target buffer (used by KyberSwap/ParaSwap build API)
        // For Odos, build slippage = initialSlippage (locked in first call)
        // Also used downstream as adapterSlippage for passing quotes
        adapterSlippage = meetTarget
          ? calculateSlippageFromPrices(quotePrice, effectiveTargetPrice)
          : null;

        logStructured('QUOTE', {
          adapter: adapter.name,
          direction: swapDirection,
          inputAmount: amount,
          outputAmount: quote.amountReturned.toString(),
          priceDurationMs: priceDuration,
          buildDurationMs: buildDuration,
          totalMs: totalDuration,
          quotePrice: effectiveQuotePrice,
          bpsFromMean,
          targetBps: displayBaseBps + displayAdjustBps,
          meetsTarget: meetTarget,
          slippageBaseline: initialSlippage,
          slippageOnChain: adapterSlippage,
          usedIp: ipBinding?.ip ?? null,
        });

        if (!meetTarget) {
          if (logComparison) {
            console.log(`[Quote] ${adapter.name} quote price ${effectiveQuotePrice.toFixed(10)} doesn't meet target ${targetPrice.toFixed(10)} (token1/token0), filtering out`);
          }
          if (ipBinding?.ip) recordResult(ipBinding.ip, adapter.name, true);
          return null;
        }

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

      if (ipBinding?.ip) recordResult(ipBinding.ip, adapter.name, true);

      return {
        protocol: adapter.name,
        quote: quote,
        amountReturned: BigInt(quote.amountReturned),
        baselineSlippage: baselineSlippage,
        quotedSlippage: adapterSlippage,
        historicalSlippage: historicalSlippage,
        estimatedGas,
        gasCostWei,
        fetchDurationMs: totalDuration,
        usedIp: ipBinding?.ip ?? null,
      };
    } catch (error) {
      if (ipBinding?.ip) recordResult(ipBinding.ip, adapter.name, false);
      const totalDuration = Date.now() - quoteStart;
      if (logComparison) {
        console.warn(`[Quote] Failed to get quote from ${adapter.name}:`, error.message);
      }
      logFetchFail(logName, totalDuration, error.message, quoteStart);
      return { _failed: true, protocol: adapter.name, error: error.message, fetchDurationMs: totalDuration };
    }
  };

  // Fire UniswapDirect quote in parallel (informational only, not counted in race)
  const uniswapStartMs = Date.now();
  const uniswapPromise = (meta.poolAddress && provider)
    ? getUniswapDirectQuote(chain, fromToken, toToken, amount, { provider, poolAddress: meta.poolAddress })
        .catch(err => {
          if (logComparison) console.warn(`[Quote] UniswapDirect failed: ${err.message}`);
          return null;
        })
    : null;

  // Create quote entries for race to threshold
  const quoteEntries = allowedAdapters.map(adapter => ({
    adapter,
    promise: fetchAdapterQuote(adapter),
  }));

  // State for tracking ranked quotes (shared with late arrival callback)
  const rankedQuotes = [];

  // Race to threshold - return early when minQuotes successful quotes received
  const effectiveMinQuotes = minQuotes ?? MIN_QUOTES_THRESHOLD;
  const { ranked, failures: raceFailures, pendingIndices } = await raceToThreshold(
    quoteEntries,
    Math.min(effectiveMinQuotes, allowedAdapters.length),
    {
      onLateResult: ({ result }) => {
        // Fire-and-forget: process late quote and log comparison
        if (result && result.amountReturned > 0n) {
          // Calculate net value for comparison
          calculateSingleQuoteNetValue(result, meta, nativeTokenPriceUsd, toToken);

          if (logComparison) {
            logLateQuote(result, rankedQuotes, meta);
          }
        }
      },
    }
  );

  // Extract valid quotes from ranked results
  const validQuotes = ranked
    .filter(r => r.result !== null && r.result.amountReturned > 0n)
    .map(r => r.result);

  // For targetBps mode: if NO quotes meet target, abort trade
  if (slippageMethod === 'targetBps' && targetPrice !== null && validQuotes.length === 0) {
    throw new Error(`[Quote] No aggregator quotes meet minimum target price ${targetPrice.toFixed(10)}. Aborting trade - will retry in next execution loop.`);
  }

  // Collect per-adapter failure info for diagnostics (used in both error and success paths)
  const failedAdapters = raceFailures.map(f => ({
    adapter: f.result.protocol,
    error: f.result.error,
    fetchDurationMs: f.result.fetchDurationMs,
  }));

  if (validQuotes.length === 0) {
    const err = new Error('No valid quotes received from any adapter');
    err.failedAdapters = failedAdapters;
    throw err;
  }

  // Resolve gas price and ETH/USD price for net-of-gas ranking (deferred until after quote fetching).
  // Promises were fired at EXECUTION_START, so they should be resolved by now (zero added latency).
  // Inline RPC fallback is kept for callers that enable quoteNetGas without pre-fetching promises.
  if (meta.quoteNetGas) {
    if (meta.gasFetchPromise) {
      try {
        const feeData = await meta.gasFetchPromise;
        gasPrice = feeData.gasPrice ?? feeData.maxFeePerGas ?? BigInt(0);
      } catch { /* keep 0 */ }
    } else if (provider) {
      try {
        const feeData = await provider.getFeeData();
        gasPrice = feeData.gasPrice ?? feeData.maxFeePerGas ?? BigInt(0);
      } catch { /* keep 0 */ }
    }

    if (!nativeTokenPriceUsd) {
      if (meta.nativeTokenPriceUsdPromise) {
        try { nativeTokenPriceUsd = await meta.nativeTokenPriceUsdPromise; } catch { /* keep null */ }
      } else if (provider && chainlinkEthUsdFeed[chain]) {
        try {
          const priceFeed = new ethers.Contract(chainlinkEthUsdFeed[chain], chainlinkAggregatorV3Abi, provider);
          const roundData = await priceFeed.latestRoundData();
          nativeTokenPriceUsd = Number(roundData.answer) / 1e8;
        } catch { /* keep null */ }
      }
    }

    // Recompute gasCostWei now that gasPrice is resolved (was 0 during quote fetching)
    if (gasPrice > BigInt(0)) {
      validQuotes.forEach(q => { q.gasCostWei = q.estimatedGas * gasPrice; });
    }
  }

  // Calculate net values for all ranked quotes
  validQuotes.forEach(q => calculateSingleQuoteNetValue(q, meta, nativeTokenPriceUsd, toToken));

  // Sort by net value (descending)
  sortQuotesByNetValue(validQuotes);

  // Mark the winning adapter as selected
  if (validQuotes.length > 0) {
    logStructured('QUOTE', { adapter: validQuotes[0].protocol, selected: true });
  }

  // Store sorted quotes for late arrival comparison
  rankedQuotes.push(...validQuotes);

  // Log comparison
  if (logComparison) {
    logQuoteComparison(validQuotes, meta, { pendingCount: pendingIndices.length });
  }

  // Log UniswapDirect quote for comparison (fire-and-forget)
  // Attaching .then() AFTER rankedQuotes is populated guarantees the callback
  // sees ranked data (JS microtask semantics — .then() on a resolved promise
  // fires in the next microtask, after the current synchronous block completes).
  if (uniswapPromise) {
    uniswapPromise.then(result => {
      if (!result) return;
      const uniQuote = {
        protocol: 'UniswapDirect',
        amountReturned: BigInt(result.amountReturned),
        estimatedGas: BigInt(result.estimatedGas || '0'),
        gasCostWei: BigInt(result.estimatedGas || '0') * gasPrice,
        quotedSlippage: 0,
        historicalSlippage: null,
        fetchDurationMs: Date.now() - uniswapStartMs,
      };
      calculateSingleQuoteNetValue(uniQuote, meta, nativeTokenPriceUsd, toToken);
      if (logComparison) {
        logLateQuote(uniQuote, rankedQuotes, meta);
      }
    });
  }

  return {
    quotes: validQuotes,
    failedAdapters,
    gasPrice,
    nativeTokenPriceUsd,
    amountInUsd,
    pendingCount: pendingIndices.length,
  };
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
    const executionSignalBpsDiff = meta.executionSignalBpsDiff ?? null;
    const thresholdMethod = meta.thresholdMethod || 'bps';
    const signalBps = meta.signalBps ?? 0;
    const signalThresholdPrice = meta.signalThresholdPrice ?? null;
    const action = meta.action || null;
    const signal = meta.signal || null;
    const gasFetchPromise = meta.gasFetchPromise || null;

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
      executionSignalBpsDiff,
      thresholdMethod,
      signalBps,
      signalThresholdPrice,
      action,
      signal,
      pairIndex: meta.pairIndex ?? null,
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
            eip5792: Object.keys(eip5792).length > 0 ? eip5792 : undefined,
            gasFetchPromise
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

        // Compute settled price in token1/token0 terms
        let settledPrice = null;
        if (meta.fromDecimals != null && meta.toDecimals != null && meta.swapDirection) {
          const fromAmt = Number(ethers.formatUnits(amount, Number(meta.fromDecimals)));
          const toAmt = Number(ethers.formatUnits(settledAmount, Number(meta.toDecimals)));
          if (fromAmt > 0 && toAmt > 0) {
            settledPrice = meta.swapDirection === TradeDirection.TOKEN0_TO_TOKEN1
              ? toAmt / fromAmt    // output is token1, input is token0
              : fromAmt / toAmt;   // output is token0, input is token1 → invert
          }
        }

        logStructured('TX_CONFIRMED', {
          txHash,
          protocol: selectedProtocol,
          settledAmount: settledAmount.toString(),
          gasUsed: gasUsed?.toString() ?? null,
          direction: meta.swapDirection ?? null,
          settledPrice,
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

        logStructured('TX_FAILED', {
          protocol: selectedProtocol,
          error: error.message,
          direction: meta.swapDirection ?? null,
        });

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
