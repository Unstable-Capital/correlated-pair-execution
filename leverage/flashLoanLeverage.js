/**
 * Flash Loan Leverage/Deleverage Wrapper
 *
 * High-level wrapper functions that integrate FlashLoanExecutor with
 * the main trading system. Handles:
 * - Protocol detection (Aave/Morpho/Compound V3/Euler/Fluid)
 * - Flash loan provider selection
 * - Position calculation
 * - Protocol-specific lendingExtraData encoding
 *
 * Note: Approvals (credit delegation, aToken, Morpho authorization,
 * Compound V3 allow, Euler EVC operator, Fluid vault auth) are handled
 * at startup by preApproveFlashLoan() in pairInitializer.js
 */

import { ethers } from 'ethers';
import {
  FlashLoanExecutor,
  LendingProtocol,
  SupplyProtocol,
  selectBestFlashLoanProvider,
  encodeMorphoMarketParams,
} from './flashLoan/index.js';
import {
  calculateLeverageUsdBased,
  calculateLeverageRatioBased,
  calculateDeleverageUsdBased,
  calculateDeleverageRatioBased,
} from './leverageCalculator.js';

// =============================================================================
// SHARED HELPER FUNCTIONS
// =============================================================================

/**
 * Detect lending protocol from provider manager
 * @returns {{ protocolType: 'aave' | 'morpho' | 'compoundV3' | 'euler' | 'fluid', lendingProtocol: LendingProtocol }}
 */
function detectLendingProtocol(lendingProviderManager, debtSlot, operationName) {
  const bestBorrow = lendingProviderManager.bestMarkets.bestBorrow;
  const lendingMarketInfo = bestBorrow?.[debtSlot];

  if (!lendingMarketInfo) {
    throw new Error(`[${operationName}] No lending market configured for borrowing ${debtSlot}`);
  }
  if (!lendingMarketInfo.id) {
    throw new Error(`[${operationName}] Missing market ID for borrowing ${debtSlot}`);
  }

  let protocolType;
  if (lendingMarketInfo.id.startsWith('aave:')) {
    protocolType = 'aave';
  } else if (lendingMarketInfo.id.startsWith('morpho:')) {
    protocolType = 'morpho';
  } else if (lendingMarketInfo.id.startsWith('compoundV3:')) {
    protocolType = 'compoundV3';
  } else if (lendingMarketInfo.id.startsWith('euler:')) {
    protocolType = 'euler';
  } else if (lendingMarketInfo.id.startsWith('fluid:')) {
    protocolType = 'fluid';
  } else {
    throw new Error(`[${operationName}] Unknown protocol prefix in market ID: ${lendingMarketInfo.id}`);
  }

  const PROTOCOL_MAP = {
    aave: LendingProtocol.AAVE,
    morpho: LendingProtocol.MORPHO,
    compoundV3: LendingProtocol.COMPOUND_V3,
    euler: LendingProtocol.EULER,
    fluid: LendingProtocol.FLUID,
  };
  const lendingProtocol = PROTOCOL_MAP[protocolType];
  if (lendingProtocol == null) {
    throw new Error(`[${operationName}] Unknown lending protocol: ${protocolType}`);
  }
  console.log(`[${operationName}] Using ${protocolType} lending protocol`);

  return { protocolType, lendingProtocol };
}

/**
 * Detect supply protocol from earning provider
 * @returns {{ supplyProtocol: SupplyProtocol, supplyAddress: string }}
 */
function detectSupplyProtocol(lendingProviderManager, tokenService, supplySlot, operationName) {
  const earningProviderInfo = lendingProviderManager.bestMarkets.bestEarning?.[supplySlot];
  if (!earningProviderInfo) {
    throw new Error(`[${operationName}] No earning provider configured for ${supplySlot}`);
  }

  const earningProvider = lendingProviderManager.providerMap[earningProviderInfo.id];
  let supplyProtocol, supplyAddress;

  if ((earningProvider?.protocol === 'morpho' || earningProvider?.protocol === 'euler') && earningProvider?.marketType === 'earning') {
    // Both Morpho MetaMorpho and Euler eVaults are ERC4626 — same SupplyProtocol path
    supplyProtocol = SupplyProtocol.MORPHO_VAULT;
    supplyAddress = earningProvider.vaultAddress;
    console.log(`[${operationName}] Supply: ${earningProvider.protocol} Vault (ERC4626) at ${supplyAddress}`);
  } else if (earningProvider?.protocol === 'aave') {
    supplyProtocol = SupplyProtocol.AAVE;
    supplyAddress = tokenService.getAddress(supplySlot);
    console.log(`[${operationName}] Supply: Aave (asset: ${supplyAddress})`);
  } else {
    throw new Error(`[${operationName}] Unknown earning provider type: ${earningProvider?.protocol}`);
  }

  return { supplyProtocol, supplyAddress };
}

/**
 * Encode lendingExtraData for the FlashLoanExecutor contract based on protocol type.
 *
 * Each lending protocol requires different auxiliary data passed to the Solidity contract:
 * - Aave: no extra data (0x)
 * - Morpho: encoded MarketParams struct (handled separately via encodeMorphoMarketParams)
 * - Compound V3: Comet contract address
 * - Euler: collateral vault address and borrow vault address
 * - Fluid: vault address + NFT ID (0 = new position)
 *
 * @param {string} protocolType - Protocol type key (aave, morpho, compoundV3, euler, fluid)
 * @param {Object} lendingProviderManager - Provider manager with providerMap and bestMarkets
 * @param {string} debtSlot - 'token0' or 'token1' (the borrow side slot)
 * @returns {string} ABI-encoded extra data bytes
 */
