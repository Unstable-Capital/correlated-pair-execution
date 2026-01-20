/**
 * Leverage Calculator - Protocol-aware leverage/deleverage calculations
 *
 * Supports two calculation modes:
 * 1. USD-based (Aave) - Uses USD prices for both collateral and debt
 * 2. Ratio-based (Morpho) - Uses oracle price (collateral/loan ratio) directly
 *
 * The ratio-based approach is more accurate for Morpho because it uses the
 * exact same price that Morpho uses for liquidation calculations.
 */

const ORACLE_PRICE_SCALE = 10n ** 36n;

/**
 * Calculate leverage amounts using USD prices (Aave style).
 *
 * @param {Object} params
 * @param {number} params.collateralAmount - Existing collateral in tokens
 * @param {number} params.debtAmount - Existing debt in tokens
 * @param {number} params.walletCollateral - Wallet balance of collateral token
 * @param {number} params.walletDebt - Wallet balance of debt token
 * @param {number} params.collateralPriceUsd - USD price of collateral token
 * @param {number} params.debtPriceUsd - USD price of debt token
 * @param {number} params.tradingLtv - Target LTV (0-1)
 * @returns {Object} { flashLoanAmount, targetDebtUsd, existingDebtUsd, additionalDebtUsd, maxLeverage }
 */
export function calculateLeverageUsdBased({
  collateralAmount,
  debtAmount,
  walletCollateral,
  walletDebt,
  collateralPriceUsd,
  debtPriceUsd,
  tradingLtv,
}) {
  if (debtPriceUsd <= 0) {
    throw new Error(`[LeverageCalculator] Invalid debt price: ${debtPriceUsd}`);
  }

  // Calculate values in USD
  const existingDebtUsd = debtAmount * debtPriceUsd;
  const collateralValueUsd =
    walletCollateral * collateralPriceUsd +
    walletDebt * debtPriceUsd +
    collateralAmount * collateralPriceUsd -
    existingDebtUsd;

  if (!Number.isFinite(collateralValueUsd) || collateralValueUsd <= 0) {
    throw new Error(`[LeverageCalculator] Invalid net collateral value: $${collateralValueUsd?.toFixed(2)} (may be underwater)`);
  }

  // Calculate target leverage and debt
  const maxLeverage = 1 / (1 - tradingLtv);
  const targetCollateralUsd = collateralValueUsd * maxLeverage;
  const targetDebtUsd = targetCollateralUsd * tradingLtv;
  const additionalDebtUsd = targetDebtUsd - existingDebtUsd;

  if (additionalDebtUsd <= 0) {
    throw new Error(`[LeverageCalculator] Already at or above target LTV. Target: $${targetDebtUsd.toFixed(2)}, Existing: $${existingDebtUsd.toFixed(2)}`);
  }

  // Convert back to token amount
  const flashLoanAmount = additionalDebtUsd / debtPriceUsd;

  if (!Number.isFinite(flashLoanAmount) || flashLoanAmount <= 0) {
    throw new Error(`[LeverageCalculator] Invalid flash loan amount: ${flashLoanAmount}`);
  }

  return {
    flashLoanAmount,
    targetDebtUsd,
    existingDebtUsd,
    additionalDebtUsd,
    maxLeverage,
    collateralValueUsd,
  };
}

/**
 * Calculate leverage amounts using Morpho oracle ratio (ratio-based).
 *
 * This approach uses the collateral/loan price ratio directly from Morpho's oracle,
 * which is the exact same price used for liquidation calculations.
 *
 * Benefits:
 * - Exact match with Morpho's internal calculations
 * - Works for any token pair without hardcoding Chainlink feeds
 * - All math in loan token terms (no USD conversion round-trip)
 *
 * @param {Object} params
 * @param {number} params.collateralAmount - Existing collateral in tokens
 * @param {number} params.debtAmount - Existing debt in loan tokens
 * @param {number} params.walletCollateral - Wallet balance of collateral token
 * @param {number} params.walletDebt - Wallet balance of debt/loan token
 * @param {string} params.oraclePrice - Morpho oracle price (collateral in loan terms, scaled by 1e36)
 * @param {number} params.tradingLtv - Target LTV (0-1)
 * @returns {Object} { flashLoanAmount, targetDebtInLoanToken, existingDebt, additionalDebt, maxLeverage }
 */
