/**
 * Flash Loan Leverage/Deleverage Wrapper
 *
 * High-level wrapper functions that integrate FlashLoanExecutor with
 * the main trading system. Handles:
 * - Protocol detection (Aave/Morpho)
 * - Auto-approval with buffer
 * - Flash loan provider selection
 * - Position calculation
 */

import { ethers } from 'ethers';
import { address } from '../config/addresses.js';
import {
  FlashLoanExecutor,
  LendingProtocol,
  ensureCreditDelegation,
  ensureATokenApproval,
  ensureMorphoAuthorization,
  selectBestFlashLoanProvider,
  FLASH_LOAN_ADDRESSES,
} from './flashLoan/index.js';
import {
  calculateLeverageUsdBased,
  calculateLeverageRatioBased,
  calculateDeleverageUsdBased,
  calculateDeleverageRatioBased,
} from './leverageCalculator.js';

/**
 * Execute flash loan leverage operation
 *
 * @param {Object} params
 * @param {string} params.targetSlot - 'token0' or 'token1'
 * @param {import('../services/TokenService.js').TokenService} params.tokenService - Token service for metadata and contracts
 * @param {Object} params.lendingProviderManager - LendingProviderManager instance
 * @param {ethers.Wallet} params.signingWallet - Wallet for signing
 * @param {string} params.chain - Chain name
 * @param {string} params.flashLoanExecutorAddress - FlashLoanExecutor contract address
 * @param {number} params.signalPrice - Current signal price (optional)
 * @param {string} params.signal - Signal type for slippage calculation (optional)
 * @param {string} params.slippageMethod - 'adaptive' or 'targetBps' (optional)
 * @param {number} params.meanPrice - Mean price for targetBps mode (optional)
 * @param {number} params.executionSignalBpsDiff - BPS adjustment from signal (positive=stricter, negative=looser, optional)
 * @param {string} params.thresholdMethod - 'bps' or 'percentile' (optional)
 * @param {number} params.signalBps - Signal BPS for BPS threshold mode (optional)
 * @param {number} params.signalThresholdPrice - Signal threshold price for percentile mode (optional)
 * @param {string} params.action - Trading action: LONG_TOKEN0 or LONG_TOKEN1 (optional, derived from targetSlot if not provided)
 * @returns {Promise<{txHash: string, receipt: Object}>}
 */
