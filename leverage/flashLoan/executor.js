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

// Gas buffer percentage (50% extra to account for flash loan complexity and varying swap routes)
const GAS_BUFFER_PERCENT = 50;

// Contract ABI (updated for new interface - borrowAmount removed from leverage, contribution added to deleverage, approvalTarget added for ParaSwap)
const FLASH_LOAN_EXECUTOR_ABI = [
  // Leverage functions (borrowAmount removed - always equals flashLoanAmount for 0% fee flash loans)
  // approvalTarget added to support aggregators with separate approval/swap targets (e.g., ParaSwap)
  'function leverageWithBalancer(address contributionToken, uint256 contributionAmount, bool addContributionBeforeSwap, address flashLoanToken, uint256 flashLoanAmount, address collateralToken, uint256 minSwapOutput, address swapTarget, address approvalTarget, bytes calldata swapCalldata, uint8 lendingProtocol, bytes calldata lendingExtraData) external',
  'function leverageWithMorpho(address contributionToken, uint256 contributionAmount, bool addContributionBeforeSwap, address flashLoanToken, uint256 flashLoanAmount, address collateralToken, uint256 minSwapOutput, address swapTarget, address approvalTarget, bytes calldata swapCalldata, uint8 lendingProtocol, bytes calldata lendingExtraData) external',

  // Deleverage functions (with contribution support and repayMaxDebt)
  'function deleverageWithBalancer(address flashLoanToken, uint256 flashLoanAmount, address collateralToken, uint256 collateralAmount, uint256 minSwapOutput, address swapTarget, address approvalTarget, bytes calldata swapCalldata, uint8 lendingProtocol, bool repayMaxDebt, address contributionToken, uint256 contributionAmount, bool addContributionAfterSwap, bytes calldata lendingExtraData) external',
  'function deleverageWithMorpho(address flashLoanToken, uint256 flashLoanAmount, address collateralToken, uint256 collateralAmount, uint256 minSwapOutput, address swapTarget, address approvalTarget, bytes calldata swapCalldata, uint8 lendingProtocol, bool repayMaxDebt, address contributionToken, uint256 contributionAmount, bool addContributionAfterSwap, bytes calldata lendingExtraData) external',

  // Admin functions
  'function setAavePool(address _aavePool) external',
  'function setMorphoBlue(address _morphoBlue) external',
  'function rescueTokens(address token, uint256 amount) external',

  // View functions
  'function owner() view returns (address)',
  'function balancerVault() view returns (address)',
  'function aavePool() view returns (address)',
  'function morphoBlue() view returns (address)',

  // Events
  'event LeverageExecuted(address indexed user, address flashLoanToken, address collateralToken, uint256 flashLoanAmount, uint256 contributionAmount, uint256 collateralDeposited, uint256 amountBorrowed)',
  'event DeleverageExecuted(address indexed user, address debtToken, address collateralToken, uint256 flashLoanAmount, uint256 debtRepaid, uint256 collateralWithdrawn, uint256 returnedToUser)'
];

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
 * Contribution scenarios
 */