export function calculateLeverageRatioBased({
  collateralAmount,
  debtAmount,
  walletCollateral,
  walletDebt,
  oraclePrice,
  tradingLtv,
}) {
  // Convert oracle price to number (scaled by 1e36)
  const oraclePriceBigInt = BigInt(oraclePrice);
  const oraclePriceNum = Number(oraclePriceBigInt) / Number(ORACLE_PRICE_SCALE);

  if (oraclePriceNum <= 0) {
    throw new Error(`[LeverageCalculator] Invalid oracle price: ${oraclePrice}`);
  }

  // Convert all values to loan token terms
  // collateralInLoanTerms = collateral × oraclePrice
  const walletCollateralInLoanTerms = walletCollateral * oraclePriceNum;
  const existingCollateralInLoanTerms = collateralAmount * oraclePriceNum;

  // Net value in loan token terms
  const netValueInLoanTerms =
    walletCollateralInLoanTerms +
    walletDebt +  // Already in loan tokens
    existingCollateralInLoanTerms -
    debtAmount;   // Already in loan tokens

  if (!Number.isFinite(netValueInLoanTerms) || netValueInLoanTerms <= 0) {
    throw new Error(`[LeverageCalculator] Invalid net value in loan terms: ${netValueInLoanTerms?.toFixed(6)} (may be underwater)`);
  }

  // Calculate target leverage and debt (all in loan token terms)
  const maxLeverage = 1 / (1 - tradingLtv);
  const targetCollateralInLoanTerms = netValueInLoanTerms * maxLeverage;
  const targetDebtInLoanToken = targetCollateralInLoanTerms * tradingLtv;
  const additionalDebt = targetDebtInLoanToken - debtAmount;

  if (additionalDebt <= 0) {
    throw new Error(`[LeverageCalculator] Already at or above target LTV. Target: ${targetDebtInLoanToken.toFixed(6)}, Existing: ${debtAmount.toFixed(6)} (in loan tokens)`);
  }

  // Flash loan amount is already in loan token terms!
  const flashLoanAmount = additionalDebt;

  if (!Number.isFinite(flashLoanAmount) || flashLoanAmount <= 0) {
    throw new Error(`[LeverageCalculator] Invalid flash loan amount: ${flashLoanAmount}`);
  }

  return {
    flashLoanAmount,
    targetDebtInLoanToken,
    existingDebt: debtAmount,
    additionalDebt,
    maxLeverage,
    netValueInLoanTerms,
    oraclePriceNum,
  };
}

/**
 * Calculate deleverage amounts using USD prices (Aave style).
 *
 * @param {Object} params
 * @param {number} params.collateralAmount - Existing collateral in tokens
 * @param {number} params.debtAmount - Existing debt in tokens
 * @param {number} params.collateralPriceUsd - USD price of collateral token
 * @param {number} params.debtPriceUsd - USD price of debt token
 * @param {number} params.targetLtv - Target LTV after deleverage (0-1), 0 = full repay
 * @returns {Object} { repayAmount, withdrawAmount, currentLtv, targetDebtUsd }
 */
export function calculateDeleverageUsdBased({
  collateralAmount,
  debtAmount,
  collateralPriceUsd,
  debtPriceUsd,
  targetLtv,
}) {
  const collateralValueUsd = collateralAmount * collateralPriceUsd;
  const debtValueUsd = debtAmount * debtPriceUsd;

  if (collateralValueUsd <= 0) {
    throw new Error(`[LeverageCalculator] No collateral to deleverage`);
  }

  const currentLtv = debtValueUsd / collateralValueUsd;

  // Target debt in USD
  const targetDebtUsd = collateralValueUsd * targetLtv;
  const repayAmountUsd = debtValueUsd - targetDebtUsd;

  if (repayAmountUsd <= 0) {
    throw new Error(`[LeverageCalculator] Already at or below target LTV. Current: ${(currentLtv * 100).toFixed(2)}%, Target: ${(targetLtv * 100).toFixed(2)}%`);
  }

  const repayAmount = repayAmountUsd / debtPriceUsd;

  // Calculate how much collateral to withdraw to get the repay amount
  // We need to swap collateral → debt token
  const withdrawAmount = repayAmountUsd / collateralPriceUsd;

  return {
    repayAmount,
    withdrawAmount,
    currentLtv,
    targetDebtUsd,
    repayAmountUsd,
  };
}