export async function flashLoanLeverage({
  targetSlot,
  tokenService,
  lendingProviderManager,
  signingWallet,
  chain,
  flashLoanExecutorAddress,
  signalPrice = null,
  signal = null,
  // Slippage configuration for targetBps mode
  slippageMethod = 'adaptive',
  meanPrice = null,
  executionSignalBpsDiff = null,
  thresholdMethod = 'bps',
  signalBps = 0,
  signalThresholdPrice = null,
  action = null,
  // Force specific flash loan provider ('balancer' or 'morpho')
  forceFlashLoanProvider = null,
  // Specific aggregator protocols to use (e.g., ['KyberSwap'])
  protocols = null,
  // Gas estimation: false = use fixed limits (default), true = estimate gas
  estimateGas = false,
}) {
  console.log(`[FlashLoan Leverage] Starting leverage for ${targetSlot}...`);

  // Derive action from targetSlot if not provided
  const leverageAction = action || (targetSlot === 'token0' ? 'LONG_TOKEN0' : 'LONG_TOKEN1');

  // Get token info
  const debtSlot = targetSlot === 'token0' ? 'token1' : 'token0';
  const collateralToken = tokenService.getAddress(targetSlot);
  const debtToken = tokenService.getAddress(debtSlot);
  const collateralDecimals = tokenService.getDecimals(targetSlot);
  const debtDecimals = tokenService.getDecimals(debtSlot);

  // Determine lending protocol from provider manager
  // For leverage, we borrow debtSlot and use targetSlot as collateral
  // bestBorrow key = what we borrow, so use debtSlot
  const bestBorrow = lendingProviderManager.bestMarkets.bestBorrow;
  const lendingMarketInfo = bestBorrow?.[debtSlot];
  if (!lendingMarketInfo) {
    throw new Error(`[FlashLoan Leverage] No lending market configured for borrowing ${debtSlot} (collateral: ${targetSlot})`);
  }

  // Determine protocol type from market ID - require explicit prefix
  if (!lendingMarketInfo.id) {
    throw new Error(`[FlashLoan Leverage] Missing market ID for borrowing ${debtSlot}`);
  }
  let protocolType;
  if (lendingMarketInfo.id.startsWith('aave:')) {
    protocolType = 'aave';
  } else if (lendingMarketInfo.id.startsWith('morpho:')) {
    protocolType = 'morpho';
  } else {
    throw new Error(`[FlashLoan Leverage] Unknown protocol prefix in market ID: ${lendingMarketInfo.id}`);
  }
  const lendingProtocol = protocolType === 'aave' ? LendingProtocol.AAVE : LendingProtocol.MORPHO;
  console.log(`[FlashLoan Leverage] Using ${protocolType} lending protocol`);

  // Get current position and trading LTV
  const position = lendingProviderManager.readAggregatedPosition({ userAddress: signingWallet.address });
  const tradingLtvs = lendingProviderManager.getActiveMarketTradingLtv();
  // Trading LTV is keyed by what we're borrowing (debtSlot), not collateral (targetSlot)
  const tradingLtv = tradingLtvs[debtSlot];

  if (!tradingLtv) {
    throw new Error(`[FlashLoan Leverage] No trading LTV configured for borrowing ${debtSlot}`);
  }

  console.log(`[FlashLoan Leverage] Trading LTV: ${tradingLtv * 100}%`);

  // Calculate net asset value and flash loan amount
  // netAssetValue = (wallet + collateral + asset - debt) in collateral token terms
  const collateralPos = position[targetSlot];
  const debtPos = position[debtSlot];

  // Read wallet balances from TokenService cache (populated by fetchPosition multicall)
  const walletPosition = tokenService.readPosition({ userAddress: signingWallet.address });
  const collateralWalletNum = walletPosition[targetSlot].wallet;
  const debtWalletNum = walletPosition[debtSlot].wallet;

  // Get provider-specific position data for Morpho oracle price
  // readLendingPosition uses bestBorrow[slot], so pass debtSlot to get the right market
  const providerPositionData = lendingProviderManager.readLendingPosition(debtSlot);
  const morphoOracle = providerPositionData?.morphoOracle;

  // USD prices are always needed for swap metadata (aggregator slippage calculation)
  // even when using ratio-based leverage calculation for Morpho
  if (collateralPos?.usdPrice == null) {
    throw new Error(`[FlashLoan Leverage] Missing USD price for collateral (${targetSlot})`);
  }
  if (debtPos?.usdPrice == null) {
    throw new Error(`[FlashLoan Leverage] Missing USD price for debt (${debtSlot})`);
  }
  const collateralPriceUsd = Number(collateralPos.usdPrice);
  const debtPriceUsd = Number(debtPos.usdPrice);

  let flashLoanAmount;
  let leverageResult;

  if (protocolType === 'morpho' && morphoOracle?.price) {
    // Morpho: Use ratio-based calculation with oracle price (exact match with liquidation math)
    console.log(`[FlashLoan Leverage] Using Morpho ratio-based calculation (oracle price: ${morphoOracle.price})`);

    // Position values can be 0 for new positions, but null/undefined indicates missing data
    const collateralAmountNum = collateralPos?.collateral != null ? Number(collateralPos.collateral) : NaN;
    const debtAmountNum = debtPos?.debt != null ? Number(debtPos.debt) : NaN;
    if (!Number.isFinite(collateralAmountNum)) {
      throw new Error(`[FlashLoan Leverage] Invalid collateral amount for ${targetSlot}: ${collateralPos?.collateral}`);
    }
    if (!Number.isFinite(debtAmountNum)) {
      throw new Error(`[FlashLoan Leverage] Invalid debt amount for ${debtSlot}: ${debtPos?.debt}`);
    }

    leverageResult = calculateLeverageRatioBased({
      collateralAmount: collateralAmountNum,
      debtAmount: debtAmountNum,
      walletCollateral: collateralWalletNum,
      walletDebt: debtWalletNum,
      oraclePrice: morphoOracle.price,
      tradingLtv,
    });

    flashLoanAmount = leverageResult.flashLoanAmount;
    console.log(`[FlashLoan Leverage] Ratio-based: Target debt: ${leverageResult.targetDebtInLoanToken.toFixed(6)}, Existing: ${leverageResult.existingDebt.toFixed(6)}, Additional: ${leverageResult.additionalDebt.toFixed(6)} (in loan tokens)`);

  } else {
    // Aave or fallback: Use USD-based calculation
    console.log(`[FlashLoan Leverage] Using USD-based calculation (collateral: $${collateralPriceUsd}, debt: $${debtPriceUsd})`);

    // Position values can be 0 for new positions, but null/undefined indicates missing data
    const collateralAmountNum = collateralPos?.collateral != null ? Number(collateralPos.collateral) : NaN;
    const debtAmountNum = debtPos?.debt != null ? Number(debtPos.debt) : NaN;
    if (!Number.isFinite(collateralAmountNum)) {
      throw new Error(`[FlashLoan Leverage] Invalid collateral amount for ${targetSlot}: ${collateralPos?.collateral}`);
    }
    if (!Number.isFinite(debtAmountNum)) {
      throw new Error(`[FlashLoan Leverage] Invalid debt amount for ${debtSlot}: ${debtPos?.debt}`);
    }

    leverageResult = calculateLeverageUsdBased({
      collateralAmount: collateralAmountNum,
      debtAmount: debtAmountNum,
      walletCollateral: collateralWalletNum,
      walletDebt: debtWalletNum,
      collateralPriceUsd,
      debtPriceUsd,
      tradingLtv,
    });

    flashLoanAmount = leverageResult.flashLoanAmount;
    console.log(`[FlashLoan Leverage] USD-based: Target debt: $${leverageResult.targetDebtUsd.toFixed(2)}, Existing: $${leverageResult.existingDebtUsd.toFixed(2)}, Additional: $${leverageResult.additionalDebtUsd.toFixed(2)}`);
  }

  console.log(`[FlashLoan Leverage] Max leverage: ${leverageResult.maxLeverage.toFixed(2)}x`);

  const flashLoanAmountWei = ethers.parseUnits(flashLoanAmount.toFixed(debtDecimals), debtDecimals);

  console.log(`[FlashLoan Leverage] Flash loan amount: ${flashLoanAmount.toFixed(6)} (${ethers.formatUnits(flashLoanAmountWei, debtDecimals)})`);

  // Auto-approve based on protocol
  const aavePoolAddress = address[chain]?.aave?.poolProxy;

  if (protocolType === 'aave') {
    if (!aavePoolAddress) {
      throw new Error(`[FlashLoan Leverage] Aave pool proxy address not configured for chain: ${chain}`);
    }
    await ensureCreditDelegation(debtToken, flashLoanExecutorAddress, flashLoanAmountWei, signingWallet, aavePoolAddress);
  } else {
    const morphoAddress = FLASH_LOAN_ADDRESSES[chain]?.morphoBlue;
    if (!morphoAddress) {
      throw new Error(`[FlashLoan Leverage] Morpho address not configured for chain: ${chain}`);
    }
    await ensureMorphoAuthorization(flashLoanExecutorAddress, morphoAddress, signingWallet);
  }

  // Detect contributions from wallet - both tokens can be contributed
  // Debt token is added before swap (increases swap input)
  // Collateral token is added after swap (increases deposit amount)
  // Convert cached Number values back to BigInt wei for contract calls
  const debtWalletBalanceWei = ethers.parseUnits(debtWalletNum.toFixed(debtDecimals), debtDecimals);
  const collateralWalletBalanceWei = ethers.parseUnits(collateralWalletNum.toFixed(collateralDecimals), collateralDecimals);
  const debtContribution = debtWalletBalanceWei.toString();
  const collateralContribution = collateralWalletBalanceWei.toString();

  if (debtWalletBalanceWei > 0n) {
    console.log(`[FlashLoan Leverage] Contributing ${ethers.formatUnits(debtWalletBalanceWei, debtDecimals)} debt token from wallet (will be swapped to collateral)`);
  }
  if (collateralWalletBalanceWei > 0n) {
    console.log(`[FlashLoan Leverage] Contributing ${ethers.formatUnits(collateralWalletBalanceWei, collateralDecimals)} collateral from wallet (will be added to deposit)`);
  }

  // Select flash loan provider
  const { FlashLoanProvider } = await import('./flashLoan/executor.js');
  let providerResult;
  if (forceFlashLoanProvider) {
    // Force specific provider
    const forcedProvider = forceFlashLoanProvider.toLowerCase() === 'balancer'
      ? FlashLoanProvider.BALANCER
      : FlashLoanProvider.MORPHO;
    providerResult = {
      provider: forcedProvider,
      providerName: forceFlashLoanProvider.toLowerCase() === 'balancer' ? 'Balancer' : 'Morpho',
      liquidity: 0n
    };
    console.log(`[FlashLoan Leverage] Forcing ${providerResult.providerName} flash loan provider`);
  } else {
    providerResult = await selectBestFlashLoanProvider(
      debtToken,
      flashLoanAmountWei.toString(),
      chain,
      signingWallet.provider,
      debtDecimals
    );
    console.log(`[FlashLoan Leverage] Using ${providerResult.providerName} flash loan provider`);
  }

  // Build swap metadata
  const collateralInfo = tokenService.get(targetSlot);
  const debtInfo = tokenService.get(debtSlot);
  const swapMeta = {
    fromDecimals: debtDecimals,
    fromSymbol: debtInfo.symbol,
    fromPriceUsd: debtPriceUsd,
    toDecimals: collateralDecimals,
    toSymbol: collateralInfo.symbol,
    toPriceUsd: collateralPriceUsd,
    // Slippage configuration for targetBps mode
    slippageMethod,
    meanPrice,
    executionSignalBpsDiff,
    thresholdMethod,
    signalBps,
    signalThresholdPrice,
    signal,
    action: leverageAction,
    // Skip gas cost estimation RPC calls (saves 2-4s)
    // TODO: Enable when nativeTokenPriceUsd is available via multicall
    skipGasCostEstimation: true,
  };

  // Create executor and execute
  const executor = new FlashLoanExecutor(flashLoanExecutorAddress, signingWallet);

  // Build Morpho params if needed (use debtSlot since bestBorrow is keyed by borrowed token)
  const morphoMarketParams = protocolType === 'morpho' ? getMorphoMarketParams(lendingProviderManager, debtSlot) : null;

  const result = await executor.leverage({
    chain,
    flashLoanProvider: providerResult.provider,
    lendingProtocol,
    debtToken,
    collateralToken,
    flashLoanAmount: flashLoanAmountWei.toString(),
    debtContribution,
    collateralContribution,
    morphoMarketParams,
    swapMeta,
    protocols,
    slippageMethod,
    meanPrice,
    executionSignalBpsDiff,
    thresholdMethod,
    signalBps,
    signalThresholdPrice,
    signal,
    action: leverageAction,
    estimateGas,
  });

  console.log(`[FlashLoan Leverage] Completed: ${result.txHash}`);
  return result;
}