function encodeLendingExtraData(protocolType, lendingProviderManager, debtSlot) {
  const abiCoder = ethers.AbiCoder.defaultAbiCoder();

  if (protocolType === 'morpho') {
    const morphoMarketParams = getMorphoMarketParams(lendingProviderManager, debtSlot);
    if (!morphoMarketParams) {
      throw new Error(`[encodeLendingExtraData] Morpho market params not found for ${debtSlot}`);
    }
    return encodeMorphoMarketParams(morphoMarketParams);
  }

  // Get the provider instance for non-Morpho protocols
  const bestBorrow = lendingProviderManager.bestMarkets.bestBorrow;
  const marketInfo = bestBorrow?.[debtSlot];
  const provider = marketInfo?.id ? lendingProviderManager.providerMap[marketInfo.id] : null;

  if (protocolType === 'compoundV3') {
    if (!provider?.cometAddress) {
      throw new Error(`[encodeLendingExtraData] Compound V3 provider missing cometAddress for ${debtSlot}`);
    }
    return abiCoder.encode(['address'], [provider.cometAddress]);
  }

  if (protocolType === 'euler') {
    // Euler needs both collateral vault and borrow vault addresses.
    // The Solidity contract decodes them in _supplyCollateral and _borrow respectively.
    // Encode both so Solidity can decode what it needs from the shared extraData.
    if (!provider?.collateralVaultAddress || !provider?.borrowVaultAddress) {
      throw new Error(`[encodeLendingExtraData] Euler provider missing vault addresses for ${debtSlot}`);
    }
    return abiCoder.encode(
      ['address', 'address'],
      [provider.collateralVaultAddress, provider.borrowVaultAddress]
    );
  }

  if (protocolType === 'fluid') {
    if (!provider?.vaultAddress) {
      throw new Error(`[encodeLendingExtraData] Fluid provider missing vaultAddress for ${debtSlot}`);
    }
    // NFT ID: 0 = create new position, nonzero = modify existing position
    const nftId = provider.nftId ?? 0;
    return abiCoder.encode(['address', 'uint256'], [provider.vaultAddress, nftId]);
  }

  // Aave: no extra data needed
  return '0x';
}

/**
 * Encode lendingExtraData for deleverage operations (Morpho needs borrowShares for max repay).
 *
 * @param {string} protocolType - Protocol type key
 * @param {Object} lendingProviderManager - Provider manager
 * @param {string} debtSlot - Debt slot
 * @param {boolean} repayMaxDebt - Whether to repay max debt (Morpho needs borrowShares)
 * @returns {string} ABI-encoded extra data bytes
 */
function encodeLendingExtraDataForDeleverage(protocolType, lendingProviderManager, debtSlot, repayMaxDebt) {
  if (protocolType === 'morpho') {
    const morphoMarketParams = getMorphoMarketParams(lendingProviderManager, debtSlot);
    if (!morphoMarketParams) {
      throw new Error(`[encodeLendingExtraDataForDeleverage] Morpho market params not found for ${debtSlot}`);
    }

    if (repayMaxDebt) {
      const morphoBorrowShares = getMorphoBorrowShares(lendingProviderManager, debtSlot);
      if (!morphoBorrowShares) {
        throw new Error(`[encodeLendingExtraDataForDeleverage] Morpho borrowShares not found for ${debtSlot}. Cannot execute repayMaxDebt.`);
      }
      const abiCoder = ethers.AbiCoder.defaultAbiCoder();
      return abiCoder.encode(
        ['tuple(address,address,address,address,uint256)', 'uint256'],
        [[
          morphoMarketParams.loanToken,
          morphoMarketParams.collateralToken,
          morphoMarketParams.oracle,
          morphoMarketParams.irm,
          morphoMarketParams.lltv,
        ], morphoBorrowShares]
      );
    }
    return encodeMorphoMarketParams(morphoMarketParams);
  }

  // For all non-Morpho protocols, deleverage uses the same encoding as leverage
  return encodeLendingExtraData(protocolType, lendingProviderManager, debtSlot);
}

/**
 * Select flash loan provider (forced or best available)
 */
async function getFlashLoanProvider({
  forceFlashLoanProvider,
  lendingProviderManager,
  debtSlot,
  debtToken,
  flashLoanAmountWei,
  chain,
  provider,
  debtDecimals,
  operationName,
}) {
  const { FlashLoanProvider } = await import('./flashLoan/executor.js');

  if (forceFlashLoanProvider) {
    const forcedProvider = forceFlashLoanProvider.toLowerCase() === 'balancer'
      ? FlashLoanProvider.BALANCER
      : FlashLoanProvider.MORPHO;
    const providerName = forceFlashLoanProvider.toLowerCase() === 'balancer' ? 'Balancer' : 'Morpho';
    console.log(`[${operationName}] Forcing ${providerName} flash loan provider`);
    return { provider: forcedProvider, providerName, liquidity: 0n };
  }

  const cachedLiquidity = lendingProviderManager.getFlashLoanLiquidity?.(debtSlot);
  const result = await selectBestFlashLoanProvider(
    debtToken,
    flashLoanAmountWei.toString(),
    chain,
    provider,
    debtDecimals,
    cachedLiquidity
  );
  console.log(`[${operationName}] Using ${result.providerName} flash loan provider`);
  return result;
}

/**
 * Compute Oracle-DEX spread adjusted trading LTV.
 * Accounts for the difference between oracle price and DEX mid-price.
 *
 * Spread is bidirectional:
 * - Positive spread (adverse): DEX gives less collateral per debt than oracle expects → lower LTV
 * - Negative spread (favorable): DEX gives more collateral per debt than oracle expects → higher LTV
 *
 * @param {Object} params
 * @param {number} params.tradingLtv - Raw trading LTV from lending provider
 * @param {number|null} params.signalPrice - DEX mid-price in token1/token0 terms
 * @param {string} params.targetSlot - 'token0' or 'token1' (collateral side)
 * @param {number} params.collateralPriceUsd - Oracle USD price of collateral
 * @param {number} params.debtPriceUsd - Oracle USD price of debt
 * @param {string} params.operationName - For log prefix
 * @returns {number} Adjusted trading LTV
 */
