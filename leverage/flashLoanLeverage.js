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
import { address } from '../config/addressConfig.js';
import {
  FlashLoanExecutor,
  LendingProtocol,
  ContributionScenario,
  ensureCreditDelegation,
  ensureATokenApproval,
  ensureMorphoAuthorization,
  selectBestFlashLoanProvider,
  FLASH_LOAN_ADDRESSES,
} from './flashLoan/index.js';

/**
 * Execute flash loan leverage operation
 *
 * @param {Object} params
 * @param {string} params.targetSlot - 'token0' or 'token1'
 * @param {Object} params.tokenPair - TokenPair instance
 * @param {Object} params.tokenContracts - Token contracts
 * @param {Object} params.lendingProviderManager - LendingProviderManager instance
 * @param {ethers.Wallet} params.signingWallet - Wallet for signing
 * @param {string} params.chain - Chain name
 * @param {string} params.flashLoanExecutorAddress - FlashLoanExecutor contract address
 * @param {number} params.signalPrice - Current signal price (optional)
 * @param {string} params.slippageMethod - 'adaptive' or 'targetBps' (optional)
 * @param {number} params.meanPrice - Mean price for targetBps mode (optional)
 * @param {number} params.executionFloorBps - Execution floor BPS (optional)
 * @param {string} params.action - Trading action: TOKEN0_LEVERAGE or TOKEN1_LEVERAGE (optional, derived from targetSlot if not provided)
 * @returns {Promise<{txHash: string, receipt: Object}>}
 */