/**
 * Execute flash loan deleverage operation
 *
 * @param {Object} params
 * @param {string} params.collateralSlot - 'token0' or 'token1'
 * @param {import('../services/TokenService.js').TokenService} params.tokenService - Token service for metadata and contracts
 * @param {Object} params.lendingProviderManager - LendingProviderManager instance
 * @param {ethers.Wallet} params.signingWallet - Wallet for signing
 * @param {string} params.chain - Chain name
 * @param {string} params.flashLoanExecutorAddress - FlashLoanExecutor contract address
 * @param {number} params.signalPrice - Current signal price (optional)
 * @param {string} params.signal - Signal type for slippage calculation (optional)
 * @param {string} params.slippageMethod - 'adaptive' or 'targetBps' (optional)
 * @param {number} params.meanPrice - Mean price for targetBps mode (optional)
 * @param {number} params.executionSignalBpsDiff - BPS adjustment from signal (positive=stricter, negative=looser, optional)
 * @param {string} params.thresholdMethod - 'bps' or 'percentile' (optional)
 * @param {number} params.signalBps - Signal BPS for BPS threshold mode (optional)
 * @param {number} params.signalThresholdPrice - Signal threshold price for percentile mode (optional)
 * @param {string} params.action - Trading action: CLOSE_LONG_TOKEN0 or CLOSE_LONG_TOKEN1 (optional, derived from collateralSlot if not provided)
 * @returns {Promise<{txHash: string, receipt: Object}>}
 */