function computeSpreadAdjustedLtv({ tradingLtv, signalPrice, targetSlot, collateralPriceUsd, debtPriceUsd, operationName }) {
  if (signalPrice == null) return tradingLtv;

  // Oracle-implied swap rate: collateral tokens per debt token
  const oracleSwapRate = debtPriceUsd / collateralPriceUsd;

  // DEX swap rate: collateral tokens per debt token (from mid-price)
  // signalPrice is token1/token0. Direction depends on which token is collateral.
  const dexSwapRate = targetSlot === 'token0'
    ? 1 / signalPrice    // collateral=token0, debt=token1: token0/token1 = 1/signalPrice
    : signalPrice;        // collateral=token1, debt=token0: token1/token0 = signalPrice

  // Spread: positive = adverse (DEX gives less collateral), negative = favorable
  const oracleDexSpread = (oracleSwapRate / dexSwapRate) - 1;

  // Only apply adverse adjustments (reduce LTV when DEX gives less than oracle).
  // Favorable spread (DEX gives more) doesn't warrant increasing LTV above tradingLtv —
  // tradingLtv already incorporates roundingMargin, and the spread could flip by tx time.
  const adjustedTradingLtv = oracleDexSpread > 0
    ? tradingLtv * (1 - oracleDexSpread)
    : tradingLtv;

  if (Math.abs(oracleDexSpread) > 0.05) {
    console.warn(`[${operationName}] WARNING: Oracle-DEX spread ${(oracleDexSpread * 100).toFixed(2)}% exceeds 5%`);
  }
  console.log(`[${operationName}] Oracle-DEX spread: ${(oracleDexSpread * 100).toFixed(4)}%, Adjusted tradingLtv: ${(adjustedTradingLtv * 100).toFixed(2)}% (raw: ${(tradingLtv * 100).toFixed(2)}%)`);

  return adjustedTradingLtv;
}

/**
 * Build swap metadata for aggregator
 */
