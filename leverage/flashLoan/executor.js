/**
 * Flash Loan Executor
 *
 * JS wrapper for calling the FlashLoanExecutor contract.
 * Provides high-level functions for leverage/deleverage operations.
 *
 * Supports three scenarios:
 *   A: User has debtToken → contribute before swap → swap all → deposit → borrow
 *   B: User has collateralToken → swap flash loan → combine with wallet → deposit → borrow
 *   C: User has existing position → swap flash loan → deposit → borrow (no contribution)
 */

import { ethers } from 'ethers';
import { getOptimizedQuote, getContractSwapParams, encodeMorphoMarketParams } from './quoteHelper.js';
import { flashLoanExecutorAbi, getGasLimit } from '../../config/index.js';
import { logMilestone, logQuoteFetchComplete, logStructured } from '../../services/logger.js';
import { buildGasFeeOverrides } from '../../services/utils.js';
import { actionToSwapDirection, TradeDirection } from '../../services/swap/swapConstants.js';

// Gas buffer percentage (50% extra to account for flash loan complexity and varying swap routes)
// Only used when gas estimation is enabled
const GAS_BUFFER_PERCENT = 50;

// Contract interface for parsing receipt logs (singleton, created lazily)
let _contractInterface = null;
function getContractInterface() {
  if (!_contractInterface) {
    _contractInterface = new ethers.Interface(flashLoanExecutorAbi);
  }
  return _contractInterface;
}

/**
 * Parse settled swap amounts from LeverageExecuted / DeleverageExecuted events in receipt.
 * Returns { settledAmountIn, settledAmountOut, settledPrice } or {} if parsing fails.
 *
 * @param {Object} receipt - ethers TransactionReceipt
 * @param {Object} opts - { swapMeta, debtToken, collateralToken, contributionAmount }
 */
function parseSettledFromReceipt(receipt, opts = {}) {
  try {
    const iface = getContractInterface();
    const { swapMeta } = opts;
    const direction = swapMeta?.swapDirection ?? actionToSwapDirection(swapMeta?.action);

    for (const log of receipt.logs) {
      let parsed;
      try { parsed = iface.parseLog({ topics: log.topics, data: log.data }); } catch { continue; }
      if (!parsed) continue;

      let amountIn, amountOut;

      if (parsed.name === 'LeverageExecuted') {
        // swapInput = flashLoanAmount + debtContribution
        // swapOutput = collateralDeposited - collateralContribution
        amountIn = (BigInt(parsed.args.flashLoanAmount) + BigInt(parsed.args.debtContribution)).toString();
        amountOut = (BigInt(parsed.args.collateralDeposited) - BigInt(parsed.args.collateralContribution)).toString();
      } else if (parsed.name === 'DeleverageExecuted') {
        // Deleverage: swaps collateral → debt
        // swapInput = collateralWithdrawn (+ collateral contribution if scenario E, passed via opts)
        // swapOutput = returnedToUser + debtRepaid (- debt contribution if scenario D, passed via opts)
        const collateralContrib = opts.collateralContribution ?? '0';
        const debtContrib = opts.debtContribution ?? '0';
        amountIn = (BigInt(parsed.args.collateralWithdrawn) + BigInt(collateralContrib)).toString();
        amountOut = (BigInt(parsed.args.returnedToUser) + BigInt(parsed.args.debtRepaid) - BigInt(debtContrib)).toString();
      } else {
        continue;
      }

      // Compute settled price in token1/token0 terms
      let settledPrice = null;
      if (direction && swapMeta?.fromDecimals != null && swapMeta?.toDecimals != null) {
        const fromAmt = Number(ethers.formatUnits(amountIn, Number(swapMeta.fromDecimals)));
        const toAmt = Number(ethers.formatUnits(amountOut, Number(swapMeta.toDecimals)));
        if (fromAmt > 0 && toAmt > 0) {
          settledPrice = direction === TradeDirection.TOKEN0_TO_TOKEN1
            ? toAmt / fromAmt
            : fromAmt / toAmt;
        }
      }

      return { settledAmountIn: amountIn, settledAmountOut: amountOut, settledPrice };
    }
  } catch (_) {
    // best-effort, never block tx confirmation
  }
  return {};
}

/**
 * Await tx confirmation and emit TX_CONFIRMED / TX_FAILED structured events.
 * TX_SENT is NOT emitted here — RPC_SEND_TX in rateLimiter.js already captures
 * the actual send timestamp with decoded fields.
 * @param {Object} tx - ethers TransactionResponse
 * @param {Object} metadata - Additional fields (e.g., { operation })
 * @param {Function} [enrichFn] - Optional (receipt) => additionalFields callback
 * @returns {Promise<Object>} receipt
 */
async function awaitTxWithLog(tx, metadata, enrichFn = null) {
  try {
    const receipt = await tx.wait();
    let enriched = {};
    if (enrichFn) {
      try { enriched = enrichFn(receipt) || {}; } catch (_) {}
    }
    logStructured('TX_CONFIRMED', {
      txHash: tx.hash,
      confirmedBlock: receipt.blockNumber,
      gasUsed: receipt.gasUsed?.toString(),
      effectiveGasPrice: receipt.effectiveGasPrice?.toString(),
      status: receipt.status,
      ...metadata,
      ...enriched,
    });
    return receipt;
  } catch (err) {
    logStructured('TX_FAILED', {
      txHash: tx.hash,
      error: err.message,
      ...metadata,
    });
    throw err;
  }
}

/**
 * Post-quote LTV safety check: project on-chain LTV using quote output and oracle prices.
 * Throws if projected LTV would exceed maxBorrowLtv, preventing a guaranteed revert.
 *
 * Uses oracle prices from swapMeta (from=debt, to=collateral for leverage operations).
 *
 * @param {Object} params
 * @param {string} params.quoteAmountReturned - Expected collateral from swap (wei string)
 * @param {string} params.collateralContribWei - Additional collateral contribution (wei string)
 * @param {string} params.flashLoanAmount - Flash loan / new debt amount (wei string)
 * @param {Object} params.swapMeta - Swap metadata with LTV check fields
 */