export async function flashLoanDeleverage({
  collateralSlot,
  tokenService,
  lendingProviderManager,
  signingWallet,
  chain,
  flashLoanExecutorAddress,
  signalPrice = null,
  signal = null,
  // Slippage configuration for targetBps mode
  slippageMethod = 'adaptive',
  meanPrice = null,
  executionSignalBpsDiff = null,
  thresholdMethod = 'bps',
  // Gas estimation: false = use fixed limits (default), true = estimate gas
  estimateGas = false,
  signalBps = 0,
  signalThresholdPrice = null,
  action = null,
  // Force specific flash loan provider ('balancer' or 'morpho')
  forceFlashLoanProvider = null,
}) {
  console.log(`[FlashLoan Deleverage] Starting deleverage for ${collateralSlot}...`);

  // Derive action from collateralSlot if not provided
  const deleverageAction = action || (collateralSlot === 'token0' ? 'CLOSE_LONG_TOKEN0' : 'CLOSE_LONG_TOKEN1');

  // Get token info
  const debtSlot = collateralSlot === 'token0' ? 'token1' : 'token0';
  const collateralToken = tokenService.getAddress(collateralSlot);
  const debtToken = tokenService.getAddress(debtSlot);
  const collateralDecimals = tokenService.getDecimals(collateralSlot);
  const debtDecimals = tokenService.getDecimals(debtSlot);

  // Determine lending protocol from provider manager
  // For deleverage, we repay debtSlot and withdraw collateralSlot
  // bestBorrow key = what we borrowed, so use debtSlot
  const bestBorrow = lendingProviderManager.bestMarkets.bestBorrow;
  const lendingMarketInfo = bestBorrow?.[debtSlot];
  if (!lendingMarketInfo) {
    throw new Error(`[FlashLoan Deleverage] No lending market configured for borrowing ${debtSlot} (collateral: ${collateralSlot})`);
  }

  // Determine protocol type from market ID - require explicit prefix
  if (!lendingMarketInfo.id) {
    throw new Error(`[FlashLoan Deleverage] Missing market ID for borrowing ${debtSlot}`);
  }
  let protocolType;
  if (lendingMarketInfo.id.startsWith('aave:')) {
    protocolType = 'aave';
  } else if (lendingMarketInfo.id.startsWith('morpho:')) {
    protocolType = 'morpho';
  } else {
    throw new Error(`[FlashLoan Deleverage] Unknown protocol prefix in market ID: ${lendingMarketInfo.id}`);
  }
  const lendingProtocol = protocolType === 'aave' ? LendingProtocol.AAVE : LendingProtocol.MORPHO;
  console.log(`[FlashLoan Deleverage] Using ${protocolType} lending protocol`);

  // Get current position
  const position = lendingProviderManager.readAggregatedPosition({ userAddress: signingWallet.address });
  const collateralPos = position[collateralSlot];
  const debtPos = position[debtSlot];

  // Validate position data exists
  if (debtPos?.debt == null) {
    throw new Error(`[FlashLoan Deleverage] Missing debt data for ${debtSlot}`);
  }
  if (collateralPos?.collateral == null) {
    throw new Error(`[FlashLoan Deleverage] Missing collateral data for ${collateralSlot}`);
  }

  // Get debt amount (we'll repay everything)
  const debtAmount = Number(debtPos.debt);
  const collateralAmount = Number(collateralPos.collateral);

  if (!Number.isFinite(collateralAmount) || collateralAmount <= 0) {
    throw new Error(`[FlashLoan Deleverage] No collateral to withdraw for ${collateralSlot}: ${collateralAmount}`);
  }

  console.log(`[FlashLoan Deleverage] Debt to repay: ${debtAmount}`);
  console.log(`[FlashLoan Deleverage] Collateral to withdraw: ${collateralAmount}`);

  // Zero debt case: just withdraw collateral directly (no flash loan needed)
  if (!Number.isFinite(debtAmount) || debtAmount <= 0) {
    console.log(`[FlashLoan Deleverage] No debt found. Withdrawing collateral directly (no flash loan needed)...`);

    const collateralTokenContract = tokenService.getContract(collateralSlot);
    const collateralTokenInfo = tokenService.get(collateralSlot);
    const collateralPriceUsd = Number(collateralPos.usdPrice);

    const txHash = await lendingProviderManager.withdrawCollateral(
      debtSlot, // lending market is keyed by debt slot
      {
        tokenContract: collateralTokenContract,
        amount: "max",
        assetDecimals: collateralTokenInfo.decimals,
        priceUsd: collateralPriceUsd,
        tokenSymbol: collateralTokenInfo.symbol,
        receiver: signingWallet.address,
      }
    );

    console.log(`[FlashLoan Deleverage] Withdrew all ${collateralTokenInfo.symbol} collateral`);
    return { txHash, receipt: null };
  }

  // Flash loan needs to cover the full debt plus a small buffer for interest accrual
  const DEBT_BUFFER = 1.001; // 0.1% buffer for interest
  const flashLoanAmount = debtAmount * DEBT_BUFFER;

  if (!Number.isFinite(flashLoanAmount)) {
    throw new Error(`[FlashLoan Deleverage] Invalid flash loan amount: ${flashLoanAmount}`);
  }

  const flashLoanAmountWei = ethers.parseUnits(flashLoanAmount.toFixed(debtDecimals), debtDecimals);
  // Use MaxUint256 for collateral withdrawal to avoid dust from precision loss
  const collateralAmountWei = ethers.MaxUint256;
  // Pass expected amount for accurate swap quote (critical for proper deleverage)
  const expectedCollateralWei = ethers.parseUnits(collateralAmount.toFixed(collateralDecimals), collateralDecimals);

  console.log(`[FlashLoan Deleverage] Flash loan amount: ${flashLoanAmount.toFixed(6)}`);

  // Auto-approve based on protocol
  const aavePoolAddress = address[chain]?.aave?.poolProxy;

  if (protocolType === 'aave') {
    if (!aavePoolAddress) {
      throw new Error(`[FlashLoan Deleverage] Aave pool proxy address not configured for chain: ${chain}`);
    }
    // Approve max to ensure full aToken balance can be transferred
    await ensureATokenApproval(collateralToken, flashLoanExecutorAddress, ethers.MaxUint256, signingWallet, aavePoolAddress);
  } else {
    const morphoAddress = FLASH_LOAN_ADDRESSES[chain]?.morphoBlue;
    if (!morphoAddress) {
      throw new Error(`[FlashLoan Deleverage] Morpho address not configured for chain: ${chain}`);
    }
    await ensureMorphoAuthorization(flashLoanExecutorAddress, morphoAddress, signingWallet);
  }

  // Select flash loan provider
  const { FlashLoanProvider } = await import('./flashLoan/executor.js');
  let providerResult;
  if (forceFlashLoanProvider) {
    // Force specific provider (skip liquidity check)
    const forcedProvider = forceFlashLoanProvider.toLowerCase() === 'balancer'
      ? FlashLoanProvider.BALANCER
      : FlashLoanProvider.MORPHO;
    providerResult = {
      provider: forcedProvider,
      providerName: forceFlashLoanProvider.toLowerCase() === 'balancer' ? 'Balancer' : 'Morpho',
      liquidity: 0n
    };
    console.log(`[FlashLoan Deleverage] Forcing ${providerResult.providerName} flash loan provider`);
  } else {
    providerResult = await selectBestFlashLoanProvider(
      debtToken,
      flashLoanAmountWei.toString(),
      chain,
      signingWallet.provider,
      debtDecimals
    );
    console.log(`[FlashLoan Deleverage] Using ${providerResult.providerName} flash loan provider`);
  }

  // Build swap metadata - validate prices
  const collateralInfo = tokenService.get(collateralSlot);
  const debtInfo = tokenService.get(debtSlot);

  if (collateralPos?.usdPrice == null) {
    throw new Error(`[FlashLoan Deleverage] Missing USD price for collateral (${collateralSlot})`);
  }
  if (debtPos?.usdPrice == null) {
    throw new Error(`[FlashLoan Deleverage] Missing USD price for debt (${debtSlot})`);
  }
  const collateralPriceUsd = Number(collateralPos.usdPrice);
  const debtPriceUsd = Number(debtPos.usdPrice);

  const swapMeta = {
    fromDecimals: collateralDecimals,
    fromSymbol: collateralInfo.symbol,
    fromPriceUsd: collateralPriceUsd,
    toDecimals: debtDecimals,
    toSymbol: debtInfo.symbol,
    toPriceUsd: debtPriceUsd,
    // Slippage configuration for targetBps mode
    slippageMethod,
    meanPrice,
    executionSignalBpsDiff,
    thresholdMethod,
    signalBps,
    signalThresholdPrice,
    signal,
    action: deleverageAction,
    // Skip gas cost estimation RPC calls (saves 2-4s)
    // TODO: Enable when nativeTokenPriceUsd is available via multicall
    skipGasCostEstimation: true,
  };

  // Create executor and execute
  const executor = new FlashLoanExecutor(flashLoanExecutorAddress, signingWallet);

  // Build Morpho params if needed
  let morphoMarketParams = null;
  let morphoBorrowShares = null;

  if (protocolType === 'morpho') {
    // Use debtSlot since bestBorrow is keyed by borrowed token
    morphoMarketParams = getMorphoMarketParams(lendingProviderManager, debtSlot);
    // Get borrow shares from position for max repay
    morphoBorrowShares = getMorphoBorrowShares(lendingProviderManager, debtSlot);
    // Morpho repayMaxDebt requires borrowShares - fail fast if missing
    if (!morphoBorrowShares) {
      throw new Error(`[FlashLoan Deleverage] Failed to get Morpho borrowShares for ${debtSlot}. Cannot execute repayMaxDebt without borrowShares.`);
    }
  }

  const result = await executor.deleverage({
    chain,
    flashLoanProvider: providerResult.provider,
    lendingProtocol,
    debtToken,
    collateralToken,
    flashLoanAmount: flashLoanAmountWei.toString(),
    collateralAmount: collateralAmountWei.toString(),
    expectedCollateralAmount: expectedCollateralWei.toString(),
    repayMaxDebt: true,
    morphoMarketParams,
    morphoBorrowShares,
    swapMeta,
    slippageMethod,
    meanPrice,
    executionSignalBpsDiff,
    thresholdMethod,
    signalBps,
    signalThresholdPrice,
    signal,
    action: deleverageAction,
    estimateGas,
  });

  console.log(`[FlashLoan Deleverage] Completed: ${result.txHash}`);
  return result;
}