function buildSwapMeta({
  fromDecimals,
  fromSymbol,
  fromPriceUsd,
  toDecimals,
  toSymbol,
  toPriceUsd,
  slippageMethod,
  meanPrice,
  executionSignalBpsDiff,
  thresholdMethod,
  signalBps,
  signalThresholdPrice,
  signal,
  action,
  poolAddress,
  gasFetchPromise,
  nativeTokenPriceUsdPromise,
  quoteNetGas,
  // LTV safety check data (for executor post-quote validation)
  maxBorrowLtv = null,
  existingCollateralUsd = 0,
  existingDebtUsd = 0,
  // Pair index for IP pool binding
  pairIndex = null,
}) {
  return {
    fromDecimals,
    fromSymbol,
    fromPriceUsd,
    toDecimals,
    toSymbol,
    toPriceUsd,
    slippageMethod,
    meanPrice,
    executionSignalBpsDiff,
    thresholdMethod,
    signalBps,
    signalThresholdPrice,
    signal,
    action,
    poolAddress,
    gasFetchPromise,
    nativeTokenPriceUsdPromise,
    quoteNetGas,
    maxBorrowLtv,
    existingCollateralUsd,
    existingDebtUsd,
    pairIndex,
  };
}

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
  // Pre-fetched gas data promise (from SignalExecutor, runs in parallel with quote fetching)
  gasFetchPromise = null,
  // Uniswap pool address for informational direct quote comparison
  poolAddress = null,
  // Pre-fetched Chainlink ETH/USD promise for net-of-gas quote ranking
  nativeTokenPriceUsdPromise = null,
  quoteNetGas = false,
  // Pair index for IP pool binding
  pairIndex = null,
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
  const { protocolType, lendingProtocol } = detectLendingProtocol(
    lendingProviderManager, debtSlot, 'FlashLoan Leverage'
  );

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
  const collateralWallet = walletPosition[targetSlot];
  const debtWallet = walletPosition[debtSlot];
  const collateralWalletNum = collateralWallet.wallet;
  const debtWalletNum = debtWallet.wallet;

  // Get provider-specific position data for Morpho oracle price
  // readLendingPosition uses bestBorrow[slot], so pass debtSlot to get the right market
  const providerPositionData = lendingProviderManager.readLendingPosition(debtSlot);
  const providerPos = providerPositionData?.position;
  const morphoOracle = providerPos?.morphoOracle;

  // USD prices: prefer the borrow provider's own oracle prices over the merged aggregate,
  // which can mix USD and relative prices from different protocols
  const providerCollUsd = Number(providerPos?.[targetSlot]?.usdPrice ?? 0);
  const providerDebtUsd = Number(providerPos?.[debtSlot]?.usdPrice ?? 0);
  const collateralPriceUsd = providerCollUsd > 0 ? providerCollUsd : Number(collateralPos?.usdPrice ?? 0);
  const debtPriceUsd = providerDebtUsd > 0 ? providerDebtUsd : Number(debtPos?.usdPrice ?? 0);
  if (!Number.isFinite(collateralPriceUsd) || collateralPriceUsd <= 0) {
    throw new Error(`[FlashLoan Leverage] Missing USD price for collateral (${targetSlot})`);
  }
  if (!Number.isFinite(debtPriceUsd) || debtPriceUsd <= 0) {
    throw new Error(`[FlashLoan Leverage] Missing USD price for debt (${debtSlot})`);
  }

  // Oracle-DEX spread adjustment for tradingLtv
  const adjustedTradingLtv = computeSpreadAdjustedLtv({
    tradingLtv, signalPrice, targetSlot, collateralPriceUsd, debtPriceUsd,
    operationName: 'FlashLoan Leverage',
  });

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
      tradingLtv: adjustedTradingLtv,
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
      tradingLtv: adjustedTradingLtv,
    });

    flashLoanAmount = leverageResult.flashLoanAmount;
    console.log(`[FlashLoan Leverage] USD-based: Target debt: $${leverageResult.targetDebtUsd.toFixed(2)}, Existing: $${leverageResult.existingDebtUsd.toFixed(2)}, Additional: $${leverageResult.additionalDebtUsd.toFixed(2)}`);
  }

  console.log(`[FlashLoan Leverage] Max leverage: ${leverageResult.maxLeverage.toFixed(2)}x`);

  const flashLoanAmountWei = ethers.parseUnits(flashLoanAmount.toFixed(debtDecimals), debtDecimals);

  console.log(`[FlashLoan Leverage] Flash loan amount: ${flashLoanAmount.toFixed(6)} (${ethers.formatUnits(flashLoanAmountWei, debtDecimals)})`);

  // Note: Approvals (credit delegation for Aave, authorization for Morpho) are handled
  // at startup by preApproveFlashLoan() - no runtime approval checks needed

  // Detect contributions from wallet - both tokens can be contributed
  // Debt token is added before swap (increases swap input)
  // Collateral token is added after swap (increases deposit amount)
  // Use raw wei from cache to avoid Number precision loss
  const debtContribution = debtWallet.walletWei || "0";
  const collateralContribution = collateralWallet.walletWei || "0";

  if (BigInt(debtContribution) > 0n) {
    console.log(`[FlashLoan Leverage] Contributing ${ethers.formatUnits(debtContribution, debtDecimals)} debt token from wallet (will be swapped to collateral)`);
  }
  if (BigInt(collateralContribution) > 0n) {
    console.log(`[FlashLoan Leverage] Contributing ${ethers.formatUnits(collateralContribution, collateralDecimals)} collateral from wallet (will be added to deposit)`);
  }

  // Select flash loan provider
  const providerResult = await getFlashLoanProvider({
    forceFlashLoanProvider,
    lendingProviderManager,
    debtSlot,
    debtToken,
    flashLoanAmountWei,
    chain,
    provider: signingWallet.provider,
    debtDecimals,
    operationName: 'FlashLoan Leverage',
  });

  // LTV safety check data: use protocol's raw borrow LTV as ceiling (not tradingLtv or targetLtv)
  const protocolBorrowLtvs = lendingProviderManager.getActiveMarketProtocolBorrowLtv();
  const maxBorrowLtv = protocolBorrowLtvs[debtSlot];
  const existingCollateralUsd = Number(collateralPos.collateral ?? 0) * collateralPriceUsd;
  const existingDebtUsd = Number(debtPos.debt ?? 0) * debtPriceUsd;

  // Build swap metadata (promises are passed through, awaited in getComparedQuotes after quote fetching)
  const collateralInfo = tokenService.get(targetSlot);
  const debtInfo = tokenService.get(debtSlot);
  const swapMeta = buildSwapMeta({
    fromDecimals: debtDecimals,
    fromSymbol: debtInfo.symbol,
    fromPriceUsd: debtPriceUsd,
    toDecimals: collateralDecimals,
    toSymbol: collateralInfo.symbol,
    toPriceUsd: collateralPriceUsd,
    slippageMethod,
    meanPrice,
    executionSignalBpsDiff,
    thresholdMethod,
    signalBps,
    signalThresholdPrice,
    signal,
    action: leverageAction,
    poolAddress,
    gasFetchPromise,
    nativeTokenPriceUsdPromise,
    quoteNetGas,
    maxBorrowLtv,
    existingCollateralUsd,
    existingDebtUsd,
    pairIndex,
  });

  // Create executor and execute
  const executor = new FlashLoanExecutor(flashLoanExecutorAddress, signingWallet);

  // Encode protocol-specific lending extra data
  const lendingExtraData = encodeLendingExtraData(protocolType, lendingProviderManager, debtSlot);

  const result = await executor.leverage({
    chain,
    flashLoanProvider: providerResult.provider,
    lendingProtocol,
    debtToken,
    collateralToken,
    flashLoanAmount: flashLoanAmountWei.toString(),
    debtContribution,
    collateralContribution,
    lendingExtraData,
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
    gasFetchPromise,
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
  // Pre-fetched gas data promise (from SignalExecutor, runs in parallel with quote fetching)
  gasFetchPromise = null,
  // Uniswap pool address for informational direct quote comparison
  poolAddress = null,
  // Pre-fetched Chainlink ETH/USD promise for net-of-gas quote ranking
  nativeTokenPriceUsdPromise = null,
  quoteNetGas = false,
  pairIndex = null,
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
  const { protocolType, lendingProtocol } = detectLendingProtocol(
    lendingProviderManager, debtSlot, 'FlashLoan Deleverage'
  );

  // Get current position
  const position = lendingProviderManager.readAggregatedPosition({ userAddress: signingWallet.address });
  const collateralPos = position[collateralSlot];
  const debtPos = position[debtSlot];

  // Provider-specific position for oracle prices
  const providerPositionData = lendingProviderManager.readLendingPosition(debtSlot);
  const providerPos = providerPositionData?.position;
  const morphoOracle = providerPos?.morphoOracle;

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
    const providerCollPrice = Number(providerPos?.[collateralSlot]?.usdPrice ?? 0);
    const collateralPriceUsd = providerCollPrice > 0 ? providerCollPrice : Number(collateralPos?.usdPrice ?? 0);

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

  // Flash loan needs to cover the full debt plus buffer for interest accrual
  const DEBT_BUFFER = 1.01; // 1% buffer for interest
  const flashLoanAmount = debtAmount * DEBT_BUFFER;

  if (!Number.isFinite(flashLoanAmount)) {
    throw new Error(`[FlashLoan Deleverage] Invalid flash loan amount: ${flashLoanAmount}`);
  }

  const flashLoanAmountWei = ethers.parseUnits(flashLoanAmount.toFixed(debtDecimals), debtDecimals);
  // Use MaxUint256 for collateral withdrawal to avoid dust from precision loss
  const collateralAmountWei = ethers.MaxUint256;
  // Pass expected amount for accurate swap quote (critical for proper deleverage)
  // Use raw wei from position to avoid Number precision loss (Rule 5)
  if (!collateralPos.collateralWei) {
    throw new Error(`[FlashLoan Deleverage] Missing collateralWei for ${collateralSlot}. Provider must store raw wei values.`);
  }
  const expectedCollateralWei = BigInt(collateralPos.collateralWei);

  console.log(`[FlashLoan Deleverage] Flash loan amount: ${flashLoanAmount.toFixed(6)}`);

  // Note: Approvals (aToken approval for Aave, authorization for Morpho) are handled
  // at startup by preApproveFlashLoan() - no runtime approval checks needed

  // Select flash loan provider
  const providerResult = await getFlashLoanProvider({
    forceFlashLoanProvider,
    lendingProviderManager,
    debtSlot,
    debtToken,
    flashLoanAmountWei,
    chain,
    provider: signingWallet.provider,
    debtDecimals,
    operationName: 'FlashLoan Deleverage',
  });

  // Validate prices for swap metadata
  const collateralInfo = tokenService.get(collateralSlot);
  const debtInfo = tokenService.get(debtSlot);

  const provCollUsd = Number(providerPos?.[collateralSlot]?.usdPrice ?? 0);
  const provDebtUsd = Number(providerPos?.[debtSlot]?.usdPrice ?? 0);
  const collateralPriceUsd = provCollUsd > 0 ? provCollUsd : Number(collateralPos?.usdPrice ?? 0);
  const debtPriceUsd = provDebtUsd > 0 ? provDebtUsd : Number(debtPos?.usdPrice ?? 0);
  if (!Number.isFinite(collateralPriceUsd) || collateralPriceUsd <= 0) {
    throw new Error(`[FlashLoan Deleverage] Missing USD price for collateral (${collateralSlot})`);
  }
  if (!Number.isFinite(debtPriceUsd) || debtPriceUsd <= 0) {
    throw new Error(`[FlashLoan Deleverage] Missing USD price for debt (${debtSlot})`);
  }

  // Build swap metadata (promises are passed through, awaited in getComparedQuotes after quote fetching)
  const swapMeta = buildSwapMeta({
    fromDecimals: collateralDecimals,
    fromSymbol: collateralInfo.symbol,
    fromPriceUsd: collateralPriceUsd,
    toDecimals: debtDecimals,
    toSymbol: debtInfo.symbol,
    toPriceUsd: debtPriceUsd,
    slippageMethod,
    meanPrice,
    executionSignalBpsDiff,
    thresholdMethod,
    signalBps,
    signalThresholdPrice,
    signal,
    action: deleverageAction,
    poolAddress,
    gasFetchPromise,
    nativeTokenPriceUsdPromise,
    quoteNetGas,
    pairIndex,
  });

  // Create executor and execute
  const executor = new FlashLoanExecutor(flashLoanExecutorAddress, signingWallet);

  // Encode protocol-specific lending extra data (Morpho deleverage includes borrowShares for max repay)
  const lendingExtraData = encodeLendingExtraDataForDeleverage(
    protocolType, lendingProviderManager, debtSlot, /* repayMaxDebt */ true
  );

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
    lendingExtraData,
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
    gasFetchPromise,
  });

  console.log(`[FlashLoan Deleverage] Completed: ${result.txHash}`);
  return result;
}