/**
 * Calculate deleverage amounts using Morpho oracle ratio (ratio-based).
 *
 * @param {Object} params
 * @param {number} params.collateralAmount - Existing collateral in tokens
 * @param {number} params.debtAmount - Existing debt in loan tokens
 * @param {string} params.oraclePrice - Morpho oracle price (collateral in loan terms, scaled by 1e36)
 * @param {number} params.targetLtv - Target LTV after deleverage (0-1), 0 = full repay
 * @returns {Object} { repayAmount, withdrawAmount, currentLtv, targetDebtInLoanToken }
 */
export function calculateDeleverageRatioBased({
  collateralAmount,
  debtAmount,
  oraclePrice,
  targetLtv,
}) {
  const oraclePriceBigInt = BigInt(oraclePrice);
  const oraclePriceNum = Number(oraclePriceBigInt) / Number(ORACLE_PRICE_SCALE);

  if (oraclePriceNum <= 0) {
    throw new Error(`[LeverageCalculator] Invalid oracle price: ${oraclePrice}`);
  }

  // All calculations in loan token terms
  const collateralInLoanTerms = collateralAmount * oraclePriceNum;

  if (collateralInLoanTerms <= 0) {
    throw new Error(`[LeverageCalculator] No collateral to deleverage`);
  }

  const currentLtv = debtAmount / collateralInLoanTerms;

  // Target debt in loan token terms
  const targetDebtInLoanToken = collateralInLoanTerms * targetLtv;
  const repayAmount = debtAmount - targetDebtInLoanToken;

  if (repayAmount <= 0) {
    throw new Error(`[LeverageCalculator] Already at or below target LTV. Current: ${(currentLtv * 100).toFixed(2)}%, Target: ${(targetLtv * 100).toFixed(2)}%`);
  }

  // To get loan tokens for repayment, we need to withdraw and swap collateral
  // withdrawAmount in collateral terms = repayAmount in loan terms / oraclePrice
  const withdrawAmount = repayAmount / oraclePriceNum;

  return {
    repayAmount,
    withdrawAmount,
    currentLtv,
    targetDebtInLoanToken,
    oraclePriceNum,
  };
}

/**
 * Calculate current health factor using Morpho oracle ratio.
 * This matches exactly how Morpho calculates health for liquidation.
 *
 * @param {Object} params
 * @param {number} params.collateralAmount - Collateral in tokens
 * @param {number} params.debtAmount - Debt in loan tokens
 * @param {string} params.oraclePrice - Morpho oracle price (scaled by 1e36)
 * @param {number} params.lltv - Liquidation LTV (0-1)
 * @returns {Object} { healthFactor, currentLtv, isHealthy, collateralInLoanTerms }
 */
export function calculateHealthFactorRatioBased({
  collateralAmount,
  debtAmount,
  oraclePrice,
  lltv,
}) {
  const oraclePriceBigInt = BigInt(oraclePrice);
  const oraclePriceNum = Number(oraclePriceBigInt) / Number(ORACLE_PRICE_SCALE);

  const collateralInLoanTerms = collateralAmount * oraclePriceNum;
  const currentLtv = debtAmount > 0 ? debtAmount / collateralInLoanTerms : 0;

  // Health factor = (collateralValue × LLTV) / debtValue
  // When healthFactor < 1, position can be liquidated
  const healthFactor = debtAmount > 0
    ? (collateralInLoanTerms * lltv) / debtAmount
    : Infinity;

  return {
    healthFactor,
    currentLtv,
    isHealthy: healthFactor >= 1,
    collateralInLoanTerms,
    oraclePriceNum,
  };
}