function checkProjectedLtv({ quoteAmountReturned, collateralContribWei, flashLoanAmount, swapMeta }) {
  if (swapMeta.maxBorrowLtv == null) return;

  const expectedCollateralWei = BigInt(quoteAmountReturned) + BigInt(collateralContribWei);
  const expectedDebtWei = BigInt(flashLoanAmount);

  // swapMeta: from=debt, to=collateral (for leverage operations)
  const collateralUsd = Number(ethers.formatUnits(expectedCollateralWei, swapMeta.toDecimals)) * swapMeta.toPriceUsd;
  const debtUsd = Number(ethers.formatUnits(expectedDebtWei, swapMeta.fromDecimals)) * swapMeta.fromPriceUsd;

  const totalCollateralUsd = collateralUsd + swapMeta.existingCollateralUsd;
  const totalDebtUsd = debtUsd + swapMeta.existingDebtUsd;
  const projectedLtv = totalDebtUsd / totalCollateralUsd;

  console.log(`[FlashLoan Executor] Projected LTV: ${(projectedLtv * 100).toFixed(2)}% (max: ${(swapMeta.maxBorrowLtv * 100).toFixed(2)}%)`);

  if (projectedLtv > swapMeta.maxBorrowLtv) {
    throw new Error(
      `[FlashLoan Executor] Projected LTV ${(projectedLtv * 100).toFixed(2)}% exceeds max ${(swapMeta.maxBorrowLtv * 100).toFixed(2)}%. Aborting.`
    );
  }
}

// Enums matching contract
export const FlashLoanProvider = {
  BALANCER: 0,
  MORPHO: 1
};

export const LendingProtocol = {
  AAVE: 0,
  MORPHO: 1,
  COMPOUND_V3: 2,
  EULER: 3,
  FLUID: 4,
};

export const SupplyProtocol = {
  MORPHO_VAULT: 0,
  AAVE: 1
};

/**
 * Contribution scenarios (legacy - kept for backwards compatibility)
 * New code should use debtContribution and collateralContribution directly
 */
export const ContributionScenario = {
  NONE: 'NONE',                    // No contribution (existing position)
  DEBT_TOKEN: 'DEBT_TOKEN',        // User has debt token, add before swap
  COLLATERAL_TOKEN: 'COLLATERAL_TOKEN'  // User has collateral token, add after swap
};

/**
 * Flash Loan Executor class
 *
 * Wraps contract interactions for leverage/deleverage operations
 */
export class FlashLoanExecutor {
  /**
   * @param {string} contractAddress - Deployed FlashLoanExecutor contract address
   * @param {import('ethers').Wallet} signingWallet - Wallet for signing transactions
   */
  constructor(contractAddress, signingWallet) {
    this.contractAddress = contractAddress;
    this.signingWallet = signingWallet;
    this.contract = new ethers.Contract(contractAddress, flashLoanExecutorAbi, signingWallet);
  }

  /** @returns {string} Contract address */
  get address() {
    return this.contractAddress;
  }