/**
 * Execute combined withdraw from supply + flash loan leverage operation (atomic)
 *
 * Withdraws from the active supply position (Morpho vault or Aave) and uses
 * the proceeds as contribution for the leverage operation, all in a single transaction.
 *
 * @param {Object} params
 * @param {string} params.targetSlot - 'token0' or 'token1' (target leverage position)
 * @param {import('../services/TokenService.js').TokenService} params.tokenService - Token service
 * @param {Object} params.lendingProviderManager - LendingProviderManager instance
 * @param {ethers.Wallet} params.signingWallet - Wallet for signing
 * @param {string} params.chain - Chain name
 * @param {string} params.flashLoanExecutorAddress - FlashLoanExecutor contract address
 * @param {string} [params.slippageMethod='adaptive'] - Slippage method
 * @param {number} [params.meanPrice=null] - Mean price for targetBps mode
 * @param {number} [params.executionSignalBpsDiff=null] - BPS adjustment from signal
 * @param {string} [params.thresholdMethod='bps'] - Signal threshold method
 * @param {number} [params.signalBps=0] - Signal BPS for BPS threshold mode
 * @param {number} [params.signalThresholdPrice=null] - Signal threshold price
 * @param {string} [params.signal=null] - Signal type
 * @param {string} [params.action=null] - Trading action
 * @param {string} [params.forceFlashLoanProvider=null] - Force specific provider
 * @param {string[]} [params.protocols=null] - Specific aggregator protocols
 * @param {boolean} [params.estimateGas=false] - Whether to estimate gas
 * @returns {Promise<{txHash: string, receipt: Object}>}
 */
