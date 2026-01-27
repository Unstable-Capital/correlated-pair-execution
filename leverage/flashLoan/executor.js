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
import { logMilestone } from '../../services/logger.js';

// Gas buffer percentage (50% extra to account for flash loan complexity and varying swap routes)
// Only used when gas estimation is enabled
const GAS_BUFFER_PERCENT = 50;

// Enums matching contract
export const FlashLoanProvider = {
  BALANCER: 0,
  MORPHO: 1
};

export const LendingProtocol = {
  AAVE: 0,
  MORPHO: 1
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
    // Validate Morpho requires market params
    if (lendingProtocol === LendingProtocol.MORPHO && !morphoMarketParams) {
      throw new Error('morphoMarketParams is required when using Morpho as lending protocol');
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

    console.log(`[FlashLoan Executor] Preparing leverage operation...`);
    console.log(`  Flash loan: ${ethers.formatEther(flashLoanAmount)} of ${debtToken}`);
    console.log(`  Collateral: ${collateralToken}`);
    console.log(`  Debt contribution: ${debtContribAmount !== '0' ? ethers.formatEther(debtContribAmount) : 'None'}`);
    console.log(`  Collateral contribution: ${collateralContribAmount !== '0' ? ethers.formatEther(collateralContribAmount) : 'None'}`);
    console.log(`  Flash provider: ${flashLoanProvider === FlashLoanProvider.BALANCER ? 'Balancer' : 'Morpho'}`);
    console.log(`  Lending protocol: ${lendingProtocol === LendingProtocol.AAVE ? 'Aave' : 'Morpho'}`);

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
    });
    logMilestone('QUOTE_FETCH_COMPLETE', { protocol: quoteResult.best.protocol });

    const swapParams = getContractSwapParams(quoteResult.best);
    console.log(`[FlashLoan Executor] Using ${quoteResult.best.protocol} for swap`);
    console.log(`  Expected output: ${quoteResult.best.amountReturned}`);
    console.log(`  Min output: ${swapParams.minOutputAmount}`);
    console.log(`  Swap target: ${swapParams.swapTarget}`);
    console.log(`  Approval target: ${swapParams.approvalTarget}`);

    // Validate slippage configuration: minOutput should not exceed expected output
    if (BigInt(swapParams.minOutputAmount) > BigInt(quoteResult.best.amountReturned)) {
      throw new Error(
        `[FlashLoan Executor] Invalid slippage config: minOutputAmount (${swapParams.minOutputAmount}) > expected (${quoteResult.best.amountReturned})`
      );
    }

    // Note: Token approvals to executor are handled at startup by preApproveFlashLoan()
    // If contributions are used without pre-approval, the tx will fail on-chain

    // Encode lending extra data
    const lendingExtraData = lendingProtocol === LendingProtocol.MORPHO && morphoMarketParams
      ? encodeMorphoMarketParams(morphoMarketParams)
      : '0x';

    // Execute transaction with new dual contribution parameters
    let tx;
    const leverageArgs = [
      debtContribAmount,
      collateralContribAmount,
      debtToken,
      flashLoanAmount,
      collateralToken,
      swapParams.minOutputAmount,
      swapParams.swapTarget,
      swapParams.approvalTarget,
      swapParams.swapCalldata,
      lendingProtocol,
      lendingExtraData,
    ];

    // Determine gas limit: use fixed limit or estimate
    let gasLimit = getGasLimit('flashLoanLeverage', estimateGas);

    // Build transaction overrides with pre-fetched gas data (if available)
    // This avoids redundant eth_gasPrice/eth_maxPriorityFeePerGas RPC calls
    const txOverrides = {};
    if (gasFetchPromise) {
      const feeData = await gasFetchPromise;
      if (feeData.maxFeePerGas) {
        txOverrides.maxFeePerGas = feeData.maxFeePerGas;
        txOverrides.maxPriorityFeePerGas = feeData.maxPriorityFeePerGas;
      } else if (feeData.gasPrice) {
        txOverrides.gasPrice = feeData.gasPrice;
      }
    }

    if (flashLoanProvider === FlashLoanProvider.BALANCER) {
      if (!gasLimit) {
        // Estimate gas and apply buffer
        const estimated = await this.contract.leverageWithBalancer.estimateGas(...leverageArgs);
        gasLimit = estimated * BigInt(100 + GAS_BUFFER_PERCENT) / 100n;
        console.log(`[FlashLoan Executor] Gas estimate: ${estimated}, with ${GAS_BUFFER_PERCENT}% buffer: ${gasLimit}`);
      } else {
        console.log(`[FlashLoan Executor] Using fixed gas limit: ${gasLimit}`);
      }

      logMilestone('ETHERS_TX_SENT', { operation: 'leverage', provider: 'balancer' });
      tx = await this.contract.leverageWithBalancer(...leverageArgs, { ...txOverrides, gasLimit });
    } else {
      if (!gasLimit) {
        // Estimate gas and apply buffer
        const estimated = await this.contract.leverageWithMorpho.estimateGas(...leverageArgs);
        gasLimit = estimated * BigInt(100 + GAS_BUFFER_PERCENT) / 100n;
        console.log(`[FlashLoan Executor] Gas estimate: ${estimated}, with ${GAS_BUFFER_PERCENT}% buffer: ${gasLimit}`);
      } else {
        console.log(`[FlashLoan Executor] Using fixed gas limit: ${gasLimit}`);
      }

      logMilestone('ETHERS_TX_SENT', { operation: 'leverage', provider: 'morpho' });
      tx = await this.contract.leverageWithMorpho(...leverageArgs, { ...txOverrides, gasLimit });
    }

    console.log(`[FlashLoan Executor] Transaction sent: ${tx.hash}`);
    const receipt = await tx.wait();
    console.log(`[FlashLoan Executor] Transaction confirmed in block ${receipt.blockNumber}`);

    return { txHash: tx.hash, receipt };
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
    // Validate Morpho requires market params
    if (lendingProtocol === LendingProtocol.MORPHO && !morphoMarketParams) {
      throw new Error('morphoMarketParams is required when using Morpho as lending protocol');
    }

    // Validate Morpho repayMaxDebt requires borrowShares
    if (lendingProtocol === LendingProtocol.MORPHO && repayMaxDebt && !morphoBorrowShares) {
      throw new Error('morphoBorrowShares is required when using repayMaxDebt with Morpho lending protocol');
    }

    // Parse contribution
    const contributionToken = contribution?.token || ethers.ZeroAddress;
    const contributionAmount = contribution?.amount || '0';
    const scenario = contribution?.scenario || FlashLoanExecutor.DeleverageContributionScenario.NONE;
    const addContributionAfterSwap = scenario === FlashLoanExecutor.DeleverageContributionScenario.DEBT_TOKEN;

    console.log(`[FlashLoan Executor] Preparing deleverage operation...`);
    console.log(`  Flash loan: ${ethers.formatEther(flashLoanAmount)} of ${debtToken}`);
    console.log(`  Collateral to withdraw: ${collateralAmount === ethers.MaxUint256.toString() ? 'MAX' : ethers.formatEther(collateralAmount)} ${collateralToken}`);
    console.log(`  Repay max debt: ${repayMaxDebt}`);
    console.log(`  Contribution: ${contributionAmount !== '0' ? ethers.formatEther(contributionAmount) + ' (' + scenario + ')' : 'None'}`);
    console.log(`  Flash provider: ${flashLoanProvider === FlashLoanProvider.BALANCER ? 'Balancer' : 'Morpho'}`);
    console.log(`  Lending protocol: ${lendingProtocol === LendingProtocol.AAVE ? 'Aave' : 'Morpho'}`);

    // Calculate swap input (collateral + contribution if scenario E)
    // Use expectedCollateralAmount when provided (for MAX withdrawals), else actual amount
    let swapInputEstimate;
    if (collateralAmount === ethers.MaxUint256.toString()) {
      if (expectedCollateralAmount) {
        swapInputEstimate = expectedCollateralAmount;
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
    });
    logMilestone('QUOTE_FETCH_COMPLETE', { protocol: quoteResult.best.protocol });

    const swapParams = getContractSwapParams(quoteResult.best);
    console.log(`[FlashLoan Executor] Using ${quoteResult.best.protocol} for swap`);
    console.log(`  Expected output: ${quoteResult.best.amountReturned}`);
    console.log(`  Min output: ${swapParams.minOutputAmount}`);

    // Validate slippage configuration: minOutput should not exceed expected output
    if (BigInt(swapParams.minOutputAmount) > BigInt(quoteResult.best.amountReturned)) {
      throw new Error(
        `[FlashLoan Executor] Invalid slippage config: minOutputAmount (${swapParams.minOutputAmount}) > expected (${quoteResult.best.amountReturned})`
      );
    }

    // Note: Token approvals to executor are handled at startup by preApproveFlashLoan()
    // If contributions are used without pre-approval, the tx will fail on-chain

    // Encode lending extra data
    // For Morpho with repayMaxDebt, include borrowShares
    let lendingExtraData;
    if (lendingProtocol === LendingProtocol.MORPHO && morphoMarketParams) {
      if (repayMaxDebt && morphoBorrowShares) {
        // Encode (MarketParams, borrowShares) for max repay
        const abiCoder = ethers.AbiCoder.defaultAbiCoder();
        lendingExtraData = abiCoder.encode(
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
        lendingExtraData = encodeMorphoMarketParams(morphoMarketParams);
      }
    } else {
      lendingExtraData = '0x';
    }

    // Execute transaction
    let tx;
    const deleverageArgs = [
      debtToken,
      flashLoanAmount,
      collateralToken,
      collateralAmount,
      swapParams.minOutputAmount,
      swapParams.swapTarget,
      swapParams.approvalTarget,
      swapParams.swapCalldata,
      lendingProtocol,
      repayMaxDebt,
      contributionToken,
      contributionAmount,
      addContributionAfterSwap,
      lendingExtraData,
    ];

    // Determine gas limit: use fixed limit or estimate
    let gasLimit = getGasLimit('flashLoanDeleverage', estimateGas);

    // Build transaction overrides with pre-fetched gas data (if available)
    // This avoids redundant eth_gasPrice/eth_maxPriorityFeePerGas RPC calls
    const txOverrides = {};
    if (gasFetchPromise) {
      const feeData = await gasFetchPromise;
      if (feeData.maxFeePerGas) {
        txOverrides.maxFeePerGas = feeData.maxFeePerGas;
        txOverrides.maxPriorityFeePerGas = feeData.maxPriorityFeePerGas;
      } else if (feeData.gasPrice) {
        txOverrides.gasPrice = feeData.gasPrice;
      }
    }

    if (flashLoanProvider === FlashLoanProvider.BALANCER) {
      if (!gasLimit) {
        // Estimate gas and apply buffer
        const estimated = await this.contract.deleverageWithBalancer.estimateGas(...deleverageArgs);
        gasLimit = estimated * BigInt(100 + GAS_BUFFER_PERCENT) / 100n;
        console.log(`[FlashLoan Executor] Gas estimate: ${estimated}, with ${GAS_BUFFER_PERCENT}% buffer: ${gasLimit}`);
      } else {
        console.log(`[FlashLoan Executor] Using fixed gas limit: ${gasLimit}`);
      }

      logMilestone('ETHERS_TX_SENT', { operation: 'deleverage', provider: 'balancer' });
      tx = await this.contract.deleverageWithBalancer(...deleverageArgs, { ...txOverrides, gasLimit });
    } else {
      if (!gasLimit) {
        // Estimate gas and apply buffer
        const estimated = await this.contract.deleverageWithMorpho.estimateGas(...deleverageArgs);
        gasLimit = estimated * BigInt(100 + GAS_BUFFER_PERCENT) / 100n;
        console.log(`[FlashLoan Executor] Gas estimate: ${estimated}, with ${GAS_BUFFER_PERCENT}% buffer: ${gasLimit}`);
      } else {
        console.log(`[FlashLoan Executor] Using fixed gas limit: ${gasLimit}`);
      }

      logMilestone('ETHERS_TX_SENT', { operation: 'deleverage', provider: 'morpho' });
      tx = await this.contract.deleverageWithMorpho(...deleverageArgs, { ...txOverrides, gasLimit });
    }

    console.log(`[FlashLoan Executor] Transaction sent: ${tx.hash}`);
    const receipt = await tx.wait();
    console.log(`[FlashLoan Executor] Transaction confirmed in block ${receipt.blockNumber}`);

    return { txHash: tx.hash, receipt };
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
    meta: swapMeta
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