  /**
   * Simulate via staticCall and send TX, falling back to next-best quote on simulation failure.
   *
   * @param {Object} params
   * @param {Array} params.quotes - All quotes sorted by net value (from quoteResult.all)
   * @param {Function} params.buildArgs - (swapParams) => contract method args array
   * @param {number} params.flashLoanProvider - FlashLoanProvider enum
   * @param {string} params.methodBalancer - Contract method name for Balancer path
   * @param {string} params.methodMorpho - Contract method name for Morpho path
   * @param {Object} params.txOverrides - Gas fee overrides
   * @param {number|null} params.gasLimit - Fixed gas limit or null for estimation
   * @param {string} params.operation - Operation name for logging
   * @param {Object} params.swapMeta - Swap metadata for receipt parsing
   * @param {string} params.debtToken - Debt token address
   * @param {string} params.collateralToken - Collateral token address
   * @returns {Promise<{txHash, receipt, quote}>}
   */
  async _simulateAndSend({ quotes, buildArgs, flashLoanProvider, methodBalancer, methodMorpho, txOverrides, gasLimit, operation, swapMeta, debtToken, collateralToken, receiptOpts, lendingProtocol }) {
    if (!quotes || quotes.length === 0) {
      throw new Error(`[FlashLoan Executor] No quotes available for ${operation}`);
    }
    const isBalancer = flashLoanProvider === FlashLoanProvider.BALANCER;
    const methodName = isBalancer ? methodBalancer : methodMorpho;
    const contractMethod = this.contract[methodName];

    for (let i = 0; i < quotes.length; i++) {
      const quote = quotes[i];
      const swapParams = getContractSwapParams(quote);
      const args = buildArgs(swapParams);
      const label = `${quote.protocol}${i > 0 ? ` (fallback #${i})` : ''}`;

      // Skip simulation for:
      // - Odos: has server-side simulation via simulate: true
      // - Fluid + native ETH borrow: staticCall can't simulate msg.value flows in operate()
      //   (ERC20 borrow tokens like USDC work fine with simulation)
      const isFluidNativeEth = lendingProtocol === LendingProtocol.FLUID &&
        (debtToken.toLowerCase() === '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2' ||  // mainnet WETH
         debtToken.toLowerCase() === '0x4200000000000000000000000000000000000006' ||  // Base/OP WETH
         debtToken.toLowerCase() === '0x82af49447d8a07e3bd95bd0d56f35241523fbab1');   // Arbitrum WETH
      const skipSimulation = quote.protocol === 'Odos' || isFluidNativeEth || process.env.SKIP_SIMULATION === '1';

      if (!skipSimulation) {
        try {
          await contractMethod.staticCall(...args);
          logMilestone('SIMULATION_PASS', { adapter: quote.protocol, operation });
        } catch (simErr) {
          const isRpcError = simErr.code === 'SERVER_ERROR' || simErr.code === 'NETWORK_ERROR' || simErr.code === 'TIMEOUT';
          if (isRpcError) {
            console.warn(`[FlashLoan Executor] Simulation RPC error for ${label}, proceeding without validation: ${simErr.message}`);
          } else {
            const revertData = simErr.data ?? simErr.error?.data ?? simErr.info?.error?.data ?? '';
            const selector = typeof revertData === 'string' && revertData.length >= 10 ? revertData.slice(0, 10) : 'unknown';
            console.warn(`[FlashLoan Executor] Simulation failed for ${label}: ${selector} — ${simErr.shortMessage ?? simErr.message}${revertData && revertData.length > 10 ? ` (data: ${revertData.slice(0, 74)})` : ''}`);
            logMilestone('SIMULATION_FAIL', { adapter: quote.protocol, operation, revertSelector: selector });
            if (i < quotes.length - 1) {
              console.log(`[FlashLoan Executor] Trying next quote...`);
              continue;
            }
            throw new Error(`[FlashLoan Executor] All ${quotes.length} quotes failed simulation. Last: ${selector}`);
          }
        }
      }

      // Send TX with gas estimation fallback to next quote
      try {
        let effectiveGasLimit = gasLimit;
        if (!effectiveGasLimit) {
          const estimated = await contractMethod.estimateGas(...args);
          effectiveGasLimit = estimated * BigInt(100 + GAS_BUFFER_PERCENT) / 100n;
          console.log(`[FlashLoan Executor] Gas estimate: ${estimated}, with ${GAS_BUFFER_PERCENT}% buffer: ${effectiveGasLimit}`);
        } else {
          console.log(`[FlashLoan Executor] Using fixed gas limit: ${effectiveGasLimit}`);
        }

        console.log(`[FlashLoan Executor] Using ${label} for swap`);
        console.log(`  Expected output: ${quote.amountReturned}`);
        console.log(`  Min output: ${swapParams.minOutputAmount}`);
        logMilestone('ETHERS_TX_SENT', { operation, provider: isBalancer ? 'balancer' : 'morpho' });
        const tx = await contractMethod(...args, { ...txOverrides, gasLimit: effectiveGasLimit });

        console.log(`[FlashLoan Executor] Transaction sent: ${tx.hash}`);
        const receipt = await awaitTxWithLog(tx, { operation }, (r) =>
          parseSettledFromReceipt(r, { swapMeta, debtToken, collateralToken, ...receiptOpts }));
        logMilestone(`TX_CONFIRMED (block ${receipt.blockNumber})`);
        console.log(`[FlashLoan Executor] Transaction confirmed in block ${receipt.blockNumber}`);

        return { txHash: tx.hash, receipt, quote };
      } catch (sendErr) {
        // TX already mined but reverted — don't retry (gas already spent)
        if (sendErr.receipt) throw sendErr;
        // Pre-send failure (gas estimation, nonce, etc.) — try next quote
        if (i < quotes.length - 1) {
          console.warn(`[FlashLoan Executor] Send failed for ${label}: ${sendErr.shortMessage ?? sendErr.message}, trying next quote...`);
          continue;
        }
        throw sendErr;
      }
    }
  }

  /**
   * Execute leverage operation with dual contribution support
   *
   * @param {Object} params
   * @param {string} params.chain - Chain name
   * @param {number} params.flashLoanProvider - FlashLoanProvider enum value
   * @param {number} params.lendingProtocol - LendingProtocol enum value
   * @param {string} params.debtToken - Token to flash loan and borrow (debt token)
   * @param {string} params.collateralToken - Token to use as collateral
   * @param {string} params.flashLoanAmount - Amount to flash loan (wei string)
   * @param {string} [params.debtContribution='0'] - Debt token contribution (added before swap, wei string)
   * @param {string} [params.collateralContribution='0'] - Collateral token contribution (added after swap, wei string)
   * @param {Object} [params.contribution] - Legacy single contribution (for backwards compatibility)
   * @param {Object} [params.morphoMarketParams] - Morpho market params (if using Morpho)
   * @param {Object} [params.swapMeta] - Token metadata for quote optimization
   * @param {string[]} [params.protocols] - Specific aggregator protocols
   * @param {number} [params.slippage] - Override slippage
   * @param {string} [params.slippageMethod='adaptive'] - Slippage method: 'adaptive' or 'targetBps'
   * @param {number} [params.meanPrice=null] - Mean price for targetBps mode
   * @param {number} [params.executionSignalBpsDiff=null] - BPS adjustment from signal (positive=stricter, negative=looser)
   * @param {string} [params.thresholdMethod='bps'] - Signal threshold method: 'bps' or 'percentile'
   * @param {number} [params.signalBps=0] - Signal BPS for BPS threshold mode
   * @param {number} [params.signalThresholdPrice=null] - Signal threshold price for percentile mode
   * @param {string} [params.action=null] - Trading action for directional target (LONG_TOKEN0 or LONG_TOKEN1)
   * @param {boolean} [params.estimateGas=false] - Whether to estimate gas (true) or use fixed limits (false)
   * @returns {Promise<{txHash: string, receipt: Object}>}
   */
  async leverage({
    chain,
    flashLoanProvider,
    lendingProtocol,
    debtToken,
    collateralToken,
    flashLoanAmount,
    debtContribution = '0',
    collateralContribution = '0',
    contribution = null, // Legacy - for backwards compatibility
    morphoMarketParams = null,
    lendingExtraData = null, // Pre-encoded lending extra data (overrides morphoMarketParams encoding)
    swapMeta = {},
    protocols = null,
    slippage = null,
    slippageMethod = 'adaptive',
    meanPrice = null,
    executionSignalBpsDiff = null,
    thresholdMethod = 'bps',
    signalBps = 0,
    signalThresholdPrice = null,
    signal = null,
    action = null,
    estimateGas = false,
    gasFetchPromise = null,
  }) {
    // Validate Morpho requires market params (when lendingExtraData not pre-encoded)
    if (lendingProtocol === LendingProtocol.MORPHO && !morphoMarketParams && !lendingExtraData) {
      throw new Error('morphoMarketParams or lendingExtraData is required when using Morpho as lending protocol');
    }

    // Handle legacy contribution parameter for backwards compatibility
    let debtContribAmount = debtContribution;
    let collateralContribAmount = collateralContribution;
    if (contribution && contribution.amount && contribution.amount !== '0') {
      if (contribution.scenario === ContributionScenario.DEBT_TOKEN) {
        debtContribAmount = contribution.amount;
      } else if (contribution.scenario === ContributionScenario.COLLATERAL_TOKEN) {
        collateralContribAmount = contribution.amount;
      }
    }

    const LENDING_PROTOCOL_NAMES = { 0: 'Aave', 1: 'Morpho', 2: 'CompoundV3', 3: 'Euler', 4: 'Fluid' };
    console.log(`[FlashLoan Executor] Preparing leverage operation...`);
    console.log(`  Flash loan: ${ethers.formatEther(flashLoanAmount)} of ${debtToken}`);
    console.log(`  Collateral: ${collateralToken}`);
    console.log(`  Debt contribution: ${debtContribAmount !== '0' ? ethers.formatEther(debtContribAmount) : 'None'}`);
    console.log(`  Collateral contribution: ${collateralContribAmount !== '0' ? ethers.formatEther(collateralContribAmount) : 'None'}`);
    console.log(`  Flash provider: ${flashLoanProvider === FlashLoanProvider.BALANCER ? 'Balancer' : 'Morpho'}`);
    console.log(`  Lending protocol: ${LENDING_PROTOCOL_NAMES[lendingProtocol] ?? lendingProtocol}`);

    // Calculate total swap amount (flash loan + debt contribution)
    let swapAmount = flashLoanAmount;
    if (debtContribAmount !== '0') {
      swapAmount = (BigInt(flashLoanAmount) + BigInt(debtContribAmount)).toString();
      console.log(`  Total swap input: ${ethers.formatEther(swapAmount)} (flash loan + debt contribution)`);
    }

    // Get optimized swap quote
    logMilestone('QUOTE_FETCH_START', { operation: 'leverage' });
    const quoteResult = await getOptimizedQuote({
      chain,
      fromToken: debtToken,
      toToken: collateralToken,
      amount: swapAmount,
      recipient: this.contractAddress,
      protocols,
      slippage,
      provider: this.signingWallet.provider,
      meta: swapMeta,
      slippageMethod,
      meanPrice,
      executionSignalBpsDiff,
      thresholdMethod,
      signalBps,
      signalThresholdPrice,
      signal,
      action,
      pairIndex: swapMeta.pairIndex ?? null,
    });
    const ranking = quoteResult.all.map(q => q.protocol);
    logQuoteFetchComplete(ranking, quoteResult.pendingCount);

    // Post-quote LTV safety check: abort if projected LTV exceeds protocol max
    checkProjectedLtv({
      quoteAmountReturned: quoteResult.best.amountReturned,
      collateralContribWei: collateralContribAmount,
      flashLoanAmount,
      swapMeta,
    });

    // Use pre-encoded lendingExtraData if provided, otherwise fall back to Morpho encoding
    const encodedLendingExtraData = lendingExtraData
      ?? (lendingProtocol === LendingProtocol.MORPHO && morphoMarketParams
        ? encodeMorphoMarketParams(morphoMarketParams)
        : '0x');

    const gasLimit = getGasLimit('flashLoanLeverage', estimateGas);
    const txOverrides = await buildGasFeeOverrides(gasFetchPromise);

    return this._simulateAndSend({
      quotes: quoteResult.all,
      buildArgs: (swapParams) => [
        debtContribAmount, collateralContribAmount,
        debtToken, flashLoanAmount, collateralToken,
        swapParams.minOutputAmount, swapParams.swapTarget, swapParams.approvalTarget,
        swapParams.swapCalldata, lendingProtocol, encodedLendingExtraData,
      ],
      flashLoanProvider,
      methodBalancer: 'leverageWithBalancer',
      methodMorpho: 'leverageWithMorpho',
      txOverrides, gasLimit,
      operation: 'leverage', swapMeta, debtToken, collateralToken, lendingProtocol,
    });
  }

  /**
   * Deleverage contribution scenarios
   */
  static DeleverageContributionScenario = {
    NONE: 'NONE',                    // Scenario F: No contribution
    DEBT_TOKEN: 'DEBT_TOKEN',        // Scenario D: User has debt token, add after swap
    COLLATERAL_TOKEN: 'COLLATERAL_TOKEN'  // Scenario E: User has collateral token, add to swap input
  };

  /**
   * Execute deleverage operation
   *
   * @param {Object} params
   * @param {string} params.chain - Chain name
   * @param {number} params.flashLoanProvider - FlashLoanProvider enum value
   * @param {number} params.lendingProtocol - LendingProtocol enum value
   * @param {string} params.debtToken - Token to flash loan (debt token to repay)
   * @param {string} params.collateralToken - Token to withdraw
   * @param {string} params.flashLoanAmount - Amount to flash loan (debt to repay + buffer, wei string)
   * @param {string} [params.collateralAmount] - Amount of collateral to withdraw (default: max)
   * @param {string} [params.expectedCollateralAmount] - Expected collateral for quote (when using max withdrawal)
   * @param {boolean} [params.repayMaxDebt=true] - True to repay all debt using max semantics
   * @param {Object} [params.contribution] - User contribution config for deleverage
   * @param {string} [params.contribution.token] - Token address being contributed
   * @param {string} [params.contribution.amount] - Amount being contributed (wei string)
   * @param {string} [params.contribution.scenario] - DeleverageContributionScenario value
   * @param {Object} [params.morphoMarketParams] - Morpho market params (if using Morpho)
   * @param {string} [params.morphoBorrowShares] - Morpho borrow shares for max repay (required if repayMaxDebt + Morpho)
   * @param {Object} [params.swapMeta] - Token metadata for quote optimization
   * @param {string[]} [params.protocols] - Specific aggregator protocols
   * @param {number} [params.slippage] - Override slippage
   * @param {string} [params.slippageMethod='adaptive'] - Slippage method: 'adaptive' or 'targetBps'
   * @param {number} [params.meanPrice=null] - Mean price for targetBps mode
   * @param {number} [params.executionSignalBpsDiff=null] - BPS adjustment from signal (positive=stricter, negative=looser)
   * @param {string} [params.thresholdMethod='bps'] - Signal threshold method: 'bps' or 'percentile'
   * @param {number} [params.signalBps=0] - Signal BPS for BPS threshold mode
   * @param {number} [params.signalThresholdPrice=null] - Signal threshold price for percentile mode
   * @param {string} [params.action=null] - Trading action for directional target (CLOSE_LONG_TOKEN0 or CLOSE_LONG_TOKEN1)
   * @param {boolean} [params.estimateGas=false] - Whether to estimate gas (true) or use fixed limits (false)
   * @returns {Promise<{txHash: string, receipt: Object}>}
   */
  async deleverage({
    chain,
    flashLoanProvider,
    lendingProtocol,
    debtToken,
    collateralToken,
    flashLoanAmount,
    collateralAmount = ethers.MaxUint256.toString(),
    expectedCollateralAmount = null,
    repayMaxDebt = true,
    contribution = null,
    morphoMarketParams = null,
    morphoBorrowShares = null,
    lendingExtraData = null, // Pre-encoded lending extra data (overrides morphoMarketParams encoding)
    swapMeta = {},
    protocols = null,
    slippage = null,
    slippageMethod = 'adaptive',
    meanPrice = null,
    executionSignalBpsDiff = null,
    thresholdMethod = 'bps',
    signalBps = 0,
    signalThresholdPrice = null,
    signal = null,
    action = null,
    estimateGas = false,
    gasFetchPromise = null,
  }) {
    // Validate Morpho requires market params (when lendingExtraData not pre-encoded)
    if (lendingProtocol === LendingProtocol.MORPHO && !morphoMarketParams && !lendingExtraData) {
      throw new Error('morphoMarketParams or lendingExtraData is required when using Morpho as lending protocol');
    }

    // Validate Morpho repayMaxDebt requires borrowShares (when lendingExtraData not pre-encoded)
    if (lendingProtocol === LendingProtocol.MORPHO && repayMaxDebt && !morphoBorrowShares && !lendingExtraData) {
      throw new Error('morphoBorrowShares or lendingExtraData is required when using repayMaxDebt with Morpho lending protocol');
    }

    // Parse contribution
    const contributionToken = contribution?.token || ethers.ZeroAddress;
    const contributionAmount = contribution?.amount || '0';
    const scenario = contribution?.scenario || FlashLoanExecutor.DeleverageContributionScenario.NONE;
    const addContributionAfterSwap = scenario === FlashLoanExecutor.DeleverageContributionScenario.DEBT_TOKEN;

    const LENDING_PROTOCOL_NAMES = { 0: 'Aave', 1: 'Morpho', 2: 'CompoundV3', 3: 'Euler', 4: 'Fluid' };
    console.log(`[FlashLoan Executor] Preparing deleverage operation...`);
    console.log(`  Flash loan: ${ethers.formatEther(flashLoanAmount)} of ${debtToken}`);
    console.log(`  Collateral to withdraw: ${collateralAmount === ethers.MaxUint256.toString() ? 'MAX' : ethers.formatEther(collateralAmount)} ${collateralToken}`);
    console.log(`  Repay max debt: ${repayMaxDebt}`);
    console.log(`  Contribution: ${contributionAmount !== '0' ? ethers.formatEther(contributionAmount) + ' (' + scenario + ')' : 'None'}`);
    console.log(`  Flash provider: ${flashLoanProvider === FlashLoanProvider.BALANCER ? 'Balancer' : 'Morpho'}`);
    console.log(`  Lending protocol: ${LENDING_PROTOCOL_NAMES[lendingProtocol] ?? lendingProtocol}`);

    // Calculate swap input (collateral + contribution if scenario E)
    // Use expectedCollateralAmount when provided (for MAX withdrawals), else actual amount
    let swapInputEstimate;
    if (collateralAmount === ethers.MaxUint256.toString()) {
      if (expectedCollateralAmount) {
        swapInputEstimate = expectedCollateralAmount;
        // Fluid vaults round max withdrawal down by 1 wei vs the resolver's reported supply.
        // Resolver: (rawShares * exchangePrice) / 1e12, vault: same - 1.
        if (lendingProtocol === LendingProtocol.FLUID) {
          swapInputEstimate = (BigInt(swapInputEstimate) - 1n).toString();
        }
      } else {
        console.warn(`[FlashLoan Executor] WARNING: Using flashLoanAmount as swap estimate - provide expectedCollateralAmount for accurate quotes`);
        swapInputEstimate = flashLoanAmount;
      }
    } else {
      swapInputEstimate = collateralAmount;
    }

    if (!addContributionAfterSwap && contributionAmount !== '0') {
      // Scenario E: contribution adds to swap input
      swapInputEstimate = (BigInt(swapInputEstimate) + BigInt(contributionAmount)).toString();
      console.log(`  Total swap input: ${ethers.formatEther(swapInputEstimate)} (collateral + contribution)`);
    }

    // Get optimized swap quote (collateral → debt token)
    logMilestone('QUOTE_FETCH_START', { operation: 'deleverage' });
    const quoteResult = await getOptimizedQuote({
      chain,
      fromToken: collateralToken,
      toToken: debtToken,
      amount: swapInputEstimate,
      recipient: this.contractAddress,
      protocols,
      slippage,
      provider: this.signingWallet.provider,
      meta: swapMeta,
      slippageMethod,
      meanPrice,
      executionSignalBpsDiff,
      thresholdMethod,
      signalBps,
      signalThresholdPrice,
      signal,
      action,
      pairIndex: swapMeta.pairIndex ?? null,
    });
    const ranking = quoteResult.all.map(q => q.protocol);
    logQuoteFetchComplete(ranking, quoteResult.pendingCount);

    // Use pre-encoded lendingExtraData if provided, otherwise fall back to Morpho encoding
    let encodedLendingExtraData;
    if (lendingExtraData) {
      encodedLendingExtraData = lendingExtraData;
    } else if (lendingProtocol === LendingProtocol.MORPHO && morphoMarketParams) {
      if (repayMaxDebt && morphoBorrowShares) {
        const abiCoder = ethers.AbiCoder.defaultAbiCoder();
        encodedLendingExtraData = abiCoder.encode(
          ['tuple(address,address,address,address,uint256)', 'uint256'],
          [[
            morphoMarketParams.loanToken,
            morphoMarketParams.collateralToken,
            morphoMarketParams.oracle,
            morphoMarketParams.irm,
            morphoMarketParams.lltv
          ], morphoBorrowShares]
        );
      } else {
        encodedLendingExtraData = encodeMorphoMarketParams(morphoMarketParams);
      }
    } else {
      encodedLendingExtraData = '0x';
    }

    const gasLimit = getGasLimit('flashLoanDeleverage', estimateGas);
    const txOverrides = await buildGasFeeOverrides(gasFetchPromise);

    return this._simulateAndSend({
      quotes: quoteResult.all,
      buildArgs: (swapParams) => [
        debtToken, flashLoanAmount, collateralToken, collateralAmount,
        swapParams.minOutputAmount, swapParams.swapTarget, swapParams.approvalTarget,
        swapParams.swapCalldata, lendingProtocol, repayMaxDebt,
        contributionToken, contributionAmount, addContributionAfterSwap,
        encodedLendingExtraData,
      ],
      flashLoanProvider,
      methodBalancer: 'deleverageWithBalancer',
      methodMorpho: 'deleverageWithMorpho',
      txOverrides, gasLimit,
      operation: 'deleverage', swapMeta, debtToken, collateralToken, lendingProtocol,
      receiptOpts: {
        debtContribution: addContributionAfterSwap ? contributionAmount : '0',
        collateralContribution: !addContributionAfterSwap ? contributionAmount : '0',
      },
    });
  }

  /**
   * Execute combined withdraw from supply + leverage operation (atomic)
   *
   * Withdraws from supply position (Morpho vault or Aave) and uses the proceeds
   * as contribution for the leverage operation, all in a single transaction.
   *
   * @param {Object} params
   * @param {string} params.chain - Chain name
   * @param {number} params.flashLoanProvider - FlashLoanProvider enum value
   * @param {number} params.lendingProtocol - LendingProtocol enum value for leverage position
   * @param {number} params.supplyProtocol - SupplyProtocol enum value (MORPHO_VAULT or AAVE)
   * @param {string} params.supplyAddress - Vault address (Morpho) or underlying asset address (Aave)
   * @param {string} params.debtToken - Token to flash loan and borrow (debt token)
   * @param {string} params.collateralToken - Token to use as collateral
   * @param {string} params.flashLoanAmount - Amount to flash loan (wei string)
   * @param {string} [params.expectedWithdrawAmount='0'] - Expected amount to withdraw from supply (wei string)
   * @param {boolean} [params.supplyIsDebtContribution=true] - True if withdrawn supply is debt token (adds to swap input)
   * @param {string} [params.walletDebtContribution='0'] - Additional debt token contribution from wallet (wei string)
   * @param {string} [params.walletCollateralContribution='0'] - Additional collateral token contribution from wallet (wei string)
   * @param {Object} [params.morphoMarketParams] - Morpho market params (if using Morpho for leverage)
   * @param {Object} [params.swapMeta] - Token metadata for quote optimization
   * @param {string[]} [params.protocols] - Specific aggregator protocols
   * @param {number} [params.slippage] - Override slippage
   * @param {string} [params.slippageMethod='adaptive'] - Slippage method
   * @param {number} [params.meanPrice=null] - Mean price for targetBps mode
   * @param {number} [params.executionSignalBpsDiff=null] - BPS adjustment from signal
   * @param {string} [params.thresholdMethod='bps'] - Signal threshold method
   * @param {number} [params.signalBps=0] - Signal BPS for BPS threshold mode
   * @param {number} [params.signalThresholdPrice=null] - Signal threshold price
   * @param {string} [params.action=null] - Trading action
   * @param {boolean} [params.estimateGas=false] - Whether to estimate gas
   * @returns {Promise<{txHash: string, receipt: Object}>}
   */
  async withdrawAndLeverage({
    chain,
    flashLoanProvider,
    lendingProtocol,
    supplyProtocol,
    supplyAddress,
    debtToken,
    collateralToken,
    flashLoanAmount,
    expectedWithdrawAmount = '0',
    supplyIsDebtContribution = true,
    walletDebtContribution = '0',
    walletCollateralContribution = '0',
    morphoMarketParams = null,
    lendingExtraData = null, // Pre-encoded lending extra data (overrides morphoMarketParams encoding)
    swapMeta = {},
    protocols = null,
    slippage = null,
    slippageMethod = 'adaptive',
    meanPrice = null,
    executionSignalBpsDiff = null,
    thresholdMethod = 'bps',
    signalBps = 0,
    signalThresholdPrice = null,
    signal = null,
    action = null,
    estimateGas = false,
    gasFetchPromise = null,
  }) {
    // Validate Morpho requires market params (when lendingExtraData not pre-encoded)
    if (lendingProtocol === LendingProtocol.MORPHO && !morphoMarketParams && !lendingExtraData) {
      throw new Error('morphoMarketParams or lendingExtraData is required when using Morpho as lending protocol');
    }

    const LENDING_PROTOCOL_NAMES = { 0: 'Aave', 1: 'Morpho', 2: 'CompoundV3', 3: 'Euler', 4: 'Fluid' };
    console.log(`[FlashLoan Executor] Preparing withdrawAndLeverage operation...`);
    console.log(`  Supply protocol: ${supplyProtocol === SupplyProtocol.MORPHO_VAULT ? 'Morpho Vault' : 'Aave'}`);
    console.log(`  Supply address: ${supplyAddress}`);
    console.log(`  Expected withdraw: ${ethers.formatEther(expectedWithdrawAmount)} (${supplyIsDebtContribution ? 'debt contribution' : 'collateral contribution'})`);
    console.log(`  Flash loan: ${ethers.formatEther(flashLoanAmount)} of ${debtToken}`);
    console.log(`  Collateral: ${collateralToken}`);
    if (walletDebtContribution !== '0') {
      console.log(`  Wallet debt contribution: ${ethers.formatEther(walletDebtContribution)}`);
    }
    if (walletCollateralContribution !== '0') {
      console.log(`  Wallet collateral contribution: ${ethers.formatEther(walletCollateralContribution)}`);
    }
    console.log(`  Flash provider: ${flashLoanProvider === FlashLoanProvider.BALANCER ? 'Balancer' : 'Morpho'}`);
    console.log(`  Lending protocol: ${LENDING_PROTOCOL_NAMES[lendingProtocol] ?? lendingProtocol}`);

    // Get optimized swap quote
    // The actual swap amount includes:
    // - Flash loan amount (always)
    // - Withdrawn supply (if it's the debt token)
    // - Wallet debt contribution (always added to swap input)
    let swapAmount = BigInt(flashLoanAmount);
    if (supplyIsDebtContribution && expectedWithdrawAmount !== '0') {
      swapAmount += BigInt(expectedWithdrawAmount);
    }
    if (walletDebtContribution !== '0') {
      swapAmount += BigInt(walletDebtContribution);
    }
    swapAmount = swapAmount.toString();
    if (swapAmount !== flashLoanAmount) {
      console.log(`[FlashLoan Executor] Total swap amount: ${ethers.formatEther(swapAmount)}`);
    }

    logMilestone('QUOTE_FETCH_START', { operation: 'withdrawAndLeverage' });
    const quoteResult = await getOptimizedQuote({
      chain,
      fromToken: debtToken,
      toToken: collateralToken,
      amount: swapAmount,
      recipient: this.contractAddress,
      protocols,
      slippage,
      provider: this.signingWallet.provider,
      meta: swapMeta,
      slippageMethod,
      meanPrice,
      executionSignalBpsDiff,
      thresholdMethod,
      signalBps,
      signalThresholdPrice,
      signal,
      action,
      pairIndex: swapMeta.pairIndex ?? null,
    });
    const ranking = quoteResult.all.map(q => q.protocol);
    logQuoteFetchComplete(ranking, quoteResult.pendingCount);

    const swapParams = getContractSwapParams(quoteResult.best);
    console.log(`[FlashLoan Executor] Using ${quoteResult.best.protocol} for swap`);
    console.log(`  Expected output: ${quoteResult.best.amountReturned}`);
    console.log(`  Min output: ${swapParams.minOutputAmount}`);

    // Post-quote LTV safety check: abort if projected LTV exceeds protocol max
    {
      let collateralContribWei = BigInt(walletCollateralContribution);
      if (!supplyIsDebtContribution && expectedWithdrawAmount !== '0') {
        collateralContribWei += BigInt(expectedWithdrawAmount);
      }
      checkProjectedLtv({
        quoteAmountReturned: quoteResult.best.amountReturned,
        collateralContribWei: collateralContribWei.toString(),
        flashLoanAmount,
        swapMeta,
      });
    }

    // Validate slippage configuration
    if (BigInt(swapParams.minOutputAmount) > BigInt(quoteResult.best.amountReturned)) {
      throw new Error(
        `[FlashLoan Executor] Invalid slippage config: minOutputAmount (${swapParams.minOutputAmount}) > expected (${quoteResult.best.amountReturned})`
      );
    }

    // Use pre-encoded lendingExtraData if provided, otherwise fall back to Morpho encoding
    const encodedLendingExtraData = lendingExtraData
      ?? (lendingProtocol === LendingProtocol.MORPHO && morphoMarketParams
        ? encodeMorphoMarketParams(morphoMarketParams)
        : '0x');

    const gasLimit = getGasLimit('flashLoanWithdrawAndLeverage', estimateGas);
    const txOverrides = await buildGasFeeOverrides(gasFetchPromise);

    return this._simulateAndSend({
      quotes: quoteResult.all,
      buildArgs: (swapParams) => [
        supplyProtocol, supplyAddress, walletDebtContribution, walletCollateralContribution,
        debtToken, flashLoanAmount, collateralToken,
        swapParams.minOutputAmount, swapParams.swapTarget, swapParams.approvalTarget,
        swapParams.swapCalldata, lendingProtocol, encodedLendingExtraData,
      ],
      flashLoanProvider,
      methodBalancer: 'withdrawAndLeverageWithBalancer',
      methodMorpho: 'withdrawAndLeverageWithMorpho',
      txOverrides, gasLimit,
      operation: 'withdrawAndLeverage', swapMeta, debtToken, collateralToken, lendingProtocol,
    });
  }

  /**
   * Execute combined deleverage + supply operation (atomic)
   *
   * Deleverages position and deposits the excess to supply position (Morpho vault or Aave),
   * all in a single transaction.
   *
   * @param {Object} params
   * @param {string} params.chain - Chain name
   * @param {number} params.flashLoanProvider - FlashLoanProvider enum value
   * @param {number} params.lendingProtocol - LendingProtocol enum value for leveraged position
   * @param {number} params.supplyProtocol - SupplyProtocol enum value (MORPHO_VAULT or AAVE)
   * @param {string} params.supplyAddress - Vault address (Morpho) or underlying asset address (Aave)
   * @param {string} params.debtToken - Token to flash loan (debt token to repay)
   * @param {string} params.collateralToken - Token to withdraw
   * @param {string} params.flashLoanAmount - Amount to flash loan (wei string)
   * @param {string} [params.collateralAmount] - Amount of collateral to withdraw (default: max)
   * @param {string} [params.expectedCollateralAmount] - Expected collateral for quote
   * @param {boolean} [params.repayMaxDebt=true] - True to repay all debt
   * @param {Object} [params.morphoMarketParams] - Morpho market params (if using Morpho for leverage)
   * @param {string} [params.morphoBorrowShares] - Morpho borrow shares for max repay
   * @param {Object} [params.swapMeta] - Token metadata for quote optimization
   * @param {string[]} [params.protocols] - Specific aggregator protocols
   * @param {number} [params.slippage] - Override slippage
   * @param {string} [params.slippageMethod='adaptive'] - Slippage method
   * @param {number} [params.meanPrice=null] - Mean price for targetBps mode
   * @param {number} [params.executionSignalBpsDiff=null] - BPS adjustment from signal
   * @param {string} [params.thresholdMethod='bps'] - Signal threshold method
   * @param {number} [params.signalBps=0] - Signal BPS for BPS threshold mode
   * @param {number} [params.signalThresholdPrice=null] - Signal threshold price
   * @param {string} [params.action=null] - Trading action
   * @param {boolean} [params.estimateGas=false] - Whether to estimate gas
   * @returns {Promise<{txHash: string, receipt: Object}>}
   */
  async deleverageAndSupply({
    chain,
    flashLoanProvider,
    lendingProtocol,
    supplyProtocol,
    supplyAddress,
    debtToken,
    collateralToken,
    flashLoanAmount,
    collateralAmount = ethers.MaxUint256.toString(),
    expectedCollateralAmount = null,
    repayMaxDebt = true,
    morphoMarketParams = null,
    morphoBorrowShares = null,
    lendingExtraData = null, // Pre-encoded lending extra data (overrides morphoMarketParams encoding)
    swapMeta = {},
    protocols = null,
    slippage = null,
    slippageMethod = 'adaptive',
    meanPrice = null,
    executionSignalBpsDiff = null,
    thresholdMethod = 'bps',
    signalBps = 0,
    signalThresholdPrice = null,
    signal = null,
    action = null,
    estimateGas = false,
    gasFetchPromise = null,
  }) {
    // Validate Morpho requires market params (when lendingExtraData not pre-encoded)
    if (lendingProtocol === LendingProtocol.MORPHO && !morphoMarketParams && !lendingExtraData) {
      throw new Error('morphoMarketParams or lendingExtraData is required when using Morpho as lending protocol');
    }

    // Validate Morpho repayMaxDebt requires borrowShares (when lendingExtraData not pre-encoded)
    if (lendingProtocol === LendingProtocol.MORPHO && repayMaxDebt && !morphoBorrowShares && !lendingExtraData) {
      throw new Error('morphoBorrowShares or lendingExtraData is required when using repayMaxDebt with Morpho lending protocol');
    }

    const LENDING_PROTOCOL_NAMES = { 0: 'Aave', 1: 'Morpho', 2: 'CompoundV3', 3: 'Euler', 4: 'Fluid' };
    console.log(`[FlashLoan Executor] Preparing deleverageAndSupply operation...`);
    console.log(`  Supply protocol: ${supplyProtocol === SupplyProtocol.MORPHO_VAULT ? 'Morpho Vault' : 'Aave'}`);
    console.log(`  Supply address: ${supplyAddress}`);
    console.log(`  Flash loan: ${ethers.formatEther(flashLoanAmount)} of ${debtToken}`);
    console.log(`  Collateral to withdraw: ${collateralAmount === ethers.MaxUint256.toString() ? 'MAX' : ethers.formatEther(collateralAmount)} ${collateralToken}`);
    console.log(`  Repay max debt: ${repayMaxDebt}`);
    console.log(`  Flash provider: ${flashLoanProvider === FlashLoanProvider.BALANCER ? 'Balancer' : 'Morpho'}`);
    console.log(`  Lending protocol: ${LENDING_PROTOCOL_NAMES[lendingProtocol] ?? lendingProtocol}`);

    // Calculate swap input estimate
    let swapInputEstimate;
    if (collateralAmount === ethers.MaxUint256.toString()) {
      if (expectedCollateralAmount) {
        swapInputEstimate = expectedCollateralAmount;
        // Fluid vaults round max withdrawal down by 1 wei vs the resolver's reported supply.
        // Resolver: (rawShares * exchangePrice) / 1e12, vault: same - 1.
        if (lendingProtocol === LendingProtocol.FLUID) {
          swapInputEstimate = (BigInt(swapInputEstimate) - 1n).toString();
        }
      } else {
        console.warn(`[FlashLoan Executor] WARNING: Using flashLoanAmount as swap estimate - provide expectedCollateralAmount for accurate quotes`);
        swapInputEstimate = flashLoanAmount;
      }
    } else {
      swapInputEstimate = collateralAmount;
    }

    // Get optimized swap quote (collateral → debt token)
    logMilestone('QUOTE_FETCH_START', { operation: 'deleverageAndSupply' });
    const quoteResult = await getOptimizedQuote({
      chain,
      fromToken: collateralToken,
      toToken: debtToken,
      amount: swapInputEstimate,
      recipient: this.contractAddress,
      protocols,
      slippage,
      provider: this.signingWallet.provider,
      meta: swapMeta,
      slippageMethod,
      meanPrice,
      executionSignalBpsDiff,
      thresholdMethod,
      signalBps,
      signalThresholdPrice,
      signal,
      action,
      pairIndex: swapMeta.pairIndex ?? null,
    });
    const ranking = quoteResult.all.map(q => q.protocol);
    logQuoteFetchComplete(ranking, quoteResult.pendingCount);

    // Use pre-encoded lendingExtraData if provided, otherwise fall back to Morpho encoding
    let encodedLendingExtraData;
    if (lendingExtraData) {
      encodedLendingExtraData = lendingExtraData;
    } else if (lendingProtocol === LendingProtocol.MORPHO && morphoMarketParams) {
      if (repayMaxDebt && morphoBorrowShares) {
        const abiCoder = ethers.AbiCoder.defaultAbiCoder();
        encodedLendingExtraData = abiCoder.encode(
          ['tuple(address,address,address,address,uint256)', 'uint256'],
          [[
            morphoMarketParams.loanToken,
            morphoMarketParams.collateralToken,
            morphoMarketParams.oracle,
            morphoMarketParams.irm,
            morphoMarketParams.lltv
          ], morphoBorrowShares]
        );
      } else {
        encodedLendingExtraData = encodeMorphoMarketParams(morphoMarketParams);
      }
    } else {
      encodedLendingExtraData = '0x';
    }

    const gasLimit = getGasLimit('flashLoanDeleverageAndSupply', estimateGas);
    const txOverrides = await buildGasFeeOverrides(gasFetchPromise);

    return this._simulateAndSend({
      quotes: quoteResult.all,
      buildArgs: (swapParams) => [
        supplyProtocol, supplyAddress,
        debtToken, flashLoanAmount, collateralToken, collateralAmount,
        swapParams.minOutputAmount, swapParams.swapTarget, swapParams.approvalTarget,
        swapParams.swapCalldata, lendingProtocol, repayMaxDebt,
        encodedLendingExtraData,
      ],
      flashLoanProvider,
      methodBalancer: 'deleverageAndSupplyWithBalancer',
      methodMorpho: 'deleverageAndSupplyWithMorpho',
      txOverrides, gasLimit,
      operation: 'deleverageAndSupply', swapMeta, debtToken, collateralToken, lendingProtocol,
    });
  }

  /**
   * Get contract info
   */
  async getInfo() {
    const [owner, balancerVault, aavePool, morphoBlue] = await Promise.all([
      this.contract.owner(),
      this.contract.balancerVault(),
      this.contract.aavePool(),
      this.contract.morphoBlue()
    ]);

    return {
      address: this.contractAddress,
      owner,
      balancerVault,
      aavePool,
      morphoBlue
    };
  }

  /**
   * Rescue tokens from contract (admin function)
   */
  async rescueTokens(tokenAddress, amount) {
    const tx = await this.contract.rescueTokens(tokenAddress, amount);
    return tx.wait();
  }
}

/**
 * Simulate a flash loan leverage operation without executing
 *
 * Useful for testing quote flow and estimating outcomes
 *
 * @param {Object} params - Same as FlashLoanExecutor.leverage
 * @returns {Promise<Object>} Simulation result with quotes and estimated outcomes
 */
export async function simulateLeverage({
  chain,
  flashLoanProvider,
  lendingProtocol,
  debtToken,
  collateralToken,
  flashLoanAmount,
  borrowAmount = null,
  contribution = null,
  contractAddress,
  provider,
  swapMeta = {},
  protocols = null,
  slippage = null
}) {
  console.log(`[FlashLoan Simulate] Simulating leverage operation...`);

  const actualBorrowAmount = borrowAmount || flashLoanAmount;
  const contributionAmount = contribution?.amount || '0';
  const scenario = contribution?.scenario || ContributionScenario.NONE;
  const addContributionBeforeSwap = scenario === ContributionScenario.DEBT_TOKEN;

  // Calculate swap amount
  let swapAmount = flashLoanAmount;
  if (addContributionBeforeSwap && contributionAmount !== '0') {
    swapAmount = (BigInt(flashLoanAmount) + BigInt(contributionAmount)).toString();
  }

  // Get optimized quote
  const quoteResult = await getOptimizedQuote({
    chain,
    fromToken: debtToken,
    toToken: collateralToken,
    amount: swapAmount,
    recipient: contractAddress,
    protocols,
    slippage,
    provider,
    meta: swapMeta,
    pairIndex: swapMeta?.pairIndex ?? null,
  });

  const swapParams = getContractSwapParams(quoteResult.best);

  // Calculate expected collateral deposit
  let expectedCollateralDeposit = BigInt(quoteResult.best.amountReturned);
  if (!addContributionBeforeSwap && contributionAmount !== '0') {
    expectedCollateralDeposit += BigInt(contributionAmount);
  }

  return {
    operation: 'LEVERAGE',
    flashLoanProvider: flashLoanProvider === FlashLoanProvider.BALANCER ? 'Balancer' : 'Morpho',
    lendingProtocol: lendingProtocol === LendingProtocol.AAVE ? 'Aave' : 'Morpho',
    flashLoanAmount,
    borrowAmount: actualBorrowAmount,
    debtToken,
    collateralToken,
    contribution: {
      token: contribution?.token || null,
      amount: contributionAmount,
      scenario,
      addBeforeSwap: addContributionBeforeSwap
    },
    swap: {
      inputAmount: swapAmount,
      protocol: quoteResult.best.protocol,
      expectedOutput: quoteResult.best.amountReturned,
      minOutput: swapParams.minOutputAmount,
      slippage: quoteResult.best.slippage
    },
    expectedOutcome: {
      collateralDeposited: expectedCollateralDeposit.toString(),
      debtCreated: actualBorrowAmount
    },
    contractParams: {
      contributionToken: contribution?.token || ethers.ZeroAddress,
      contributionAmount,
      addContributionBeforeSwap,
      flashLoanToken: debtToken,
      flashLoanAmount,
      collateralToken,
      minSwapOutput: swapParams.minOutputAmount,
      swapTarget: swapParams.swapTarget,
      borrowAmount: actualBorrowAmount,
      lendingProtocol
    }
  };
}