export async function flashLoanWithdrawAndLeverage({
  targetSlot,
  tokenService,
  lendingProviderManager,
  signingWallet,
  chain,
  flashLoanExecutorAddress,
  signalPrice = null,
  slippageMethod = 'adaptive',
  meanPrice = null,
  executionSignalBpsDiff = null,
  thresholdMethod = 'bps',
  signalBps = 0,
  signalThresholdPrice = null,
  signal = null,
  action = null,
  forceFlashLoanProvider = null,
  protocols = null,
  estimateGas = false,
  gasFetchPromise = null,
  poolAddress = null,
  nativeTokenPriceUsdPromise = null,
  quoteNetGas = false,
  pairIndex = null,
}) {
  console.log(`[FlashLoan WithdrawAndLeverage] Starting combined operation for ${targetSlot}...`);

  const leverageAction = action || (targetSlot === 'token0' ? 'LONG_TOKEN0' : 'LONG_TOKEN1');

  // Get token info
  const debtSlot = targetSlot === 'token0' ? 'token1' : 'token0';
  const collateralToken = tokenService.getAddress(targetSlot);
  const debtToken = tokenService.getAddress(debtSlot);
  const collateralDecimals = tokenService.getDecimals(targetSlot);
  const debtDecimals = tokenService.getDecimals(debtSlot);

  // Determine active supply position from cached position data
  const position = lendingProviderManager.readAggregatedPosition({ userAddress: signingWallet.address });
  const token0Asset = Number(position.token0?.asset ?? 0);
  const token1Asset = Number(position.token1?.asset ?? 0);

  let supplySlot;
  if (token0Asset > 0) {
    supplySlot = 'token0';
  } else if (token1Asset > 0) {
    supplySlot = 'token1';
  } else {
    throw new Error('[FlashLoan WithdrawAndLeverage] No active supply position found');
  }
  console.log(`[FlashLoan WithdrawAndLeverage] Active supply position: ${supplySlot}`);

  // Determine supply protocol and address
  const { supplyProtocol, supplyAddress } = detectSupplyProtocol(
    lendingProviderManager, tokenService, supplySlot, 'FlashLoan WithdrawAndLeverage'
  );

  // Determine lending protocol for the leveraged position
  const { protocolType, lendingProtocol } = detectLendingProtocol(
    lendingProviderManager, debtSlot, 'FlashLoan WithdrawAndLeverage'
  );

  // Get trading LTV and calculate flash loan amount
  const tradingLtvs = lendingProviderManager.getActiveMarketTradingLtv();
  const tradingLtv = tradingLtvs[debtSlot];
  if (!tradingLtv) {
    throw new Error(`[FlashLoan WithdrawAndLeverage] No trading LTV for borrowing ${debtSlot}`);
  }

  // Get wallet position (already cached)
  const walletPosition = tokenService.readPosition({ userAddress: signingWallet.address });
  const collateralWallet = walletPosition[targetSlot]?.wallet ?? 0;
  const debtWallet = walletPosition[debtSlot]?.wallet ?? 0;

  // Include supply position value in NAV calculation
  const supplyAssetValue = position[supplySlot]?.asset ?? 0;

  // Get price info — prefer borrow provider's own oracle prices
  const collateralPos = position[targetSlot];
  const debtPos = position[debtSlot];
  const providerPositionData = lendingProviderManager.readLendingPosition(debtSlot);
  const providerPos = providerPositionData?.position;
  const morphoOracle = providerPos?.morphoOracle;
  const provCollUsd = Number(providerPos?.[targetSlot]?.usdPrice ?? 0);
  const provDebtUsd = Number(providerPos?.[debtSlot]?.usdPrice ?? 0);
  const collateralPriceUsd = provCollUsd > 0 ? provCollUsd : Number(collateralPos?.usdPrice ?? 0);
  const debtPriceUsd = provDebtUsd > 0 ? provDebtUsd : Number(debtPos?.usdPrice ?? 0);
  if (!Number.isFinite(collateralPriceUsd) || collateralPriceUsd <= 0 || !Number.isFinite(debtPriceUsd) || debtPriceUsd <= 0) {
    throw new Error('[FlashLoan WithdrawAndLeverage] Missing USD prices');
  }

  // Oracle-DEX spread adjustment for tradingLtv
  const adjustedTradingLtv = computeSpreadAdjustedLtv({
    tradingLtv, signalPrice, targetSlot, collateralPriceUsd, debtPriceUsd,
    operationName: 'FlashLoan WithdrawAndLeverage',
  });

  // Calculate flash loan amount (supply value contributes to NAV)
  // The supply will be withdrawn and contribute to either debt or collateral side
  const collateralAmountNum = Number(collateralPos?.collateral ?? 0);
  const debtAmountNum = Number(debtPos?.debt ?? 0);

  // Supply token converts to contribution - add to wallet value of that token
  let adjustedWalletCollateral = collateralWallet;
  let adjustedWalletDebt = debtWallet;
  if (supplySlot === targetSlot) {
    adjustedWalletCollateral += supplyAssetValue; // supply token = collateral
  } else {
    adjustedWalletDebt += supplyAssetValue; // supply token = debt
  }

  let flashLoanAmount;
  if (protocolType === 'morpho' && morphoOracle?.price) {
    const leverageResult = calculateLeverageRatioBased({
      collateralAmount: collateralAmountNum,
      debtAmount: debtAmountNum,
      walletCollateral: adjustedWalletCollateral,
      walletDebt: adjustedWalletDebt,
      oraclePrice: morphoOracle.price,
      tradingLtv: adjustedTradingLtv,
    });
    flashLoanAmount = leverageResult.flashLoanAmount;
  } else {
    const leverageResult = calculateLeverageUsdBased({
      collateralAmount: collateralAmountNum,
      debtAmount: debtAmountNum,
      walletCollateral: adjustedWalletCollateral,
      walletDebt: adjustedWalletDebt,
      collateralPriceUsd,
      debtPriceUsd,
      tradingLtv: adjustedTradingLtv,
    });
    flashLoanAmount = leverageResult.flashLoanAmount;
  }

  if (!Number.isFinite(flashLoanAmount) || flashLoanAmount <= 0) {
    throw new Error(`[FlashLoan WithdrawAndLeverage] Invalid flash loan amount: ${flashLoanAmount}`);
  }

  const flashLoanAmountWei = ethers.parseUnits(flashLoanAmount.toFixed(debtDecimals), debtDecimals);
  console.log(`[FlashLoan WithdrawAndLeverage] Flash loan amount: ${flashLoanAmount.toFixed(6)}`);

  // Select flash loan provider
  const providerResult = await getFlashLoanProvider({
    forceFlashLoanProvider,
    lendingProviderManager,
    debtSlot,
    debtToken,
    flashLoanAmountWei,
    chain,
    provider: signingWallet.provider,
    debtDecimals,
    operationName: 'FlashLoan WithdrawAndLeverage',
  });

  // LTV safety check data: use protocol's raw borrow LTV as ceiling
  const protocolBorrowLtvs = lendingProviderManager.getActiveMarketProtocolBorrowLtv();
  const maxBorrowLtv = protocolBorrowLtvs[debtSlot];
  const existingCollateralUsd = Number(collateralPos.collateral ?? 0) * collateralPriceUsd;
  const existingDebtUsd = Number(debtPos.debt ?? 0) * debtPriceUsd;

  // Build swap metadata (promises are passed through, awaited in getComparedQuotes after quote fetching)
  const collateralInfo = tokenService.get(targetSlot);
  const debtInfo = tokenService.get(debtSlot);
  const swapMeta = buildSwapMeta({
    fromDecimals: debtDecimals,
    fromSymbol: debtInfo.symbol,
    fromPriceUsd: debtPriceUsd,
    toDecimals: collateralDecimals,
    toSymbol: collateralInfo.symbol,
    toPriceUsd: collateralPriceUsd,
    slippageMethod,
    meanPrice,
    executionSignalBpsDiff,
    thresholdMethod,
    signalBps,
    signalThresholdPrice,
    signal,
    action: leverageAction,
    poolAddress,
    gasFetchPromise,
    nativeTokenPriceUsdPromise,
    quoteNetGas,
    maxBorrowLtv,
    existingCollateralUsd,
    existingDebtUsd,
    pairIndex,
  });

  // Create executor and execute
  const executor = new FlashLoanExecutor(flashLoanExecutorAddress, signingWallet);

  // Encode protocol-specific lending extra data
  const lendingExtraData = encodeLendingExtraData(protocolType, lendingProviderManager, debtSlot);

  // Use raw wei supply balance from position data — avoids float precision loss.
  // CodeStandard Rule 5: use assetWei (BigInt string) for contract calls, not asset (float).
  // The actual withdrawn amount may differ slightly due to ERC4626 fee accrual between
  // cache read and on-chain execution. Any dust is swept back by _sweepRemainingTokens.
  const expectedWithdrawAmount = position[supplySlot]?.assetWei ?? '0';
  const supplyDecimals = tokenService.getDecimals(supplySlot);
  console.log(`[FlashLoan WithdrawAndLeverage] Expected withdraw: ${ethers.formatUnits(expectedWithdrawAmount, supplyDecimals)} (wei: ${expectedWithdrawAmount})`);

  // Get wallet contributions (already cached)
  const walletDebtContribution = walletPosition[debtSlot]?.walletWei || '0';
  const walletCollateralContribution = walletPosition[targetSlot]?.walletWei || '0';
  if (BigInt(walletDebtContribution) > 0n) {
    console.log(`[FlashLoan WithdrawAndLeverage] Wallet debt contribution: ${ethers.formatUnits(walletDebtContribution, debtDecimals)}`);
  }
  if (BigInt(walletCollateralContribution) > 0n) {
    console.log(`[FlashLoan WithdrawAndLeverage] Wallet collateral contribution: ${ethers.formatUnits(walletCollateralContribution, collateralDecimals)}`);
  }

  // Determine if supply contributes to debt side (before swap) or collateral side (after swap)
  const supplyIsDebtContribution = supplySlot !== targetSlot;

  const result = await executor.withdrawAndLeverage({
    chain,
    flashLoanProvider: providerResult.provider,
    lendingProtocol,
    supplyProtocol,
    supplyAddress,
    debtToken,
    collateralToken,
    flashLoanAmount: flashLoanAmountWei.toString(),
    expectedWithdrawAmount,
    supplyIsDebtContribution,
    walletDebtContribution,
    walletCollateralContribution,
    lendingExtraData,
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
    gasFetchPromise,
  });

  console.log(`[FlashLoan WithdrawAndLeverage] Completed: ${result.txHash}`);
  return result;
}