export async function flashLoanLeverage({
  targetSlot,
  tokenPair,
  tokenContracts,
  lendingProviderManager,
  signingWallet,
  chain,
  flashLoanExecutorAddress,
  signalPrice = null,
  // Slippage configuration for targetBps mode
  slippageMethod = 'adaptive',
  meanPrice = null,
  executionFloorBps = null,
  action = null,
  // Force specific flash loan provider ('balancer' or 'morpho')
  forceFlashLoanProvider = null,
  // Specific aggregator protocols to use (e.g., ['KyberSwap'])
  protocols = null,
}) {
  console.log(`[FlashLoan Leverage] Starting leverage for ${targetSlot}...`);

  // Derive action from targetSlot if not provided
  const leverageAction = action || (targetSlot === 'token0' ? 'TOKEN0_LEVERAGE' : 'TOKEN1_LEVERAGE');

  // Get token info
  const debtSlot = targetSlot === 'token0' ? 'token1' : 'token0';
  const collateralToken = tokenContracts.addresses[targetSlot];
  const debtToken = tokenContracts.addresses[debtSlot];
  const collateralDecimals = targetSlot === 'token0' ? tokenContracts.token0Decimals : tokenContracts.token1Decimals;
  const debtDecimals = debtSlot === 'token0' ? tokenContracts.token0Decimals : tokenContracts.token1Decimals;

  // Determine lending protocol from provider manager
  const bestLending = lendingProviderManager.bestMarkets.bestLending;
  const lendingMarketInfo = bestLending?.[targetSlot];
  if (!lendingMarketInfo) {
    throw new Error(`[FlashLoan Leverage] No lending market configured for ${targetSlot}`);
  }

  // Determine protocol type from market ID - require explicit prefix
  if (!lendingMarketInfo.id) {
    throw new Error(`[FlashLoan Leverage] Missing market ID for ${targetSlot}`);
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
  const position = lendingProviderManager.totalPosition;
  const tradingLtvs = lendingProviderManager.getActiveMarketTradingLtv();
  const tradingLtv = tradingLtvs[targetSlot];

  if (!tradingLtv) {
    throw new Error(`[FlashLoan Leverage] No trading LTV configured for ${targetSlot}`);
  }

  console.log(`[FlashLoan Leverage] Trading LTV: ${tradingLtv * 100}%`);

  // Calculate net asset value and flash loan amount
  // netAssetValue = (wallet + collateral + asset - debt) in collateral token terms
  const collateralPos = position[targetSlot];
  const debtPos = position[debtSlot];

  const walletBalance = await tokenContracts[targetSlot].balanceOf(signingWallet.address);
  const walletBalanceNum = Number(ethers.formatUnits(walletBalance, collateralDecimals));

  // Get prices - required for trading calculations
  if (collateralPos?.usdPrice == null) {
    throw new Error(`[FlashLoan Leverage] Missing USD price for collateral (${targetSlot})`);
  }
  if (debtPos?.usdPrice == null) {
    throw new Error(`[FlashLoan Leverage] Missing USD price for debt (${debtSlot})`);
  }
  const collateralPriceUsd = Number(collateralPos.usdPrice);
  const debtPriceUsd = Number(debtPos.usdPrice);

  if (debtPriceUsd <= 0) {
    throw new Error(`[FlashLoan Leverage] Invalid debt price: ${debtPriceUsd}`);
  }

  // Calculate net value in USD (subtract existing debt in the OTHER slot)
  // Existing debt reduces the net equity available for leverage
  const existingDebtValue = Number(debtPos.debt || 0) * debtPriceUsd;
  const collateralValueUsd = walletBalanceNum * collateralPriceUsd +
    Number(collateralPos.collateral || 0) * collateralPriceUsd +
    Number(collateralPos.asset || 0) * collateralPriceUsd -
    existingDebtValue;

  if (!Number.isFinite(collateralValueUsd) || collateralValueUsd <= 0) {
    throw new Error(`[FlashLoan Leverage] Invalid net collateral value: $${collateralValueUsd.toFixed(2)} (may be underwater)`);
  }

  // Calculate target leverage (tradingLtv determines max leverage)
  // leverage = 1 / (1 - LTV)
  // For LTV of 0.8, leverage = 1 / 0.2 = 5x
  const maxLeverage = 1 / (1 - tradingLtv);

  // Flash loan amount = (targetCollateral * LTV) in debt token terms
  // targetCollateral = currentCollateral * leverage
  // We need to borrow enough to reach tradingLtv
  const targetCollateralUsd = collateralValueUsd * maxLeverage;
  const flashLoanAmountUsd = targetCollateralUsd * tradingLtv;
  const flashLoanAmount = flashLoanAmountUsd / debtPriceUsd;

  if (!Number.isFinite(flashLoanAmount) || flashLoanAmount <= 0) {
    throw new Error(`[FlashLoan Leverage] Invalid flash loan amount: ${flashLoanAmount}`);
  }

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

  // Detect contribution from wallet
  let contribution = null;
  if (walletBalance > 0n) {
    // User has collateral token in wallet - Scenario B
    contribution = {
      token: collateralToken,
      amount: walletBalance.toString(),
      scenario: ContributionScenario.COLLATERAL_TOKEN,
    };
    console.log(`[FlashLoan Leverage] Contributing ${ethers.formatUnits(walletBalance, collateralDecimals)} collateral from wallet`);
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
  const collateralInfo = tokenPair.get(targetSlot);
  const debtInfo = tokenPair.get(debtSlot);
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
    executionFloorBps,
    action: leverageAction,
  };

  // Create executor and execute
  const executor = new FlashLoanExecutor(flashLoanExecutorAddress, signingWallet);

  // Build Morpho params if needed
  const morphoMarketParams = protocolType === 'morpho' ? getMorphoMarketParams(lendingProviderManager, targetSlot) : null;

  const result = await executor.leverage({
    chain,
    flashLoanProvider: providerResult.provider,
    lendingProtocol,
    debtToken,
    collateralToken,
    flashLoanAmount: flashLoanAmountWei.toString(),
    contribution,
    morphoMarketParams,
    swapMeta,
    protocols,
    slippageMethod,
    meanPrice,
    executionFloorBps,
    action: leverageAction,
  });

  console.log(`[FlashLoan Leverage] Completed: ${result.txHash}`);
  return result;
}

/**
 * Execute flash loan deleverage operation
 *
 * @param {Object} params
 * @param {string} params.collateralSlot - 'token0' or 'token1'
 * @param {Object} params.tokenPair - TokenPair instance
 * @param {Object} params.tokenContracts - Token contracts
 * @param {Object} params.lendingProviderManager - LendingProviderManager instance
 * @param {ethers.Wallet} params.signingWallet - Wallet for signing
 * @param {string} params.chain - Chain name
 * @param {string} params.flashLoanExecutorAddress - FlashLoanExecutor contract address
 * @param {number} params.signalPrice - Current signal price (optional)
 * @param {string} params.slippageMethod - 'adaptive' or 'targetBps' (optional)
 * @param {number} params.meanPrice - Mean price for targetBps mode (optional)
 * @param {number} params.executionFloorBps - Execution floor BPS (optional)
 * @param {string} params.action - Trading action: TOKEN0_DELEVERAGE or TOKEN1_DELEVERAGE (optional, derived from collateralSlot if not provided)
 * @returns {Promise<{txHash: string, receipt: Object}>}
 */
export async function flashLoanDeleverage({
  collateralSlot,
  tokenPair,
  tokenContracts,
  lendingProviderManager,
  signingWallet,
  chain,
  flashLoanExecutorAddress,
  signalPrice = null,
  // Slippage configuration for targetBps mode
  slippageMethod = 'adaptive',
  meanPrice = null,
  executionFloorBps = null,
  action = null,
}) {
  console.log(`[FlashLoan Deleverage] Starting deleverage for ${collateralSlot}...`);

  // Derive action from collateralSlot if not provided
  const deleverageAction = action || (collateralSlot === 'token0' ? 'TOKEN0_DELEVERAGE' : 'TOKEN1_DELEVERAGE');

  // Get token info
  const debtSlot = collateralSlot === 'token0' ? 'token1' : 'token0';
  const collateralToken = tokenContracts.addresses[collateralSlot];
  const debtToken = tokenContracts.addresses[debtSlot];
  const collateralDecimals = collateralSlot === 'token0' ? tokenContracts.token0Decimals : tokenContracts.token1Decimals;
  const debtDecimals = debtSlot === 'token0' ? tokenContracts.token0Decimals : tokenContracts.token1Decimals;

  // Determine lending protocol from provider manager
  const bestLending = lendingProviderManager.bestMarkets.bestLending;
  const lendingMarketInfo = bestLending?.[collateralSlot];
  if (!lendingMarketInfo) {
    throw new Error(`[FlashLoan Deleverage] No lending market configured for ${collateralSlot}`);
  }

  // Determine protocol type from market ID - require explicit prefix
  if (!lendingMarketInfo.id) {
    throw new Error(`[FlashLoan Deleverage] Missing market ID for ${collateralSlot}`);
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
  const position = lendingProviderManager.totalPosition;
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

  if (!Number.isFinite(debtAmount) || debtAmount <= 0) {
    throw new Error(`[FlashLoan Deleverage] No debt to repay for ${collateralSlot}: ${debtAmount}`);
  }
  if (!Number.isFinite(collateralAmount) || collateralAmount <= 0) {
    throw new Error(`[FlashLoan Deleverage] No collateral to withdraw for ${collateralSlot}: ${collateralAmount}`);
  }

  console.log(`[FlashLoan Deleverage] Debt to repay: ${debtAmount}`);
  console.log(`[FlashLoan Deleverage] Collateral to withdraw: ${collateralAmount}`);

  // Flash loan needs to cover the full debt plus a small buffer for interest accrual
  const DEBT_BUFFER = 1.001; // 0.1% buffer for interest
  const flashLoanAmount = debtAmount * DEBT_BUFFER;

  if (!Number.isFinite(flashLoanAmount)) {
    throw new Error(`[FlashLoan Deleverage] Invalid flash loan amount: ${flashLoanAmount}`);
  }

  const flashLoanAmountWei = ethers.parseUnits(flashLoanAmount.toFixed(debtDecimals), debtDecimals);
  const collateralAmountWei = ethers.parseUnits(collateralAmount.toFixed(collateralDecimals), collateralDecimals);

  console.log(`[FlashLoan Deleverage] Flash loan amount: ${flashLoanAmount.toFixed(6)}`);

  // Auto-approve based on protocol
  const aavePoolAddress = address[chain]?.aave?.poolProxy;

  if (protocolType === 'aave') {
    if (!aavePoolAddress) {
      throw new Error(`[FlashLoan Deleverage] Aave pool proxy address not configured for chain: ${chain}`);
    }
    await ensureATokenApproval(collateralToken, flashLoanExecutorAddress, collateralAmountWei, signingWallet, aavePoolAddress);
  } else {
    const morphoAddress = FLASH_LOAN_ADDRESSES[chain]?.morphoBlue;
    if (!morphoAddress) {
      throw new Error(`[FlashLoan Deleverage] Morpho address not configured for chain: ${chain}`);
    }
    await ensureMorphoAuthorization(flashLoanExecutorAddress, morphoAddress, signingWallet);
  }

  // Select flash loan provider
  const providerResult = await selectBestFlashLoanProvider(
    debtToken,
    flashLoanAmountWei.toString(),
    chain,
    signingWallet.provider,
    debtDecimals
  );
  console.log(`[FlashLoan Deleverage] Using ${providerResult.providerName} flash loan provider`);

  // Build swap metadata - validate prices
  const collateralInfo = tokenPair.get(collateralSlot);
  const debtInfo = tokenPair.get(debtSlot);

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
    executionFloorBps,
    action: deleverageAction,
  };

  // Create executor and execute
  const executor = new FlashLoanExecutor(flashLoanExecutorAddress, signingWallet);

  // Build Morpho params if needed
  let morphoMarketParams = null;
  let morphoBorrowShares = null;

  if (protocolType === 'morpho') {
    morphoMarketParams = getMorphoMarketParams(lendingProviderManager, collateralSlot);
    // Get borrow shares from position for max repay
    morphoBorrowShares = getMorphoBorrowShares(lendingProviderManager, collateralSlot);
  }

  const result = await executor.deleverage({
    chain,
    flashLoanProvider: providerResult.provider,
    lendingProtocol,
    debtToken,
    collateralToken,
    flashLoanAmount: flashLoanAmountWei.toString(),
    collateralAmount: collateralAmountWei.toString(),
    repayMaxDebt: true,
    morphoMarketParams,
    morphoBorrowShares,
    swapMeta,
    slippageMethod,
    meanPrice,
    executionFloorBps,
    action: deleverageAction,
  });

  console.log(`[FlashLoan Deleverage] Completed: ${result.txHash}`);
  return result;
}

/**
 * Helper to get Morpho market params from lending provider manager
 */
function getMorphoMarketParams(lendingProviderManager, slot) {
  const bestLending = lendingProviderManager.bestMarkets.bestLending;
  const marketInfo = bestLending?.[slot];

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
  const bestLending = lendingProviderManager.bestMarkets.bestLending;
  const marketInfo = bestLending?.[slot];

  if (!marketInfo?.id?.startsWith('morpho:')) {
    return null;
  }

  const provider = lendingProviderManager.providerMap[marketInfo.id];
  if (!provider?.position) {
    return null;
  }

  // The borrow shares should be in the position data
  // This depends on how Morpho provider stores position
  return provider.position.borrowShares || null;
}