/**
 * Helper to get Morpho market params from lending provider manager
 */
function getMorphoMarketParams(lendingProviderManager, slot) {
  const bestBorrow = lendingProviderManager.bestMarkets.bestBorrow;
  const marketInfo = bestBorrow?.[slot];

  if (!marketInfo?.id?.startsWith('morpho:')) {
    return null;
  }

  // Get the provider from the map
  const provider = lendingProviderManager.providerMap[marketInfo.id];
  if (!provider?.marketParams) {
    return null;
  }

  return provider.marketParams;
}

/**
 * Helper to get Morpho borrow shares from position
 */
function getMorphoBorrowShares(lendingProviderManager, slot) {
  const bestBorrow = lendingProviderManager.bestMarkets.bestBorrow;
  const marketInfo = bestBorrow?.[slot];

  if (!marketInfo?.id?.startsWith('morpho:')) {
    return null;
  }

  const provider = lendingProviderManager.providerMap[marketInfo.id];
  if (!provider) {
    return null;
  }

  // Read position data from provider (position is not a property, must call readPosition())
  try {
    const position = provider.readPosition();
    if (!position?.borrowShares) {
      console.warn(`[getMorphoBorrowShares] No borrowShares found for slot ${slot}, marketId: ${marketInfo.id}`);
    }
    return position?.borrowShares || null;
  } catch (error) {
    console.error(`[getMorphoBorrowShares] Failed to read position for slot ${slot}:`, error.message);
    return null;
  }
}