export const ContributionScenario = {
  NONE: 'NONE',                    // Scenario C: No contribution (existing position)
  DEBT_TOKEN: 'DEBT_TOKEN',        // Scenario A: User has debt token, add before swap
  COLLATERAL_TOKEN: 'COLLATERAL_TOKEN'  // Scenario B: User has collateral token, add after swap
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
    this.contract = new ethers.Contract(contractAddress, FLASH_LOAN_EXECUTOR_ABI, signingWallet);
  }

  /** @returns {string} Contract address */
  get address() {
    return this.contractAddress;
  }

  /**
   * Execute leverage operation
   *
   * @param {Object} params
   * @param {string} params.chain - Chain name
   * @param {number} params.flashLoanProvider - FlashLoanProvider enum value
   * @param {number} params.lendingProtocol - LendingProtocol enum value
   * @param {string} params.debtToken - Token to flash loan and borrow (debt token)
   * @param {string} params.collateralToken - Token to use as collateral
   * @param {string} params.flashLoanAmount - Amount to flash loan (wei string)
   * @param {string} [params.borrowAmount] - Amount to borrow (defaults to flashLoanAmount)
   * @param {Object} [params.contribution] - User contribution config
   * @param {string} [params.contribution.token] - Token address being contributed
   * @param {string} [params.contribution.amount] - Amount being contributed (wei string)
   * @param {string} [params.contribution.scenario] - ContributionScenario value
   * @param {Object} [params.morphoMarketParams] - Morpho market params (if using Morpho)
   * @param {Object} [params.swapMeta] - Token metadata for quote optimization
   * @param {string[]} [params.protocols] - Specific aggregator protocols
   * @param {number} [params.slippage] - Override slippage
   * @param {string} [params.slippageMethod='adaptive'] - Slippage method: 'adaptive' or 'targetBps'
   * @param {number} [params.meanPrice=null] - Mean price for targetBps mode
   * @param {number} [params.executionFloorBps=null] - Execution floor BPS for targetBps mode
   * @param {string} [params.action=null] - Trading action for directional target (TOKEN0_LEVERAGE or TOKEN1_LEVERAGE)
   * @returns {Promise<{txHash: string, receipt: Object}>}
   */
  async leverage({
    chain,
    flashLoanProvider,
    lendingProtocol,
    debtToken,
    collateralToken,
    flashLoanAmount,
    borrowAmount = null,
    contribution = null,
    morphoMarketParams = null,
    swapMeta = {},
    protocols = null,
    slippage = null,
    slippageMethod = 'adaptive',
    meanPrice = null,
    executionFloorBps = null,
    action = null,
  }) {
    // Default borrowAmount to flashLoanAmount
    const actualBorrowAmount = borrowAmount || flashLoanAmount;

    // Validate Morpho requires market params
    if (lendingProtocol === LendingProtocol.MORPHO && !morphoMarketParams) {
      throw new Error('morphoMarketParams is required when using Morpho as lending protocol');
    }

    // Parse contribution
    const contributionToken = contribution?.token || ethers.ZeroAddress;
    const contributionAmount = contribution?.amount || '0';
    const scenario = contribution?.scenario || ContributionScenario.NONE;
    const addContributionBeforeSwap = scenario === ContributionScenario.DEBT_TOKEN;

    console.log(`[FlashLoan Executor] Preparing leverage operation...`);
    console.log(`  Flash loan: ${ethers.formatEther(flashLoanAmount)} of ${debtToken}`);
    console.log(`  Borrow amount: ${ethers.formatEther(actualBorrowAmount)}`);
    console.log(`  Collateral: ${collateralToken}`);
    console.log(`  Contribution: ${contributionAmount !== '0' ? ethers.formatEther(contributionAmount) + ' (' + scenario + ')' : 'None'}`);
    console.log(`  Flash provider: ${flashLoanProvider === FlashLoanProvider.BALANCER ? 'Balancer' : 'Morpho'}`);
    console.log(`  Lending protocol: ${lendingProtocol === LendingProtocol.AAVE ? 'Aave' : 'Morpho'}`);

    // Calculate total swap amount
    let swapAmount = flashLoanAmount;
    if (addContributionBeforeSwap && contributionAmount !== '0') {
      swapAmount = (BigInt(flashLoanAmount) + BigInt(contributionAmount)).toString();
      console.log(`  Total swap input: ${ethers.formatEther(swapAmount)} (flash loan + contribution)`);
    }

    // Get optimized swap quote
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
      executionFloorBps,
      action,
    });

    const swapParams = getContractSwapParams(quoteResult.best);
    console.log(`[FlashLoan Executor] Using ${quoteResult.best.protocol} for swap`);
    console.log(`  Expected output: ${quoteResult.best.amountReturned}`);
    console.log(`  Min output: ${swapParams.minOutputAmount}`);
    console.log(`  Swap target: ${swapParams.swapTarget}`);
    console.log(`  Approval target: ${swapParams.approvalTarget}`);

    // Approve contribution token if needed
    if (contributionToken !== ethers.ZeroAddress && contributionAmount !== '0') {
      console.log(`[FlashLoan Executor] Approving ${ethers.formatEther(contributionAmount)} contribution...`);
      const tokenContract = new ethers.Contract(
        contributionToken,
        ['function approve(address spender, uint256 amount) returns (bool)'],
        this.signingWallet
      );
      const approveTx = await tokenContract.approve(this.contractAddress, contributionAmount);
      await approveTx.wait();
      console.log(`[FlashLoan Executor] Contribution approved`);
    }

    // Encode lending extra data
    const lendingExtraData = lendingProtocol === LendingProtocol.MORPHO && morphoMarketParams
      ? encodeMorphoMarketParams(morphoMarketParams)
      : '0x';

    // Execute transaction (borrowAmount removed - always equals flashLoanAmount for 0% fee flash loans)
    let tx;
    const leverageArgs = [
      contributionToken,
      contributionAmount,
      addContributionBeforeSwap,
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

    if (flashLoanProvider === FlashLoanProvider.BALANCER) {
      // Estimate gas and apply buffer
      const estimatedGas = await this.contract.leverageWithBalancer.estimateGas(...leverageArgs);
      const gasLimit = estimatedGas * BigInt(100 + GAS_BUFFER_PERCENT) / 100n;
      console.log(`[FlashLoan Executor] Gas estimate: ${estimatedGas}, with ${GAS_BUFFER_PERCENT}% buffer: ${gasLimit}`);

      tx = await this.contract.leverageWithBalancer(...leverageArgs, { gasLimit });
    } else {
      // Estimate gas and apply buffer
      const estimatedGas = await this.contract.leverageWithMorpho.estimateGas(...leverageArgs);
      const gasLimit = estimatedGas * BigInt(100 + GAS_BUFFER_PERCENT) / 100n;
      console.log(`[FlashLoan Executor] Gas estimate: ${estimatedGas}, with ${GAS_BUFFER_PERCENT}% buffer: ${gasLimit}`);

      tx = await this.contract.leverageWithMorpho(...leverageArgs, { gasLimit });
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
   * @param {number} [params.executionFloorBps=null] - Execution floor BPS for targetBps mode
   * @param {string} [params.action=null] - Trading action for directional target (TOKEN0_DELEVERAGE or TOKEN1_DELEVERAGE)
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
    repayMaxDebt = true,
    contribution = null,
    morphoMarketParams = null,
    morphoBorrowShares = null,
    swapMeta = {},
    protocols = null,
    slippage = null,
    slippageMethod = 'adaptive',
    meanPrice = null,
    executionFloorBps = null,
    action = null,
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
    let swapInputEstimate = collateralAmount === ethers.MaxUint256.toString()
      ? flashLoanAmount  // Conservative estimate
      : collateralAmount;

    if (!addContributionAfterSwap && contributionAmount !== '0') {
      // Scenario E: contribution adds to swap input
      swapInputEstimate = (BigInt(swapInputEstimate) + BigInt(contributionAmount)).toString();
      console.log(`  Total swap input: ${ethers.formatEther(swapInputEstimate)} (collateral + contribution)`);
    }

    // Get optimized swap quote (collateral → debt token)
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
      executionFloorBps,
      action,
    });

    const swapParams = getContractSwapParams(quoteResult.best);
    console.log(`[FlashLoan Executor] Using ${quoteResult.best.protocol} for swap`);

    // Approve contribution token if needed
    if (contributionToken !== ethers.ZeroAddress && contributionAmount !== '0') {
      console.log(`[FlashLoan Executor] Approving ${ethers.formatEther(contributionAmount)} contribution...`);
      const tokenContract = new ethers.Contract(
        contributionToken,
        ['function approve(address spender, uint256 amount) returns (bool)'],
        this.signingWallet
      );
      const approveTx = await tokenContract.approve(this.contractAddress, contributionAmount);
      await approveTx.wait();
      console.log(`[FlashLoan Executor] Contribution approved`);
    }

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

    if (flashLoanProvider === FlashLoanProvider.BALANCER) {
      // Estimate gas and apply buffer
      const estimatedGas = await this.contract.deleverageWithBalancer.estimateGas(...deleverageArgs);
      const gasLimit = estimatedGas * BigInt(100 + GAS_BUFFER_PERCENT) / 100n;
      console.log(`[FlashLoan Executor] Gas estimate: ${estimatedGas}, with ${GAS_BUFFER_PERCENT}% buffer: ${gasLimit}`);

      tx = await this.contract.deleverageWithBalancer(...deleverageArgs, { gasLimit });
    } else {
      // Estimate gas and apply buffer
      const estimatedGas = await this.contract.deleverageWithMorpho.estimateGas(...deleverageArgs);
      const gasLimit = estimatedGas * BigInt(100 + GAS_BUFFER_PERCENT) / 100n;
      console.log(`[FlashLoan Executor] Gas estimate: ${estimatedGas}, with ${GAS_BUFFER_PERCENT}% buffer: ${gasLimit}`);

      tx = await this.contract.deleverageWithMorpho(...deleverageArgs, { gasLimit });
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