/**
 * Execute combined deleverage + supply operation (atomic)
 *
 * Deleverages the position and deposits the excess to supply position
 * (Morpho vault or Aave), all in a single transaction.
 *
 * @param {Object} params
 * @param {string} params.collateralSlot - 'token0' or 'token1' (current collateral position)
 * @param {import('../services/TokenService.js').TokenService} params.tokenService - Token service
 * @param {Object} params.lendingProviderManager - LendingProviderManager instance
 * @param {ethers.Wallet} params.signingWallet - Wallet for signing
 * @param {string} params.chain - Chain name
 * @param {string} params.flashLoanExecutorAddress - FlashLoanExecutor contract address
 * @param {string} [params.slippageMethod='adaptive'] - Slippage method
 * @param {number} [params.meanPrice=null] - Mean price for targetBps mode
 * @param {number} [params.executionSignalBpsDiff=null] - BPS adjustment from signal
 * @param {string} [params.thresholdMethod='bps'] - Signal threshold method
 * @param {number} [params.signalBps=0] - Signal BPS for BPS threshold mode
 * @param {number} [params.signalThresholdPrice=null] - Signal threshold price
 * @param {string} [params.signal=null] - Signal type
 * @param {string} [params.action=null] - Trading action
 * @param {string} [params.forceFlashLoanProvider=null] - Force specific provider
 * @param {boolean} [params.estimateGas=false] - Whether to estimate gas
 * @returns {Promise<{txHash: string, receipt: Object}>}
 */
export async function flashLoanDeleverageAndSupply({
  collateralSlot,
  tokenService,
  lendingProviderManager,
  signingWallet,
  chain,
  flashLoanExecutorAddress,
  slippageMethod = 'adaptive',
  meanPrice = null,
  executionSignalBpsDiff = null,
  thresholdMethod = 'bps',
  signalBps = 0,
  signalThresholdPrice = null,
  signal = null,
  action = null,
  forceFlashLoanProvider = null,
  estimateGas = false,
  gasFetchPromise = null,
  poolAddress = null,
  nativeTokenPriceUsdPromise = null,
  quoteNetGas = false,
  pairIndex = null,
}) {
  console.log(`[FlashLoan DeleverageAndSupply] Starting combined operation for ${collateralSlot}...`);

  const deleverageAction = action || (collateralSlot === 'token0' ? 'CLOSE_LONG_TOKEN0' : 'CLOSE_LONG_TOKEN1');

  // Get token info
  const debtSlot = collateralSlot === 'token0' ? 'token1' : 'token0';
  const collateralToken = tokenService.getAddress(collateralSlot);
  const debtToken = tokenService.getAddress(debtSlot);
  const collateralDecimals = tokenService.getDecimals(collateralSlot);
  const debtDecimals = tokenService.getDecimals(debtSlot);

  // Deleverage produces debt token as excess, which goes to supply
  // So supply slot = debtSlot (symmetric pairing)
  const supplySlot = debtSlot;

  // Determine supply protocol and address
  const { supplyProtocol, supplyAddress } = detectSupplyProtocol(
    lendingProviderManager, tokenService, supplySlot, 'FlashLoan DeleverageAndSupply'
  );

  // Determine lending protocol
  const { protocolType, lendingProtocol } = detectLendingProtocol(
    lendingProviderManager, debtSlot, 'FlashLoan DeleverageAndSupply'
  );

  // Get current position
  const position = lendingProviderManager.readAggregatedPosition({ userAddress: signingWallet.address });
  const collateralPos = position[collateralSlot];
  const debtPos = position[debtSlot];

  // Provider-specific position for oracle prices
  const providerPositionData = lendingProviderManager.readLendingPosition(debtSlot);
  const providerPos = providerPositionData?.position;
  const morphoOracle = providerPos?.morphoOracle;

  if (debtPos?.debt == null) {
    throw new Error(`[FlashLoan DeleverageAndSupply] Missing debt data for ${debtSlot}`);
  }
  if (collateralPos?.collateral == null) {
    throw new Error(`[FlashLoan DeleverageAndSupply] Missing collateral data for ${collateralSlot}`);
  }

  const debtAmount = Number(debtPos.debt);
  const collateralAmount = Number(collateralPos.collateral);

  if (!Number.isFinite(collateralAmount) || collateralAmount <= 0) {
    throw new Error(`[FlashLoan DeleverageAndSupply] No collateral to withdraw: ${collateralAmount}`);
  }
  if (!Number.isFinite(debtAmount) || debtAmount <= 0) {
    throw new Error(`[FlashLoan DeleverageAndSupply] No debt to repay. Use regular supply operation instead.`);
  }

  console.log(`[FlashLoan DeleverageAndSupply] Debt to repay: ${debtAmount.toFixed(6)}`);
  console.log(`[FlashLoan DeleverageAndSupply] Collateral to withdraw: ${collateralAmount.toFixed(6)}`);

  // Flash loan needs to cover full debt plus buffer for interest accrual
  const DEBT_BUFFER = 1.01; // 1% buffer for interest
  const flashLoanAmount = debtAmount * DEBT_BUFFER;

  if (!Number.isFinite(flashLoanAmount)) {
    throw new Error(`[FlashLoan DeleverageAndSupply] Invalid flash loan amount: ${flashLoanAmount}`);
  }

  const flashLoanAmountWei = ethers.parseUnits(flashLoanAmount.toFixed(debtDecimals), debtDecimals);
  const collateralAmountWei = ethers.MaxUint256;

  if (!collateralPos.collateralWei) {
    throw new Error(`[FlashLoan DeleverageAndSupply] Missing collateralWei for ${collateralSlot}`);
  }
  const expectedCollateralWei = BigInt(collateralPos.collateralWei);

  console.log(`[FlashLoan DeleverageAndSupply] Flash loan amount: ${flashLoanAmount.toFixed(6)}`);

  // Select flash loan provider
  const providerResult = await getFlashLoanProvider({
    forceFlashLoanProvider,
    lendingProviderManager,
    debtSlot,
    debtToken,
    flashLoanAmountWei,
    chain,
    provider: signingWallet.provider,
    debtDecimals,
    operationName: 'FlashLoan DeleverageAndSupply',
  });

  // Build swap metadata (promises are passed through, awaited in getComparedQuotes after quote fetching)
  const collateralInfo = tokenService.get(collateralSlot);
  const debtInfo = tokenService.get(debtSlot);
  const provCollUsd = Number(providerPos?.[collateralSlot]?.usdPrice ?? 0);
  const provDebtUsd = Number(providerPos?.[debtSlot]?.usdPrice ?? 0);
  const collateralPriceUsd = provCollUsd > 0 ? provCollUsd : Number(collateralPos?.usdPrice ?? 0);
  const debtPriceUsd = provDebtUsd > 0 ? provDebtUsd : Number(debtPos?.usdPrice ?? 0);
  if (!Number.isFinite(collateralPriceUsd) || collateralPriceUsd <= 0) {
    throw new Error(`[FlashLoan DeleverageAndSupply] Missing USD price for collateral (${collateralSlot})`);
  }
  if (!Number.isFinite(debtPriceUsd) || debtPriceUsd <= 0) {
    throw new Error(`[FlashLoan DeleverageAndSupply] Missing USD price for debt (${debtSlot})`);
  }

  const swapMeta = buildSwapMeta({
    fromDecimals: collateralDecimals,
    fromSymbol: collateralInfo.symbol,
    fromPriceUsd: collateralPriceUsd,
    toDecimals: debtDecimals,
    toSymbol: debtInfo.symbol,
    toPriceUsd: debtPriceUsd,
    slippageMethod,
    meanPrice,
    executionSignalBpsDiff,
    thresholdMethod,
    signalBps,
    signalThresholdPrice,
    signal,
    action: deleverageAction,
    poolAddress,
    gasFetchPromise,
    nativeTokenPriceUsdPromise,
    quoteNetGas,
    pairIndex,
  });

  // Create executor and execute
  const executor = new FlashLoanExecutor(flashLoanExecutorAddress, signingWallet);

  // Encode protocol-specific lending extra data (Morpho deleverage includes borrowShares for max repay)
  const lendingExtraData = encodeLendingExtraDataForDeleverage(
    protocolType, lendingProviderManager, debtSlot, /* repayMaxDebt */ true
  );

  const result = await executor.deleverageAndSupply({
    chain,
    flashLoanProvider: providerResult.provider,
    lendingProtocol,
    supplyProtocol,
    supplyAddress,
    debtToken,
    collateralToken,
    flashLoanAmount: flashLoanAmountWei.toString(),
    collateralAmount: collateralAmountWei.toString(),
    expectedCollateralAmount: expectedCollateralWei.toString(),
    repayMaxDebt: true,
    lendingExtraData,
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
    gasFetchPromise,
  });

  console.log(`[FlashLoan DeleverageAndSupply] Completed: ${result.txHash}`);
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

  // Read position data from provider
  try {
    const position = provider.readPosition();
    return position?.borrowShares || null;
  } catch (error) {
    return null;
  }
}
