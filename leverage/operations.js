import { ethers } from "ethers";
import { executeSwap } from "../aggregator/swapUtils.js";
import { TradeDirection } from "../services/swap/swapConstants.js";
import { Market } from "../services/constants.js";
import { fetchPosition } from "../services/utils.js";
import {
  calculateLeverageRatioBased,
  calculateDeleverageRatioBased,
} from "./leverageCalculator.js";

// Re-export Market for backward compatibility
export { Market };

/**
 * Leverage a position by borrowing against collateral and swapping back into the target asset.
 * ASSUMES: Normal position with targetSlot as collateral and borrowSlot as debt.
 * @param {Object} params
 * @param {'token0'|'token1'} params.targetSlot - Which side to grow (collateral side).
 * @param {import('../services/TokenService.js').TokenService} params.tokenService - Token service for metadata and contracts.
 * @param {string} params.userAddress - Wallet executing the flow.
 * @param {import('./providers.js').LendingProviderManager} params.lendingProviderManager - Active lending provider.
 * @param {import('ethers').Wallet} params.signingWallet - Wallet used for swaps.
 * @param {string} params.chain - Chain identifier passed to the aggregator.
 * @param {string} [params.aggregator='kyberswap'] - Aggregator name.
 * @param {string} [params.slippage='0.5'] - Slippage percentage string.
 * @param {boolean} [params.approveToken=false] - Whether swaps should auto-approve.
 * @param {number|null} [params.signalPrice=null] - Latest signal price for logging.
 * @param {string|null} [params.signal=null] - Signal type (TOKEN0_BUY, TOKEN1_MEAN_REVERT, etc.) for slippage calculation.
 * @param {string} [params.slippageMethod='adaptive'] - 'adaptive' or 'targetBps'.
 * @param {number|null} [params.meanPrice=null] - Mean price for targetBps mode.
 * @param {number|null} [params.executionSignalBpsDiff=null] - BPS adjustment from signal (positive=stricter, negative=looser).
 * @param {string} [params.thresholdMethod='bps'] - Signal threshold method: 'bps' or 'percentile'.
 * @param {number} [params.signalBps=0] - Signal BPS for BPS threshold mode.
 * @param {number|null} [params.signalThresholdPrice=null] - Signal threshold price for percentile mode.
 * @param {string|null} [params.action=null] - Trading action for directional target (LONG_TOKEN0, LONG_TOKEN1).
 * @returns {Promise<string>} Final transaction hash from the last step.
 */
export async function leverage({
  targetSlot, // 'token0' or 'token1'
  tokenService,
  userAddress,
  lendingProviderManager,
  signingWallet,
  chain,
  aggregator = 'kyberswap',
  slippage = '0.5',
  approveToken = false,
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
  poolAddress = null,
}) {
  // Get token metadata from TokenService (static)
  const targetToken = tokenService.get(targetSlot);
  const borrowSlot = tokenService.getOppositeSlot(targetSlot);
  const borrowToken = tokenService.get(borrowSlot);

  const targetTokenContract = tokenService.getContract(targetSlot);
  const borrowTokenContract = tokenService.getContract(borrowSlot);

  const swapDirection = targetSlot === 'token0' ? TradeDirection.TOKEN1_TO_TOKEN0 : TradeDirection.TOKEN0_TO_TOKEN1;

  // Get provider-specific position data
  const providerData = lendingProviderManager.readLendingPosition(borrowSlot);
  if (!providerData) {
    throw new Error(`[Leverage] No lending market available for borrowing ${borrowSlot} — check borrowDirection config`);
  }
  const providerPosition = providerData.position;
  const providerTradingLtv = providerData.tradingLtv;

  console.log(`[Leverage] Starting leverage operation for ${targetToken.symbol} against ${borrowToken.symbol}`);
  console.log(`[Leverage] Using provider: ${providerData.providerId}`);
  console.log(`[Leverage] Provider trading LTV: ${(providerTradingLtv * 100).toFixed(1)}%`);

  let lastHash = '';

  try {
    // Use provider-specific position data for collateral, debt, and prices
    const currentCollateral = parseFloat(providerPosition[targetSlot].collateral);
    const currentDebt = parseFloat(providerPosition[borrowSlot].debt);
    const targetPriceUsd = parseFloat(providerPosition[targetSlot].usdPrice);
    const borrowPriceUsd = parseFloat(providerPosition[borrowSlot].usdPrice);

    console.log(`[Leverage] Current ${targetToken.symbol} collateral: ${currentCollateral} (~$${(currentCollateral * targetPriceUsd).toFixed(2)})`);
    console.log(`[Leverage] Current ${borrowToken.symbol} debt: ${currentDebt} (~$${(currentDebt * borrowPriceUsd).toFixed(2)})`);

    // Check if Morpho with oracle price for ratio-based calculation
    const morphoOracle = providerData.morphoOracle;
    const isMorphoRatioBased = morphoOracle?.price && providerData.providerId?.startsWith('morpho:');

    let additionalBorrowAmount;
    let additionalBorrowValueUsd;
    let collateralValueUsd;
    let currentDebtValueUsd;

    // Read wallet balances (prefer cached values, fall back to direct read for tests)
    // Store both Number (for calculations) and Wei string (for contract calls per Rule 5)
    let targetWalletNum, borrowWalletNum;
    let targetWalletWei, borrowWalletWei;
    if (tokenService.hasPosition()) {
      const cachedWalletPosition = tokenService.readPosition({ userAddress });
      targetWalletNum = cachedWalletPosition[targetSlot].wallet;
      borrowWalletNum = cachedWalletPosition[borrowSlot].wallet;
      targetWalletWei = cachedWalletPosition[targetSlot].walletWei;
      borrowWalletWei = cachedWalletPosition[borrowSlot].walletWei;
    } else {
      // Fallback for tests that don't populate cache
      const [targetBal, borrowBal] = await Promise.all([
        targetTokenContract.balanceOf(userAddress),
        borrowTokenContract.balanceOf(userAddress),
      ]);
      targetWalletNum = parseFloat(ethers.formatUnits(targetBal, targetToken.decimals));
      borrowWalletNum = parseFloat(ethers.formatUnits(borrowBal, borrowToken.decimals));
      targetWalletWei = targetBal.toString();
      borrowWalletWei = borrowBal.toString();
    }

    if (isMorphoRatioBased) {
      // Morpho: Use ratio-based calculation (all in loan token terms)
      console.log(`[Leverage] Using Morpho ratio-based calculation (oracle price: ${morphoOracle.price})`);

      try {
        const leverageResult = calculateLeverageRatioBased({
          collateralAmount: currentCollateral,
          debtAmount: currentDebt,
          walletCollateral: targetWalletNum,
          walletDebt: borrowWalletNum,
          oraclePrice: morphoOracle.price,
          tradingLtv: providerTradingLtv,
        });

        additionalBorrowAmount = leverageResult.flashLoanAmount;
        additionalBorrowValueUsd = additionalBorrowAmount * borrowPriceUsd;
        collateralValueUsd = leverageResult.netValueInLoanTerms * borrowPriceUsd;
        currentDebtValueUsd = currentDebt * borrowPriceUsd;

        console.log(`[Leverage] Ratio-based: Additional borrow: ${additionalBorrowAmount.toFixed(6)} ${borrowToken.symbol} (in loan tokens)`);
      } catch (calcError) {
        // Log the error - could be "already at target LTV" or an unexpected calculation error
        console.warn(`[Leverage] Ratio-based calculation error (assuming already at target LTV): ${calcError.message}`);
        additionalBorrowAmount = 0;
        additionalBorrowValueUsd = 0;
        collateralValueUsd = currentCollateral * targetPriceUsd;
        currentDebtValueUsd = currentDebt * borrowPriceUsd;
      }
    } else {
      // Aave/USD-based calculation
      collateralValueUsd = currentCollateral * targetPriceUsd;
      currentDebtValueUsd = currentDebt * borrowPriceUsd;
      const maxBorrowValueUsd = collateralValueUsd * providerTradingLtv;
      additionalBorrowValueUsd = maxBorrowValueUsd - currentDebtValueUsd;
      additionalBorrowAmount = additionalBorrowValueUsd / borrowPriceUsd;
    }

    if (additionalBorrowValueUsd <= 0.01) {
      console.log(`[Leverage] Already at or above trading LTV (${((currentDebtValueUsd / collateralValueUsd) * 100).toFixed(1)}%). No additional borrowing needed.`);

      // Swap any borrow tokens in wallet to target (collateral) token (use raw wei per Rule 5)
      if (borrowWalletNum > 0) {
        console.log(`[Leverage] Found ${borrowWalletNum} ${borrowToken.symbol} in wallet. Swapping to ${targetToken.symbol}...`);
        await executeSwap(
          chain,
          borrowToken.address,
          targetToken.address,
          borrowWalletWei,
          signingWallet,
          aggregator,
          slippage,
          false,
          approveToken,
          {
            signalPrice,
            signal,
            swapDirection,
            fromSymbol: borrowToken.symbol,
            toSymbol: targetToken.symbol,
            fromDecimals: borrowToken.decimals,
            toDecimals: targetToken.decimals,
            fromPriceUsd: Number(borrowPriceUsd),
            toPriceUsd: Number(targetPriceUsd),
            // Slippage configuration for targetBps mode
            slippageMethod,
            meanPrice,
            executionSignalBpsDiff,
            thresholdMethod,
            signalBps,
            signalThresholdPrice,
            action,
            poolAddress,
          }
        );
      }

      // Still check if there are tokens in wallet to supply as collateral
      const walletBalance = await targetTokenContract.balanceOf(userAddress);

      if (walletBalance > 0n) {
        const walletBalanceHuman = ethers.formatUnits(walletBalance, targetToken.decimals);
        console.log(`[Leverage] Found ${walletBalanceHuman} ${targetToken.symbol} in wallet. Supplying as additional collateral...`);

        const supplyHash = await lendingProviderManager.supplyCollateral(
          borrowSlot,
          {
            tokenContract: targetTokenContract,
            amount: walletBalanceHuman,
            assetDecimals: targetToken.decimals,
            priceUsd: Number(targetPriceUsd),
            tokenSymbol: targetToken.symbol,
            approve: approveToken,
          }
        );
        lastHash = supplyHash;
        console.log(`[Leverage] Successfully supplied additional ${walletBalanceHuman} ${targetToken.symbol} as collateral`);
      }

      return lastHash;
    }

    console.log("borrow amount: ", additionalBorrowAmount);
    console.log(`[Leverage] Can borrow additional ${additionalBorrowAmount.toFixed(6)} ${borrowToken.symbol} (~$${additionalBorrowValueUsd.toFixed(2)})`);

    // Step 1: Borrow additional tokens
    console.log(`[Leverage] Borrowing ${additionalBorrowAmount.toFixed(6)} ${borrowToken.symbol}...`);
    const borrowHash = await lendingProviderManager.borrow(
      borrowSlot,
      {
        tokenContract: borrowTokenContract,
        amount: additionalBorrowAmount.toFixed(6),
        assetDecimals: borrowToken.decimals,
        priceUsd: Number(borrowPriceUsd),
        tokenSymbol: borrowToken.symbol,
        onBehalfOf: userAddress
      }
    );
    lastHash = borrowHash;

    // Step 2: Swap all borrow tokens in wallet for target token
    const borrowWalletBalance = await borrowTokenContract.balanceOf(userAddress);

    if (borrowWalletBalance > 0n) {
      const borrowWalletBalanceHuman = ethers.formatUnits(borrowWalletBalance, borrowToken.decimals);
      console.log(`[Leverage] Swapping entire wallet balance: ${borrowWalletBalanceHuman} ${borrowToken.symbol} for ${targetToken.symbol}...`);

      await executeSwap(
        chain,
        borrowToken.address,
        targetToken.address,
        borrowWalletBalance.toString(),
        signingWallet,
        aggregator,
        slippage,
        false,
        approveToken,
        {
          signalPrice,
          signal,
          swapDirection,
          fromSymbol: borrowToken.symbol,
          toSymbol: targetToken.symbol,
          fromDecimals: borrowToken.decimals,
          toDecimals: targetToken.decimals,
          fromPriceUsd: Number(borrowPriceUsd),
          toPriceUsd: Number(targetPriceUsd),
          // Slippage configuration for targetBps mode
          slippageMethod,
          meanPrice,
          executionSignalBpsDiff,
          thresholdMethod,
          signalBps,
          signalThresholdPrice,
          action,
          poolAddress,
        }
      );
    } else {
      console.log(`[Leverage] No ${borrowToken.symbol} in wallet to swap`);
    }

    // Step 3: Supply all target tokens in wallet as collateral
    const walletBalance = await targetTokenContract.balanceOf(userAddress);

    if (walletBalance > 0n) {
      const walletBalanceHuman = ethers.formatUnits(walletBalance, targetToken.decimals);
      console.log(`[Leverage] Supplying ${walletBalanceHuman} ${targetToken.symbol} as collateral...`);

      const supplyHash = await lendingProviderManager.supplyCollateral(
        borrowSlot,
        {
          tokenContract: targetTokenContract,
          amount: walletBalanceHuman,
          assetDecimals: targetToken.decimals,
          priceUsd: Number(targetPriceUsd),
          tokenSymbol: targetToken.symbol,
          approve: approveToken,
        }
      );
      lastHash = supplyHash;
      console.log(`[Leverage] Successfully supplied ${walletBalanceHuman} ${targetToken.symbol} as collateral`);
    } else {
      console.log(`[Leverage] No ${targetToken.symbol} in wallet to supply as collateral`);
    }

    console.log(`[Leverage] Leverage operation completed successfully!`);
    return lastHash;

  } catch (error) {
    console.error('[Leverage] Error with last successful transaction hash:', lastHash || 'None');
    throw error;
  }
}

/**
 * Deleverage by withdrawing collateral, swapping into the debt token, and repaying.
 * ASSUMES: Normal position with collateralSlot as collateral and debtSlot as debt (opposite sides).
 * For error scenarios (both collateral, both debt, same-token debt), use the error-fixing functions below.
 * @param {Object} params
 * @param {'token0'|'token1'} params.collateralSlot - Which collateral to unwind.
 * @param {import('../services/TokenService.js').TokenService} params.tokenService - Token service for metadata and contracts.
 * @param {string} params.userAddress - Wallet executing the flow.
 * @param {import('./providers.js').LendingProviderManager} params.lendingProviderManager - Active lending provider.
 * @param {import('ethers').Wallet} params.signingWallet - Wallet used for swaps.
 * @param {string} params.chain - Chain identifier passed to the aggregator.
 * @param {string} [params.aggregator='kyberswap'] - Aggregator name.
 * @param {string} [params.slippage='1.0'] - Slippage percentage string.
 * @param {boolean} [params.approveToken=false] - Whether swaps should auto-approve.
 * @param {number|null} [params.signalPrice=null] - Latest signal price for logging.
 * @param {string|null} [params.signal=null] - Signal type (TOKEN0_BUY, TOKEN1_MEAN_REVERT, etc.) for slippage calculation.
 * @param {string} [params.slippageMethod='adaptive'] - 'adaptive' or 'targetBps'.
 * @param {number|null} [params.meanPrice=null] - Mean price for targetBps mode.
 * @param {number|null} [params.executionSignalBpsDiff=null] - BPS adjustment from signal (positive=stricter, negative=looser).
 * @param {string} [params.thresholdMethod='bps'] - Signal threshold method: 'bps' or 'percentile'.
 * @param {number} [params.signalBps=0] - Signal BPS for BPS threshold mode.
 * @param {number|null} [params.signalThresholdPrice=null] - Signal threshold price for percentile mode.
 * @param {string|null} [params.action=null] - Trading action for directional target (CLOSE_LONG_TOKEN0, CLOSE_LONG_TOKEN1).
 * @returns {Promise<string>} Final transaction hash from the last step.
 */
export async function deleverage({
  collateralSlot, // 'token0' or 'token1'
  tokenService,
  userAddress,
  lendingProviderManager,
  signingWallet,
  chain,
  aggregator = 'kyberswap',
  slippage = '1.0',
  approveToken = false,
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
  poolAddress = null,
}) {
  // Get token metadata from TokenService (static)
  const collateralToken = tokenService.get(collateralSlot);
  const debtSlot = tokenService.getOppositeSlot(collateralSlot);
  const debtToken = tokenService.get(debtSlot);

  const collateralTokenContract = tokenService.getContract(collateralSlot);
  const debtTokenContract = tokenService.getContract(debtSlot);

  const swapDirection = collateralSlot === 'token0' ? TradeDirection.TOKEN0_TO_TOKEN1 : TradeDirection.TOKEN1_TO_TOKEN0;

  // Get provider-specific position data
  const providerData = lendingProviderManager.readLendingPosition(debtSlot);
  if (!providerData) {
    throw new Error(`[Deleverage] No lending market available for debt ${debtSlot} — check borrowDirection config`);
  }
  const providerPosition = providerData.position;
  const providerTradingLtv = providerData.tradingLtv;

  console.log(`[Deleverage] Starting deleverage operation for ${collateralToken.symbol} collateral`);
  console.log(`[Deleverage] Using provider: ${providerData.providerId}`);
  console.log(`[Deleverage] Provider trading LTV: ${(providerTradingLtv * 100).toFixed(1)}%`);

  let lastHash = '';

  try {
    // Use provider-specific position data for collateral, debt, and prices
    const currentCollateral = parseFloat(providerPosition[collateralSlot].collateral);
    const currentDebt = parseFloat(providerPosition[debtSlot].debt);
    const collateralPriceUsd = parseFloat(providerPosition[collateralSlot].usdPrice);
    const debtPriceUsd = parseFloat(providerPosition[debtSlot].usdPrice);

    // Read wallet balance (prefer cached values, fall back to direct read for tests)
    // Store both Number (for calculations) and Wei string (for contract calls per Rule 5)
    let collateralWalletNum;
    let collateralWalletWei;
    if (tokenService.hasPosition()) {
      const cachedWalletPosition = tokenService.readPosition({ userAddress });
      collateralWalletNum = cachedWalletPosition[collateralSlot].wallet;
      collateralWalletWei = cachedWalletPosition[collateralSlot].walletWei;
    } else {
      // Fallback for tests that don't populate cache
      const collateralBal = await collateralTokenContract.balanceOf(userAddress);
      collateralWalletNum = parseFloat(ethers.formatUnits(collateralBal, collateralToken.decimals));
      collateralWalletWei = collateralBal.toString();
    }

    console.log(`[Deleverage] Current ${collateralToken.symbol} collateral: ${currentCollateral} (~$${(currentCollateral * collateralPriceUsd).toFixed(2)})`);
    console.log(`[Deleverage] Current ${debtToken.symbol} debt: ${currentDebt} (~$${(currentDebt * debtPriceUsd).toFixed(2)})`);

    // Early exit if no collateral to deleverage
    if (currentCollateral === 0) {
      console.log(`[Deleverage] No ${collateralToken.symbol} collateral to deleverage. Nothing to do.`);
      return lastHash;
    }

    // Debt is zero: withdraw all collateral and return
    if (currentDebt === 0) {
      console.log(`[Deleverage] No debt found. Withdrawing all collateral...`);

      const withdrawHash = await lendingProviderManager.withdrawCollateral(
        debtSlot,
        {
          tokenContract: collateralTokenContract,
          amount: "max",
          assetDecimals: collateralToken.decimals,
          priceUsd: collateralPriceUsd,
          tokenSymbol: collateralToken.symbol,
          receiver: userAddress
        }
      );
      lastHash = withdrawHash;
      console.log(`[Deleverage] Withdrew all ${collateralToken.symbol} collateral`);
      return lastHash;
    }

    // Check if Morpho with oracle price for ratio-based calculation
    const morphoOracle = providerData.morphoOracle;
    const isMorphoRatioBased = morphoOracle?.price && providerData.providerId?.startsWith('morpho:');

    let excessCollateralValueUsd;
    let collateralValueUsd;
    let debtValueUsd;

    if (isMorphoRatioBased) {
      // Morpho: Use ratio-based calculation (all in loan/debt token terms)
      console.log(`[Deleverage] Using Morpho ratio-based calculation (oracle price: ${morphoOracle.price})`);

      try {
        // Full deleverage (targetLtv=0) to get the repay/withdraw amounts
        const deleverageResult = calculateDeleverageRatioBased({
          collateralAmount: currentCollateral,
          debtAmount: currentDebt,
          oraclePrice: morphoOracle.price,
          targetLtv: 0, // Full deleverage
        });

        // Calculate excess in USD terms for display/threshold checks
        // excessCollateral = collateral needed to withdraw for full repay
        const excessCollateralAmount = deleverageResult.withdrawAmount;
        excessCollateralValueUsd = excessCollateralAmount * collateralPriceUsd;
        collateralValueUsd = currentCollateral * collateralPriceUsd;
        debtValueUsd = currentDebt * debtPriceUsd;

        console.log(`[Deleverage] Ratio-based: Current LTV: ${(deleverageResult.currentLtv * 100).toFixed(2)}%`);
      } catch (calcError) {
        // Log the error - could be "already at target LTV" or an unexpected calculation error
        console.warn(`[Deleverage] Ratio-based calculation error (assuming already at target LTV): ${calcError.message}`);
        excessCollateralValueUsd = 0;
        collateralValueUsd = currentCollateral * collateralPriceUsd;
        debtValueUsd = currentDebt * debtPriceUsd;
      }
    } else {
      // Aave/USD-based calculation
      collateralValueUsd = currentCollateral * collateralPriceUsd;
      debtValueUsd = currentDebt * debtPriceUsd;

      // excessCollateral = collateral - (debt / LTV)
      const requiredCollateralUsd = debtValueUsd / providerTradingLtv;
      excessCollateralValueUsd = collateralValueUsd - requiredCollateralUsd;
    }

    if (excessCollateralValueUsd <= 0.01) {
      console.log(`[Deleverage] Already at or below trading LTV. No collateral can be withdrawn.`);
      console.log(`[Deleverage] Checking wallet for debt tokens to repay...`);

      // Swap any collateral tokens in wallet to debt token (use raw wei per Rule 5)
      if (collateralWalletNum > 0) {
        console.log(`[Deleverage] Found ${collateralWalletNum} ${collateralToken.symbol} in wallet. Swapping to ${debtToken.symbol}...`);
        await executeSwap(
          chain,
          collateralToken.address,
          debtToken.address,
          collateralWalletWei,
          signingWallet,
          aggregator,
          slippage,
          false,
          approveToken,
          {
            signalPrice,
            signal,
            swapDirection,
            fromSymbol: collateralToken.symbol,
            toSymbol: debtToken.symbol,
            fromDecimals: collateralToken.decimals,
            toDecimals: debtToken.decimals,
            fromPriceUsd: collateralPriceUsd,
            toPriceUsd: debtPriceUsd,
            // Slippage configuration for targetBps mode
            slippageMethod,
            meanPrice,
            executionSignalBpsDiff,
            thresholdMethod,
            signalBps,
            signalThresholdPrice,
            action,
            poolAddress,
          }
        );
      }

      // Check if there are debt tokens in wallet to repay
      const walletBalance = await debtTokenContract.balanceOf(userAddress);

      if (walletBalance > 0n) {
        const walletBalanceHuman = ethers.formatUnits(walletBalance, debtToken.decimals);
        const walletBalanceAmount = parseFloat(walletBalanceHuman);

        console.log(`[Deleverage] Found ${walletBalanceHuman} ${debtToken.symbol} in wallet to repay debt`);

        if (walletBalanceAmount >= currentDebt) {
          console.log(`[Deleverage] Wallet balance (${walletBalanceHuman}) >= debt (${currentDebt}). Repaying max debt...`);

          const repayHash = await lendingProviderManager.repay(
            debtSlot,
            {
              tokenContract: debtTokenContract,
              amount: "max",
              assetDecimals: debtToken.decimals,
              priceUsd: debtPriceUsd,
              tokenSymbol: debtToken.symbol,
              onBehalfOf: userAddress,
              approve: approveToken
            }
          );
          lastHash = repayHash;
          console.log(`[Deleverage] Repaid all ${debtToken.symbol} debt`);
        } else {
          console.log(`[Deleverage] Repaying ${walletBalanceHuman} ${debtToken.symbol} debt (partial repayment)...`);

          const repayHash = await lendingProviderManager.repay(
            debtSlot,
            {
              tokenContract: debtTokenContract,
              amount: walletBalanceHuman,
              assetDecimals: debtToken.decimals,
              priceUsd: debtPriceUsd,
              tokenSymbol: debtToken.symbol,
              onBehalfOf: userAddress,
              approve: approveToken
            }
          );
          lastHash = repayHash;
        }
      } else {
        console.log(`[Deleverage] No ${debtToken.symbol} in wallet to repay debt`);
      }

      return lastHash;
    }

    // Step 1: Withdraw collateral
    if (excessCollateralValueUsd >= collateralValueUsd) {
      // Can withdraw all collateral
      console.log(`[Deleverage] Can withdraw all collateral. Withdrawing max...`);
      const withdrawHash = await lendingProviderManager.withdrawCollateral(
        debtSlot,
        {
          tokenContract: collateralTokenContract,
          amount: "max",
          assetDecimals: collateralToken.decimals,
          priceUsd: collateralPriceUsd,
          tokenSymbol: collateralToken.symbol,
          receiver: userAddress
        }
      );
      lastHash = withdrawHash;
    } else {
      // Withdraw only excess collateral
      const withdrawAmount = Math.min(excessCollateralValueUsd / collateralPriceUsd, currentCollateral);
      console.log(`[Deleverage] Withdrawing ${withdrawAmount.toFixed(6)} ${collateralToken.symbol} (~$${(withdrawAmount * collateralPriceUsd).toFixed(2)})...`);
      const withdrawHash = await lendingProviderManager.withdrawCollateral(
        debtSlot,
        {
          tokenContract: collateralTokenContract,
          amount: withdrawAmount.toFixed(6),
          assetDecimals: collateralToken.decimals,
          priceUsd: collateralPriceUsd,
          tokenSymbol: collateralToken.symbol,
          receiver: userAddress
        }
      );
      lastHash = withdrawHash;
    }

    // Step 2: Swap all collateral tokens in wallet for debt token
    const collateralWalletBalance = await collateralTokenContract.balanceOf(userAddress);

    if (collateralWalletBalance > 0n) {
      const collateralWalletBalanceHuman = ethers.formatUnits(collateralWalletBalance, collateralToken.decimals);
      console.log(`[Deleverage] Swapping entire wallet balance: ${collateralWalletBalanceHuman} ${collateralToken.symbol} for ${debtToken.symbol}...`);

      await executeSwap(
        chain,
        collateralToken.address,
        debtToken.address,
        collateralWalletBalance.toString(),
        signingWallet,
        aggregator,
        slippage,
        false,
        approveToken,
        {
          signalPrice,
          signal,
          swapDirection,
          fromSymbol: collateralToken.symbol,
          toSymbol: debtToken.symbol,
          fromDecimals: collateralToken.decimals,
          toDecimals: debtToken.decimals,
          fromPriceUsd: collateralPriceUsd,
          toPriceUsd: debtPriceUsd,
          // Slippage configuration for targetBps mode
          slippageMethod,
          meanPrice,
          executionSignalBpsDiff,
          thresholdMethod,
          signalBps,
          signalThresholdPrice,
          action,
          poolAddress,
        }
      );
    } else {
      console.log(`[Deleverage] No ${collateralToken.symbol} in wallet to swap`);
    }

    // Step 3: Use all tokens in wallet to repay debt
    const walletBalance = await debtTokenContract.balanceOf(userAddress);

    if (walletBalance > 0n) {
      const walletBalanceHuman = ethers.formatUnits(walletBalance, debtToken.decimals);
      const walletBalanceAmount = parseFloat(walletBalanceHuman);

      if (walletBalanceAmount >= currentDebt) {
        console.log(`[Deleverage] Wallet balance (${walletBalanceHuman}) >= debt (${currentDebt}). Repaying max debt...`);

        const repayHash = await lendingProviderManager.repay(
          debtSlot,
          {
            tokenContract: debtTokenContract,
            amount: "max",
            assetDecimals: debtToken.decimals,
            priceUsd: debtPriceUsd,
            tokenSymbol: debtToken.symbol,
            onBehalfOf: userAddress,
            approve: approveToken
          }
        );
        lastHash = repayHash;
        console.log(`[Deleverage] Repaid all ${debtToken.symbol} debt`);
      } else {
        console.log(`[Deleverage] Repaying ${walletBalanceHuman} ${debtToken.symbol} debt (partial repayment)...`);

        const repayHash = await lendingProviderManager.repay(
          debtSlot,
          {
            tokenContract: debtTokenContract,
            amount: walletBalanceHuman,
            assetDecimals: debtToken.decimals,
            priceUsd: debtPriceUsd,
            tokenSymbol: debtToken.symbol,
            onBehalfOf: userAddress,
            approve: approveToken
          }
        );
        lastHash = repayHash;
      }
    }

    console.log(`[Deleverage] Deleverage operation completed successfully!`);
    return lastHash;

  } catch (error) {
    console.error('[Deleverage] Error with last successful transaction hash:', lastHash || 'None');
    throw error;
  }
}

// ============================================================================
// ERROR SCENARIO FIXING FUNCTIONS
// These functions handle single-market error positions in Aave.
// Each function reduces an error position to a simpler state.
// ============================================================================

/**
 * Fix TOKEN0_COLLATERAL_AND_DEBT or TOKEN1_COLLATERAL_AND_DEBT
 * Where the same token is both collateral and debt.
 * Strategy: Repay the same-token debt using wallet tokens, then withdraw excess collateral.
 *
 * | Position                    | Signal | Action                                                                                      | Result        |
 * |-----------------------------|--------|---------------------------------------------------------------------------------------------|---------------|
 * | TOKEN0_COLLATERAL_AND_DEBT  | Any    | Loop: 1. Swap opposite token→token0, 2. Repay with wallet, 3. Withdraw→repay. Exit: debt=0 | TOKEN0_SUPPLY |
 * | TOKEN1_COLLATERAL_AND_DEBT  | Any    | Loop: 1. Swap opposite token→token1, 2. Repay with wallet, 3. Withdraw→repay. Exit: debt=0 | TOKEN1_SUPPLY |
 */
export async function fixSameTokenCollateralAndDebt({
  tokenSlot, // 'token0' or 'token1' - the token that has both collateral and debt
  tokenService,
  userAddress,
  lendingProviderManager,
  signingWallet,
  chain,
  aggregator = 'kyberswap',
  slippage = '1.0',
  approveToken = false,
  signalPrice = null,
}) {
  const token = tokenService.get(tokenSlot);
  const tokenContract = tokenService.getContract(tokenSlot);
  const otherSlot = tokenService.getOppositeSlot(tokenSlot);
  const otherToken = tokenService.get(otherSlot);

  const swapDirection = otherSlot === 'token0' ? TradeDirection.TOKEN0_TO_TOKEN1 : TradeDirection.TOKEN1_TO_TOKEN0;

  // Get position data - use the slot where we have collateral for lending provider
  const providerData = lendingProviderManager.readLendingPosition(otherSlot);
  const providerPosition = providerData.position;

  const collateral = parseFloat(providerPosition[tokenSlot].collateral);
  const debt = parseFloat(providerPosition[tokenSlot].debt);
  const priceUsd = parseFloat(providerPosition[tokenSlot].usdPrice);
  const otherPriceUsd = parseFloat(providerPosition[otherSlot].usdPrice);

  console.log(`[FixSameTokenDebt] ${token.symbol} collateral: ${collateral}, debt: ${debt}`);

  if (debt === 0) {
    console.log(`[FixSameTokenDebt] No same-token debt. Nothing to fix.`);
    return '';
  }

  let lastHash = '';

  // Read wallet balance (prefer cached values, fall back to direct read for tests)
  let otherWalletNum;
  if (tokenService.hasPosition()) {
    const cachedWalletPosition = tokenService.readPosition({ userAddress });
    otherWalletNum = cachedWalletPosition[otherSlot].wallet;
  } else {
    // Fallback for tests that don't populate cache
    const otherTokenContract = tokenService.getContract(otherSlot);
    const otherBal = await otherTokenContract.balanceOf(userAddress);
    otherWalletNum = parseFloat(ethers.formatUnits(otherBal, otherToken.decimals));
  }

  // Step 1: Check if we have the opposite token in wallet - swap it to debt token first (use cached balance)
  if (otherWalletNum > 0) {
    const otherWalletBalance = ethers.parseUnits(otherWalletNum.toFixed(otherToken.decimals), otherToken.decimals);
    console.log(`[FixSameTokenDebt] Found ${otherWalletNum} ${otherToken.symbol} in wallet. Swapping to ${token.symbol}...`);

    await executeSwap(
      chain,
      otherToken.address,
      token.address,
      otherWalletBalance.toString(),
      signingWallet,
      aggregator,
      slippage,
      false,
      approveToken,
      {
        signalPrice,
        swapDirection,
        fromSymbol: otherToken.symbol,
        toSymbol: token.symbol,
        fromDecimals: otherToken.decimals,
        toDecimals: token.decimals,
        fromPriceUsd: otherPriceUsd,
        toPriceUsd: priceUsd
      }
    );
  }

  // Step 2: Check wallet balance of the debt token (including any just swapped)
  const walletBalance = await tokenContract.balanceOf(userAddress);
  const walletBalanceHuman = parseFloat(ethers.formatUnits(walletBalance, token.decimals));

  if (walletBalanceHuman > 0) {
    // Repay debt using wallet tokens
    const repayAmount = Math.min(walletBalanceHuman, debt);
    console.log(`[FixSameTokenDebt] Repaying ${repayAmount} ${token.symbol} debt using wallet balance...`);

    const repayHash = await lendingProviderManager.repay(
      tokenSlot,
      {
        tokenContract: tokenContract,
        amount: repayAmount >= debt ? "max" : repayAmount.toFixed(18),
        assetDecimals: token.decimals,
        priceUsd: priceUsd,
        tokenSymbol: token.symbol,
        onBehalfOf: userAddress,
        approve: approveToken
      }
    );
    lastHash = repayHash;
    console.log(`[FixSameTokenDebt] Repaid ${token.symbol} debt`);
  }

  // Step 3: Loop to withdraw collateral and repay debt until fully repaid
  const MAX_ITERATIONS = 20;

  for (let iteration = 1; iteration <= MAX_ITERATIONS; iteration++) {
    // Refresh on-chain position before reading (cached data may be stale after withdraw/repay)
    // Invalidate caches and fetch fresh position data
    lendingProviderManager.invalidateAllCaches();
    await fetchPosition({ tokenService, userAddress, providers: lendingProviderManager.getBestMarkets(), signer: signingWallet });

    const loopProviderData = lendingProviderManager.readLendingPosition(otherSlot);
    const loopPosition = loopProviderData.position;
    const loopDebt = parseFloat(loopPosition[tokenSlot].debt);
    const loopCollateral = parseFloat(loopPosition[tokenSlot].collateral);
    const loopPriceUsd = parseFloat(loopPosition[tokenSlot].usdPrice);

    // Exit if debt is fully repaid
    if (loopDebt <= 0) {
      console.log(`[FixSameTokenDebt] Debt fully repaid after ${iteration - 1} iterations.`);
      break;
    }

    // Exit if no collateral left
    if (loopCollateral <= 0) {
      console.log(`[FixSameTokenDebt] No collateral remaining. Debt: ${loopDebt} ${token.symbol}`);
      break;
    }

    console.log(`[FixSameTokenDebt] Iteration ${iteration}: collateral=${loopCollateral.toFixed(8)}, debt=${loopDebt.toFixed(8)}`);

    // Calculate how much we can safely withdraw
    const collateralValueUsd = loopCollateral * loopPriceUsd;
    const debtValueUsd = loopDebt * loopPriceUsd;
    const loopTradingLtv = loopProviderData.tradingLtv;
    const requiredCollateralUsd = debtValueUsd / loopTradingLtv;
    const excessCollateralUsd = collateralValueUsd - requiredCollateralUsd;

    if (excessCollateralUsd <= 0) {
      console.log(`[FixSameTokenDebt] Cannot withdraw more collateral safely. Excess: $${excessCollateralUsd.toFixed(4)}`);
      break;
    }

    const withdrawAmount = Math.min(excessCollateralUsd / loopPriceUsd, loopCollateral - loopDebt);

    if (withdrawAmount <= 0) {
      console.log(`[FixSameTokenDebt] Withdraw amount is zero or negative. Breaking.`);
      break;
    }

    console.log(`[FixSameTokenDebt] Withdrawing ${withdrawAmount.toFixed(6)} ${token.symbol} (~$${(withdrawAmount * loopPriceUsd).toFixed(2)})...`);
    
    const withdrawHash = await lendingProviderManager.withdrawCollateral(
      otherSlot,
      {
        tokenContract: tokenContract,
        amount: withdrawAmount.toFixed(6),
        assetDecimals: token.decimals,
        priceUsd: loopPriceUsd,
        tokenSymbol: token.symbol,
        receiver: userAddress
      }
    );
    lastHash = withdrawHash;

    // Repay with withdrawn amount
    const repayHash = await lendingProviderManager.repay(
      tokenSlot,
      {
        tokenContract: tokenContract,
        amount: withdrawAmount >= loopDebt ? "max" : withdrawAmount.toFixed(18),
        assetDecimals: token.decimals,
        priceUsd: loopPriceUsd,
        tokenSymbol: token.symbol,
        onBehalfOf: userAddress,
        approve: approveToken
      }
    );
    lastHash = repayHash;
  }

  return lastHash;
}

/**
 * Fix BOTH_COLLATERAL_NO_DEBT
 * Where both tokens are collateral but there's no debt.
 * Strategy: Withdraw the collateral that doesn't align with signal.
 *
 * | Position                | Signal     | Action                                    | Result        |
 * |-------------------------|------------|-------------------------------------------|---------------|
 * | BOTH_COLLATERAL_NO_DEBT | TOKEN1_BUY | Withdraw token0 collateral (keep token1) | TOKEN1_SUPPLY |
 * | BOTH_COLLATERAL_NO_DEBT | TOKEN0_BUY | Withdraw token1 collateral (keep token0) | TOKEN0_SUPPLY |
 */
export async function fixBothCollateralNoDebt({
  signal, // 'TOKEN0_BUY' or 'TOKEN1_BUY' - determines which collateral to keep
  tokenService,
  userAddress,
  lendingProviderManager,
}) {
  // If TOKEN1_BUY, keep token1 collateral, withdraw token0
  // If TOKEN0_BUY, keep token0 collateral, withdraw token1
  const withdrawSlot = signal === 'TOKEN1_BUY' || signal === 'TOKEN0_MEAN_REVERT' ? 'token0' : 'token1';
  const keepSlot = tokenService.getOppositeSlot(withdrawSlot);

  const withdrawToken = tokenService.get(withdrawSlot);
  const withdrawContract = tokenService.getContract(withdrawSlot);

  const providerData = lendingProviderManager.readLendingPosition(keepSlot);
  const providerPosition = providerData.position;

  const collateral = parseFloat(providerPosition[withdrawSlot].collateral);
  const priceUsd = parseFloat(providerPosition[withdrawSlot].usdPrice);

  console.log(`[FixBothCollateralNoDebt] Withdrawing ${withdrawToken.symbol} collateral (${collateral})...`);

  if (collateral === 0) {
    console.log(`[FixBothCollateralNoDebt] No ${withdrawToken.symbol} collateral to withdraw.`);
    return '';
  }

  const withdrawHash = await lendingProviderManager.withdrawCollateral(
    keepSlot,
    {
      tokenContract: withdrawContract,
      amount: "max",
      assetDecimals: withdrawToken.decimals,
      priceUsd: priceUsd,
      tokenSymbol: withdrawToken.symbol,
      receiver: userAddress
    }
  );

  console.log(`[FixBothCollateralNoDebt] Withdrew all ${withdrawToken.symbol} collateral`);
  return withdrawHash;
}

/**
 * Fix BOTH_COLLATERAL_TOKEN0_DEBT or BOTH_COLLATERAL_TOKEN1_DEBT
 * Where both tokens are collateral and one token has debt.
 * Strategy depends on signal:
 * - If signal aligns with debt direction: loop withdraw wrong collateral, repay if needed → normal position (or supply if debt fully repaid)
 * - If signal opposes debt: loop withdraw, swap, repay → until no debt remains
 *
 * | Position                    | Signal     | Aligns? | Action                                                                                                  | Result                    |
 * |-----------------------------|------------|---------|---------------------------------------------------------------------------------------------------------|---------------------------|
 * | BOTH_COLLATERAL_TOKEN0_DEBT | TOKEN1_BUY | Yes     | Loop: 1. Withdraw token0 coll, 2. If blocked→repay debt (wallet or swap token1→token0). Exit: token0 coll=0 | TOKEN1 or TOKEN1_SUPPLY* |
 * | BOTH_COLLATERAL_TOKEN0_DEBT | TOKEN0_BUY | No      | Loop: 1. Withdraw token1 coll, 2. Swap token1→token0, 3. Repay token0 debt. Exit: debt=0                | TOKEN0_SUPPLY             |
 * | BOTH_COLLATERAL_TOKEN1_DEBT | TOKEN0_BUY | Yes     | Loop: 1. Withdraw token1 coll, 2. If blocked→repay debt (wallet or swap token0→token1). Exit: token1 coll=0 | TOKEN0 or TOKEN0_SUPPLY* |
 * | BOTH_COLLATERAL_TOKEN1_DEBT | TOKEN1_BUY | No      | Loop: 1. Withdraw token0 coll, 2. Swap token0→token1, 3. Repay token1 debt. Exit: debt=0                | TOKEN1_SUPPLY             |
 *
 * (*) When signal aligns with debt, the result is typically a leveraged position (TOKEN0/TOKEN1).
 *     However, if the debt amount is small enough to be fully repaid during the process,
 *     the result may be a supply-only position (TOKEN0_SUPPLY/TOKEN1_SUPPLY) instead.
 */
export async function fixBothCollateralSingleDebt({
  debtSlot, // 'token0' or 'token1' - which token has debt
  signal,
  tokenService,
  userAddress,
  lendingProviderManager,
  signingWallet,
  chain,
  aggregator = 'kyberswap',
  slippage = '1.0',
  approveToken = false,
  signalPrice = null,
}) {
  const keepSlot = tokenService.getOppositeSlot(debtSlot);
  const MAX_ITERATIONS = 20;

  // Determine if signal aligns with keeping the debt
  // TOKEN1 position = token1 collateral + token0 debt
  // TOKEN0 position = token0 collateral + token1 debt
  const signalWantsToken1Position = signal === 'TOKEN1_BUY' || signal === 'TOKEN0_MEAN_REVERT';
  const currentDebtSupportsToken1Position = debtSlot === 'token0'; // token0 debt = TOKEN1 position

  let lastHash = '';

  if (signalWantsToken1Position === currentDebtSupportsToken1Position) {
    // Signal aligns - keep debt, remove wrong collateral (same token as debt)
    // For BOTH_COLLATERAL_TOKEN0_DEBT + TOKEN1_BUY: remove token0 collateral, keep token1 coll + token0 debt
    const wrongCollateralSlot = debtSlot;
    const wrongCollateralToken = tokenService.get(wrongCollateralSlot);
    const wrongCollateralContract = tokenService.getContract(wrongCollateralSlot);
    const debtToken = tokenService.get(debtSlot);
    const debtContract = tokenService.getContract(debtSlot);
    const keepToken = tokenService.get(keepSlot);
    const keepContract = tokenService.getContract(keepSlot);

    const swapDirection = keepSlot === 'token0' ? TradeDirection.TOKEN0_TO_TOKEN1 : TradeDirection.TOKEN1_TO_TOKEN0;

    console.log(`[FixBothCollateralSingleDebt] Signal aligns. Removing ${wrongCollateralToken.symbol} collateral...`);

    for (let iteration = 1; iteration <= MAX_ITERATIONS; iteration++) {
      // Refresh on-chain position before reading (cached data may be stale after withdraw/repay)
      // Invalidate caches and fetch fresh position data
      lendingProviderManager.invalidateAllCaches();
      await fetchPosition({ tokenService, userAddress, providers: lendingProviderManager.getBestMarkets(), signer: signingWallet });

      const token0ProviderData = lendingProviderManager.readLendingPosition('token1');
      const token1ProviderData = lendingProviderManager.readLendingPosition('token0');
      const providerPosition = token0ProviderData.position;

      const wrongCollateral = parseFloat(providerPosition[wrongCollateralSlot].collateral);
      const wrongPriceUsd = parseFloat(providerPosition[wrongCollateralSlot].usdPrice);
      const keepCollateral = parseFloat(providerPosition[keepSlot].collateral);
      const keepPriceUsd = parseFloat(providerPosition[keepSlot].usdPrice);
      const debt = parseFloat(providerPosition[debtSlot].debt);
      const debtPriceUsd = parseFloat(providerPosition[debtSlot].usdPrice);

      // Exit if no wrong collateral remaining
      if (wrongCollateral <= 0) {
        console.log(`[FixBothCollateralSingleDebt] No ${wrongCollateralToken.symbol} collateral remaining. Done.`);
        break;
      }

      console.log(`[FixBothCollateralSingleDebt] Iteration ${iteration}: wrongColl=${wrongCollateral.toFixed(6)}, debt=${debt.toFixed(6)}`);

      // Calculate how much we can withdraw
      const wrongLtv = wrongCollateralSlot === 'token0' ? token0ProviderData.tradingLtv : token1ProviderData.tradingLtv;
      const keepLtv = keepSlot === 'token0' ? token0ProviderData.tradingLtv : token1ProviderData.tradingLtv;

      const wrongCollateralUsd = wrongCollateral * wrongPriceUsd;
      const keepCollateralUsd = keepCollateral * keepPriceUsd;
      const debtUsd = debt * debtPriceUsd;
      const maxBorrowableUsd = wrongCollateralUsd * wrongLtv + keepCollateralUsd * keepLtv;
      const excessUsd = (maxBorrowableUsd - debtUsd) / wrongLtv;

      const withdrawUsd = Math.min(excessUsd, wrongCollateralUsd);
      const withdrawAmount = withdrawUsd / wrongPriceUsd;

      // Step 1: Withdraw as much wrong collateral as we can
      if (withdrawAmount > 0) {
        console.log(`[FixBothCollateralSingleDebt] Withdrawing ${withdrawAmount.toFixed(6)} ${wrongCollateralToken.symbol}...`);

        const withdrawHash = await lendingProviderManager.withdrawCollateral(
          keepSlot,
          {
            tokenContract: wrongCollateralContract,
            amount: withdrawAmount >= wrongCollateral ? "max" : withdrawAmount.toFixed(6),
            assetDecimals: wrongCollateralToken.decimals,
            priceUsd: wrongPriceUsd,
            tokenSymbol: wrongCollateralToken.symbol,
            receiver: userAddress
          }
        );
        lastHash = withdrawHash;
      }

      // Re-check if wrong collateral is fully removed
      const updatedData = lendingProviderManager.readLendingPosition(keepSlot);
      const remainingWrongCollateral = parseFloat(updatedData.position[wrongCollateralSlot].collateral);

      if (remainingWrongCollateral <= 0) {
        console.log(`[FixBothCollateralSingleDebt] Fully withdrew ${wrongCollateralToken.symbol} collateral.`);
        break;
      }

      // Step 2: Can't fully withdraw, need to repay debt
      console.log(`[FixBothCollateralSingleDebt] Still have ${remainingWrongCollateral.toFixed(6)} ${wrongCollateralToken.symbol}. Repaying debt...`);

      // First check wallet for debt token (note: withdrawn wrong collateral IS the debt token)
      const debtWalletBalance = await debtContract.balanceOf(userAddress);
      if (debtWalletBalance > 0n) {
        const debtWalletHuman = ethers.formatUnits(debtWalletBalance, debtToken.decimals);
        const currentDebt = parseFloat(updatedData.position[debtSlot].debt);
        console.log(`[FixBothCollateralSingleDebt] Repaying ${debtWalletHuman} ${debtToken.symbol} from wallet...`);

        const repayHash = await lendingProviderManager.repay(
          debtSlot,
          {
            tokenContract: debtContract,
            amount: parseFloat(debtWalletHuman) >= currentDebt ? "max" : debtWalletHuman,
            assetDecimals: debtToken.decimals,
            priceUsd: debtPriceUsd,
            tokenSymbol: debtToken.symbol,
            onBehalfOf: userAddress,
            approve: approveToken
          }
        );
        lastHash = repayHash;
        continue;
      }

      // No debt token in wallet - swap keep token from wallet to debt token
      const keepWalletBalance = await keepContract.balanceOf(userAddress);
      if (keepWalletBalance > 0n) {
        const keepWalletHuman = ethers.formatUnits(keepWalletBalance, keepToken.decimals);
        console.log(`[FixBothCollateralSingleDebt] Swapping ${keepWalletHuman} ${keepToken.symbol} to ${debtToken.symbol}...`);

        await executeSwap(
          chain,
          keepToken.address,
          debtToken.address,
          keepWalletBalance.toString(),
          signingWallet,
          aggregator,
          slippage,
          false,
          approveToken,
          {
            signalPrice,
            swapDirection,
            fromSymbol: keepToken.symbol,
            toSymbol: debtToken.symbol,
            fromDecimals: keepToken.decimals,
            toDecimals: debtToken.decimals,
            fromPriceUsd: keepPriceUsd,
            toPriceUsd: debtPriceUsd
          }
        );

        // Repay with swapped tokens
        const swappedBalance = await debtContract.balanceOf(userAddress);
        if (swappedBalance > 0n) {
          const swappedHuman = ethers.formatUnits(swappedBalance, debtToken.decimals);
          const currentDebt = parseFloat(updatedData.position[debtSlot].debt);

          const repayHash = await lendingProviderManager.repay(
            debtSlot,
            {
              tokenContract: debtContract,
              amount: parseFloat(swappedHuman) >= currentDebt ? "max" : swappedHuman,
              assetDecimals: debtToken.decimals,
              priceUsd: debtPriceUsd,
              tokenSymbol: debtToken.symbol,
              onBehalfOf: userAddress,
              approve: approveToken
            }
          );
          lastHash = repayHash;
        }
      } else {
        console.log(`[FixBothCollateralSingleDebt] No tokens in wallet to repay. Breaking.`);
        break;
      }
    }

    return lastHash;

  } else {
    // Signal opposes debt - remove debt entirely
    // For BOTH_COLLATERAL_TOKEN0_DEBT + TOKEN0_BUY: remove token0 debt, keep token0 collateral
    const withdrawSlot = keepSlot; // withdraw the collateral opposite to debt to swap for repayment
    const withdrawToken = tokenService.get(withdrawSlot);
    const withdrawContract = tokenService.getContract(withdrawSlot);
    const debtToken = tokenService.get(debtSlot);
    const debtContract = tokenService.getContract(debtSlot);

    const swapDirection = withdrawSlot === 'token0' ? TradeDirection.TOKEN0_TO_TOKEN1 : TradeDirection.TOKEN1_TO_TOKEN0;

    console.log(`[FixBothCollateralSingleDebt] Signal opposes. Removing ${debtToken.symbol} debt...`);

    for (let iteration = 1; iteration <= MAX_ITERATIONS; iteration++) {
      // Refresh on-chain position before reading (cached data may be stale after withdraw/repay)
      // Invalidate caches and fetch fresh position data
      lendingProviderManager.invalidateAllCaches();
      await fetchPosition({ tokenService, userAddress, providers: lendingProviderManager.getBestMarkets(), signer: signingWallet });

      const token0ProviderData = lendingProviderManager.readLendingPosition('token1');
      const token1ProviderData = lendingProviderManager.readLendingPosition('token0');
      const providerPosition = token0ProviderData.position;

      const debt = parseFloat(providerPosition[debtSlot].debt);
      const debtPriceUsd = parseFloat(providerPosition[debtSlot].usdPrice);

      // Exit if no debt remaining
      if (debt <= 0) {
        console.log(`[FixBothCollateralSingleDebt] No ${debtToken.symbol} debt remaining. Done.`);
        break;
      }

      const withdrawCollateral = parseFloat(providerPosition[withdrawSlot].collateral);
      const withdrawPriceUsd = parseFloat(providerPosition[withdrawSlot].usdPrice);
      const keepCollateral = parseFloat(providerPosition[debtSlot].collateral);
      const keepPriceUsd = parseFloat(providerPosition[debtSlot].usdPrice);

      console.log(`[FixBothCollateralSingleDebt] Iteration ${iteration}: debt=${debt.toFixed(6)}, withdrawColl=${withdrawCollateral.toFixed(6)}`);

      // Calculate how much we can withdraw
      const withdrawLtv = withdrawSlot === 'token0' ? token0ProviderData.tradingLtv : token1ProviderData.tradingLtv;
      const keepLtv = debtSlot === 'token0' ? token0ProviderData.tradingLtv : token1ProviderData.tradingLtv;

      const withdrawCollateralUsd = withdrawCollateral * withdrawPriceUsd;
      const keepCollateralUsd = keepCollateral * keepPriceUsd;
      const debtUsd = debt * debtPriceUsd;
      const maxBorrowableUsd = withdrawCollateralUsd * withdrawLtv + keepCollateralUsd * keepLtv;
      const excessUsd = (maxBorrowableUsd - debtUsd) / withdrawLtv;

      const withdrawUsd = Math.min(excessUsd, withdrawCollateralUsd);
      const withdrawAmount = withdrawUsd / withdrawPriceUsd;

      if (withdrawAmount <= 0) {
        console.log(`[FixBothCollateralSingleDebt] Cannot withdraw safely. Breaking.`);
        break;
      }

      // Step 1: Withdraw
      console.log(`[FixBothCollateralSingleDebt] Withdrawing ${withdrawAmount.toFixed(6)} ${withdrawToken.symbol}...`);

      const withdrawHash = await lendingProviderManager.withdrawCollateral(
        debtSlot,
        {
          tokenContract: withdrawContract,
          amount: withdrawAmount >= withdrawCollateral ? "max" : withdrawAmount.toFixed(6),
          assetDecimals: withdrawToken.decimals,
          priceUsd: withdrawPriceUsd,
          tokenSymbol: withdrawToken.symbol,
          receiver: userAddress
        }
      );
      lastHash = withdrawHash;

      // Step 2: Swap to debt token
      const walletBalance = await withdrawContract.balanceOf(userAddress);
      if (walletBalance > 0n) {
        console.log(`[FixBothCollateralSingleDebt] Swapping to ${debtToken.symbol}...`);
        await executeSwap(
          chain,
          withdrawToken.address,
          debtToken.address,
          walletBalance.toString(),
          signingWallet,
          aggregator,
          slippage,
          false,
          approveToken,
          {
            signalPrice,
            swapDirection,
            fromSymbol: withdrawToken.symbol,
            toSymbol: debtToken.symbol,
            fromDecimals: withdrawToken.decimals,
            toDecimals: debtToken.decimals,
            fromPriceUsd: withdrawPriceUsd,
            toPriceUsd: debtPriceUsd
          }
        );
      }

      // Step 3: Repay debt
      const debtWalletBalance = await debtContract.balanceOf(userAddress);
      if (debtWalletBalance > 0n) {
        const debtWalletHuman = ethers.formatUnits(debtWalletBalance, debtToken.decimals);
        console.log(`[FixBothCollateralSingleDebt] Repaying ${debtWalletHuman} ${debtToken.symbol} debt...`);

        const repayHash = await lendingProviderManager.repay(
          debtSlot,
          {
            tokenContract: debtContract,
            amount: parseFloat(debtWalletHuman) >= debt ? "max" : debtWalletHuman,
            assetDecimals: debtToken.decimals,
            priceUsd: debtPriceUsd,
            tokenSymbol: debtToken.symbol,
            onBehalfOf: userAddress,
            approve: approveToken
          }
        );
        lastHash = repayHash;
      }
    }

    return lastHash;
  }
}

/**
 * Fix BOTH_DEBT_BOTH_COLLATERAL
 * Where both tokens have collateral and both have debt.
 * Strategy: Loop to repay one debt based on signal direction.
 * Prioritize withdrawing unwanted collateral first (opposite token from debt), then wanted collateral if needed.
 * Swap withdrawn tokens to debt token for repayment.
 *
 * | Position                  | Signal     | Action                                                                                                                                          | Result                    |
 * |---------------------------|------------|-------------------------------------------------------------------------------------------------------------------------------------------------|---------------------------|
 * | BOTH_DEBT_BOTH_COLLATERAL | TOKEN1_BUY | Loop: 1. Withdraw token0 coll (unwanted), 2. If needed, withdraw token1 coll, 3. Swap token0→token1, 4. Repay token1 debt. Exit: token1 debt=0 | BOTH_COLLATERAL_TOKEN0_DEBT |
 * | BOTH_DEBT_BOTH_COLLATERAL | TOKEN0_BUY | Loop: 1. Withdraw token1 coll (unwanted), 2. If needed, withdraw token0 coll, 3. Swap token1→token0, 4. Repay token0 debt. Exit: token0 debt=0 | BOTH_COLLATERAL_TOKEN1_DEBT |
 */
export async function fixBothDebtBothCollateral({
  signal,
  tokenService,
  userAddress,
  lendingProviderManager,
  signingWallet,
  chain,
  aggregator = 'kyberswap',
  slippage = '1.0',
  approveToken = false,
  signalPrice = null,
}) {
  const MAX_ITERATIONS = 20;

  // If TOKEN1_BUY: want token1 collateral + token0 debt → repay token1 debt, withdraw token0 collateral first
  // If TOKEN0_BUY: want token0 collateral + token1 debt → repay token0 debt, withdraw token1 collateral first
  const unwantedDebtSlot = signal === 'TOKEN1_BUY' || signal === 'TOKEN0_MEAN_REVERT' ? 'token1' : 'token0';

  // TOKEN1_BUY: unwantedDebt=token1, wantedCollateral=token1, unwantedCollateral=token0
  // TOKEN0_BUY: unwantedDebt=token0, wantedCollateral=token0, unwantedCollateral=token1
  const wantedCollateralSlot = unwantedDebtSlot; // Same slot as unwanted debt
  const unwantedCollateralSlot = tokenService.getOppositeSlot(unwantedDebtSlot); // Opposite slot

  const unwantedDebtToken = tokenService.get(unwantedDebtSlot);
  const unwantedDebtContract = tokenService.getContract(unwantedDebtSlot);
  const unwantedCollateralToken = tokenService.get(unwantedCollateralSlot);
  const unwantedCollateralContract = tokenService.getContract(unwantedCollateralSlot);
  const wantedCollateralToken = tokenService.get(wantedCollateralSlot);
  const wantedCollateralContract = tokenService.getContract(wantedCollateralSlot);

  // Swap direction: unwanted collateral → unwanted debt token
  const swapDirection = unwantedCollateralSlot === 'token0' ? TradeDirection.TOKEN0_TO_TOKEN1 : TradeDirection.TOKEN1_TO_TOKEN0;

  console.log(`[FixBothDebtBothCollateral] Repaying ${unwantedDebtToken.symbol} debt. Prioritize withdrawing ${unwantedCollateralToken.symbol} collateral...`);

  let lastHash = '';

  for (let iteration = 1; iteration <= MAX_ITERATIONS; iteration++) {
    // Refresh on-chain position before reading (cached data may be stale after withdraw/repay)
    // Invalidate caches and fetch fresh position data
    lendingProviderManager.invalidateAllCaches();
    await fetchPosition({ tokenService, userAddress, providers: lendingProviderManager.getBestMarkets(), signer: signingWallet });

    const token0ProviderData = lendingProviderManager.readLendingPosition('token1');
    const token1ProviderData = lendingProviderManager.readLendingPosition('token0');
    const providerPosition = token0ProviderData.position;

    const unwantedDebt = parseFloat(providerPosition[unwantedDebtSlot].debt);
    const unwantedDebtPriceUsd = parseFloat(providerPosition[unwantedDebtSlot].usdPrice);

    // Exit if unwanted debt is fully repaid
    if (unwantedDebt <= 0) {
      console.log(`[FixBothDebtBothCollateral] ${unwantedDebtToken.symbol} debt fully repaid. Done.`);
      break;
    }

    const unwantedCollateral = parseFloat(providerPosition[unwantedCollateralSlot].collateral);
    const unwantedCollateralPriceUsd = parseFloat(providerPosition[unwantedCollateralSlot].usdPrice);
    const wantedCollateral = parseFloat(providerPosition[wantedCollateralSlot].collateral);
    const wantedCollateralPriceUsd = parseFloat(providerPosition[wantedCollateralSlot].usdPrice);
    const wantedDebt = parseFloat(providerPosition[wantedCollateralSlot].debt);

    console.log(`[FixBothDebtBothCollateral] Iteration ${iteration}: unwantedDebt=${unwantedDebt.toFixed(6)}, unwantedColl=${unwantedCollateral.toFixed(6)}, wantedColl=${wantedCollateral.toFixed(6)}`);

    // Calculate LTVs for both collaterals
    const token0Ltv = token0ProviderData.tradingLtv;
    const token1Ltv = token1ProviderData.tradingLtv;
    const unwantedLtv = unwantedCollateralSlot === 'token0' ? token0Ltv : token1Ltv;
    const wantedLtv = wantedCollateralSlot === 'token0' ? token0Ltv : token1Ltv;

    // Calculate total borrowing capacity: collateral0*ltv0 + collateral1*ltv1
    const unwantedCollateralUsd = unwantedCollateral * unwantedCollateralPriceUsd;
    const wantedCollateralUsd = wantedCollateral * wantedCollateralPriceUsd;
    const totalDebtUsd = unwantedDebt * unwantedDebtPriceUsd + wantedDebt * wantedCollateralPriceUsd;
    const maxBorrowableUsd = unwantedCollateralUsd * unwantedLtv + wantedCollateralUsd * wantedLtv;
    const totalExcessUsd = maxBorrowableUsd - totalDebtUsd;

    if (totalExcessUsd <= 0) {
      console.log(`[FixBothDebtBothCollateral] No excess collateral. Cannot withdraw. Breaking.`);
      break;
    }

    // Step 1: Prioritize withdrawing unwanted collateral first
    let withdrawnUnwantedUsd = 0;
    if (unwantedCollateral > 0) {
      const unwantedWithdrawUsd = Math.min(totalExcessUsd / unwantedLtv * unwantedLtv, unwantedCollateralUsd);
      const unwantedWithdrawAmount = unwantedWithdrawUsd / unwantedCollateralPriceUsd;

      if (unwantedWithdrawAmount > 0) {
        // Use "max" if withdrawing >= collateral (collateral compounds by block)
        const useMax = unwantedWithdrawAmount >= unwantedCollateral;
        // Use full precision string for amount (toFixed with asset decimals)
        const withdrawAmountStr = useMax ? "max" : unwantedWithdrawAmount.toFixed(unwantedCollateralToken.decimals);
        console.log(`[FixBothDebtBothCollateral] Withdrawing ${useMax ? "max" : unwantedWithdrawAmount.toFixed(6)} ${unwantedCollateralToken.symbol} (unwanted collateral)...`);

        const withdrawHash = await lendingProviderManager.withdrawCollateral(
          wantedCollateralSlot,
          {
            tokenContract: unwantedCollateralContract,
            amount: withdrawAmountStr,
            assetDecimals: unwantedCollateralToken.decimals,
            priceUsd: unwantedCollateralPriceUsd,
            tokenSymbol: unwantedCollateralToken.symbol,
            receiver: userAddress
          }
        );
        lastHash = withdrawHash;
        withdrawnUnwantedUsd = Math.min(unwantedWithdrawAmount, unwantedCollateral) * unwantedCollateralPriceUsd;
      }
    }

    // Step 2: If we still have excess capacity and need more, withdraw from wanted collateral
    const remainingExcessUsd = totalExcessUsd - withdrawnUnwantedUsd;
    if (remainingExcessUsd > 0 && wantedCollateral > 0) {
      const wantedWithdrawUsd = Math.min(remainingExcessUsd / wantedLtv * wantedLtv, wantedCollateralUsd);
      const wantedWithdrawAmount = wantedWithdrawUsd / wantedCollateralPriceUsd;

      // Minimum amount that won't round to 0 wei (1 wei = 10^-decimals)
      const minWantedWithdrawAmount = 1 / Math.pow(10, wantedCollateralToken.decimals);
      if (wantedWithdrawAmount >= minWantedWithdrawAmount) {
        // Use "max" if withdrawing >= collateral (collateral compounds by block)
        const useMax = wantedWithdrawAmount >= wantedCollateral;
        // Use full precision string for amount (toFixed with asset decimals)
        const withdrawAmountStr = useMax ? "max" : wantedWithdrawAmount.toFixed(wantedCollateralToken.decimals);
        console.log(`[FixBothDebtBothCollateral] Also withdrawing ${useMax ? "max" : wantedWithdrawAmount.toFixed(6)} ${wantedCollateralToken.symbol} (wanted collateral)...`);

        const withdrawHash = await lendingProviderManager.withdrawCollateral(
          unwantedDebtSlot,
          {
            tokenContract: wantedCollateralContract,
            amount: withdrawAmountStr,
            assetDecimals: wantedCollateralToken.decimals,
            priceUsd: wantedCollateralPriceUsd,
            tokenSymbol: wantedCollateralToken.symbol,
            receiver: userAddress
          }
        );
        lastHash = withdrawHash;
      }
    }

    // Step 3: Swap unwanted collateral token to debt token (if we have any)
    const unwantedWalletBalance = await unwantedCollateralContract.balanceOf(userAddress);
    if (unwantedWalletBalance > 0n) {
      const unwantedWalletHuman = ethers.formatUnits(unwantedWalletBalance, unwantedCollateralToken.decimals);
      console.log(`[FixBothDebtBothCollateral] Swapping ${unwantedWalletHuman} ${unwantedCollateralToken.symbol} to ${unwantedDebtToken.symbol}...`);

      await executeSwap(
        chain,
        unwantedCollateralToken.address,
        unwantedDebtToken.address,
        unwantedWalletBalance.toString(),
        signingWallet,
        aggregator,
        slippage,
        false,
        approveToken,
        {
          signalPrice,
          swapDirection,
          fromSymbol: unwantedCollateralToken.symbol,
          toSymbol: unwantedDebtToken.symbol,
          fromDecimals: unwantedCollateralToken.decimals,
          toDecimals: unwantedDebtToken.decimals,
          fromPriceUsd: unwantedCollateralPriceUsd,
          toPriceUsd: unwantedDebtPriceUsd
        }
      );
    }

    // Step 4: Swap wanted collateral token to debt token (if we withdrew any and it's different from debt token)
    // Note: wanted collateral slot is same as unwanted debt slot, so no swap needed for wanted collateral
    // (wanted collateral token IS the debt token)

    // Step 5: Repay unwanted debt with wallet balance
    const debtWalletBalance = await unwantedDebtContract.balanceOf(userAddress);
    if (debtWalletBalance > 0n) {
      const debtWalletHuman = ethers.formatUnits(debtWalletBalance, unwantedDebtToken.decimals);
      console.log(`[FixBothDebtBothCollateral] Repaying ${debtWalletHuman} ${unwantedDebtToken.symbol} debt...`);

      const repayHash = await lendingProviderManager.repay(
        unwantedDebtSlot,
        {
          tokenContract: unwantedDebtContract,
          amount: parseFloat(debtWalletHuman) >= unwantedDebt ? "max" : debtWalletHuman,
          assetDecimals: unwantedDebtToken.decimals,
          priceUsd: unwantedDebtPriceUsd,
          tokenSymbol: unwantedDebtToken.symbol,
          onBehalfOf: userAddress,
          approve: approveToken
        }
      );
      lastHash = repayHash;
    } else {
      console.log(`[FixBothDebtBothCollateral] No ${unwantedDebtToken.symbol} in wallet to repay. Breaking.`);
      break;
    }
  }

  return lastHash;
}

/**
 * Fix BOTH_DEBT_TOKEN0_COLLATERAL or BOTH_DEBT_TOKEN1_COLLATERAL
 * Where one token is collateral and both tokens have debt.
 * Strategy: Repay the debt that has no opposite collateral (the "orphan" debt).
 *
 * For BOTH_DEBT_TOKEN0_COLLATERAL: token0 collateral, token0 debt, token1 debt
 *   - Orphan debt is token1 (no token1 collateral)
 *   - Repay token1 debt → becomes TOKEN0_COLLATERAL_AND_DEBT
 *
 * For BOTH_DEBT_TOKEN1_COLLATERAL: token1 collateral, token0 debt, token1 debt
 *   - Orphan debt is token0 (no token0 collateral)
 *   - Repay token0 debt → becomes TOKEN1_COLLATERAL_AND_DEBT
 *
 * | Position                    | Signal | Action                                                                                                                              | Result                     |
 * |-----------------------------|--------|-------------------------------------------------------------------------------------------------------------------------------------|----------------------------|
 * | BOTH_DEBT_TOKEN0_COLLATERAL | Any    | Tier1: Repay token1 with wallet. Tier2: Swap token0 wallet→token1, repay. Tier3 Loop: Withdraw token0→swap→repay. Exit: token1 debt=0 | TOKEN0_COLLATERAL_AND_DEBT |
 * | BOTH_DEBT_TOKEN1_COLLATERAL | Any    | Tier1: Repay token0 with wallet. Tier2: Swap token1 wallet→token0, repay. Tier3 Loop: Withdraw token1→swap→repay. Exit: token0 debt=0 | TOKEN1_COLLATERAL_AND_DEBT |
 */
export async function fixSingleCollateralBothDebt({
  collateralSlot, // 'token0' or 'token1' - which token has collateral
  tokenService,
  userAddress,
  lendingProviderManager,
  signingWallet,
  chain,
  aggregator = 'kyberswap',
  slippage = '1.0',
  approveToken = false,
  signalPrice = null,
}) {
  // The orphan debt is on the opposite slot (no collateral backs it)
  const orphanDebtSlot = tokenService.getOppositeSlot(collateralSlot);
  const orphanDebtToken = tokenService.get(orphanDebtSlot);
  const orphanDebtContract = tokenService.getContract(orphanDebtSlot);

  const collateralToken = tokenService.get(collateralSlot);
  const collateralContract = tokenService.getContract(collateralSlot);

  const swapDirection = collateralSlot === 'token0' ? TradeDirection.TOKEN0_TO_TOKEN1 : TradeDirection.TOKEN1_TO_TOKEN0;

  // Get position data and LTVs
  const token0ProviderData = lendingProviderManager.readLendingPosition('token1');
  const token1ProviderData = lendingProviderManager.readLendingPosition('token0');
  const collateralLtv = collateralSlot === 'token0' ? token0ProviderData.tradingLtv : token1ProviderData.tradingLtv;

  const providerPosition = token0ProviderData.position;

  const collateral = parseFloat(providerPosition[collateralSlot].collateral);
  const collateralPriceUsd = parseFloat(providerPosition[collateralSlot].usdPrice);
  const orphanDebt = parseFloat(providerPosition[orphanDebtSlot].debt);
  const orphanDebtPriceUsd = parseFloat(providerPosition[orphanDebtSlot].usdPrice);
  const sameTokenDebt = parseFloat(providerPosition[collateralSlot].debt);

  console.log(`[FixSingleCollateralBothDebt] ${collateralToken.symbol} collateral: ${collateral}`);
  console.log(`[FixSingleCollateralBothDebt] Orphan ${orphanDebtToken.symbol} debt: ${orphanDebt} (no collateral backs this)`);
  console.log(`[FixSingleCollateralBothDebt] Same-token ${collateralToken.symbol} debt: ${sameTokenDebt}`);

  if (orphanDebt === 0) {
    console.log(`[FixSingleCollateralBothDebt] No orphan debt to repay.`);
    return '';
  }

  let lastHash = '';

  // Read wallet balances (prefer cached values, fall back to direct read for tests)
  let debtWalletNum, collateralWalletNum;
  if (tokenService.hasPosition()) {
    const cachedWalletPosition = tokenService.readPosition({ userAddress });
    debtWalletNum = cachedWalletPosition[orphanDebtSlot].wallet;
    collateralWalletNum = cachedWalletPosition[collateralSlot].wallet;
  } else {
    // Fallback for tests that don't populate cache
    const [debtBal, collateralBal] = await Promise.all([
      orphanDebtContract.balanceOf(userAddress),
      collateralContract.balanceOf(userAddress),
    ]);
    debtWalletNum = parseFloat(ethers.formatUnits(debtBal, orphanDebtToken.decimals));
    collateralWalletNum = parseFloat(ethers.formatUnits(collateralBal, collateralToken.decimals));
  }

  // TIER 1: Check wallet balance of orphan debt token (use cached balance)
  const debtWalletHuman = debtWalletNum;

  if (debtWalletHuman >= orphanDebt) {
    console.log(`[FixSingleCollateralBothDebt] TIER 1: Wallet has enough ${orphanDebtToken.symbol} (${debtWalletHuman}) to repay debt (${orphanDebt})`);

    const repayHash = await lendingProviderManager.repay(
      orphanDebtSlot,
      {
        tokenContract: orphanDebtContract,
        amount: "max",
        assetDecimals: orphanDebtToken.decimals,
        priceUsd: orphanDebtPriceUsd,
        tokenSymbol: orphanDebtToken.symbol,
        onBehalfOf: userAddress,
        approve: approveToken
      }
    );
    return repayHash;
  }

  // Calculate remaining amount needed after using wallet balance
  let remainingDebtToRepay = orphanDebt - debtWalletHuman;
  let remainingDebtUsd = remainingDebtToRepay * orphanDebtPriceUsd;

  // If we have some debt tokens, repay what we can first
  if (debtWalletHuman > 0) {
    console.log(`[FixSingleCollateralBothDebt] TIER 1: Repaying partial ${debtWalletHuman} ${orphanDebtToken.symbol} from wallet...`);

    const repayHash = await lendingProviderManager.repay(
      orphanDebtSlot,
      {
        tokenContract: orphanDebtContract,
        amount: debtWalletHuman.toFixed(18),
        assetDecimals: orphanDebtToken.decimals,
        priceUsd: orphanDebtPriceUsd,
        tokenSymbol: orphanDebtToken.symbol,
        onBehalfOf: userAddress,
        approve: approveToken
      }
    );
    lastHash = repayHash;
  }

  // TIER 2: Check collateral token in wallet and swap to debt token (use cached balance)
  const collateralWalletHuman = collateralWalletNum;
  const collateralWalletUsd = collateralWalletHuman * collateralPriceUsd;

  if (collateralWalletHuman > 0) {
    // Calculate how much collateral to swap (remaining debt + 10% margin, up to max wallet balance)
    const targetSwapUsd = remainingDebtUsd * 1.1; // 10% margin
    const swapAmountUsd = Math.min(targetSwapUsd, collateralWalletUsd);
    const swapAmount = swapAmountUsd / collateralPriceUsd;

    console.log(`[FixSingleCollateralBothDebt] TIER 2: Swapping ${swapAmount.toFixed(6)} ${collateralToken.symbol} (~$${swapAmountUsd.toFixed(2)}) to ${orphanDebtToken.symbol}...`);

    // Use token's actual decimals for precision (computed value with buffer, Rule 4 applies)
    const swapAmountWei = ethers.parseUnits(swapAmount.toFixed(collateralToken.decimals), collateralToken.decimals);

    await executeSwap(
      chain,
      collateralToken.address,
      orphanDebtToken.address,
      swapAmountWei.toString(),
      signingWallet,
      aggregator,
      slippage,
      false,
      approveToken,
      {
        signalPrice,
        swapDirection,
        fromSymbol: collateralToken.symbol,
        toSymbol: orphanDebtToken.symbol,
        fromDecimals: collateralToken.decimals,
        toDecimals: orphanDebtToken.decimals,
        fromPriceUsd: collateralPriceUsd,
        toPriceUsd: orphanDebtPriceUsd
      }
    );

    // Check if we now have enough to repay
    const newDebtWalletBalance = await orphanDebtContract.balanceOf(userAddress);
    const newDebtWalletHuman = parseFloat(ethers.formatUnits(newDebtWalletBalance, orphanDebtToken.decimals));

    // Re-fetch remaining debt
    const updatedProviderData = lendingProviderManager.readLendingPosition(orphanDebtSlot);
    const updatedOrphanDebt = parseFloat(updatedProviderData.position[orphanDebtSlot].debt);

    if (newDebtWalletHuman >= updatedOrphanDebt) {
      console.log(`[FixSingleCollateralBothDebt] TIER 2: Now have enough to repay. Repaying max...`);

      const repayHash = await lendingProviderManager.repay(
        orphanDebtSlot,
        {
          tokenContract: orphanDebtContract,
          amount: "max",
          assetDecimals: orphanDebtToken.decimals,
          priceUsd: orphanDebtPriceUsd,
          tokenSymbol: orphanDebtToken.symbol,
          onBehalfOf: userAddress,
          approve: approveToken
        }
      );
      return repayHash;
    }

    // Repay what we can
    if (newDebtWalletHuman > 0) {
      console.log(`[FixSingleCollateralBothDebt] TIER 2: Repaying ${newDebtWalletHuman} ${orphanDebtToken.symbol}...`);

      const repayHash = await lendingProviderManager.repay(
        orphanDebtSlot,
        {
          tokenContract: orphanDebtContract,
          amount: newDebtWalletHuman.toFixed(18),
          assetDecimals: orphanDebtToken.decimals,
          priceUsd: orphanDebtPriceUsd,
          tokenSymbol: orphanDebtToken.symbol,
          onBehalfOf: userAddress,
          approve: approveToken
        }
      );
      lastHash = repayHash;
    }

    // Update remaining debt
    const latestProviderData = lendingProviderManager.readLendingPosition(orphanDebtSlot);
    remainingDebtToRepay = parseFloat(latestProviderData.position[orphanDebtSlot].debt);
    remainingDebtUsd = remainingDebtToRepay * orphanDebtPriceUsd;
  }

  // TIER 3: Loop to withdraw collateral, swap, and repay until orphan debt is fully repaid
  const MAX_ITERATIONS = 20;

  for (let iteration = 1; iteration <= MAX_ITERATIONS; iteration++) {
    // Refresh on-chain position before reading (cached data may be stale after withdraw/repay)
    // Invalidate caches and fetch fresh position data
    lendingProviderManager.invalidateAllCaches();
    await fetchPosition({ tokenService, userAddress, providers: lendingProviderManager.getBestMarkets(), signer: signingWallet });

    const latestProviderData = lendingProviderManager.readLendingPosition(collateralSlot);
    const latestPosition = latestProviderData.position;
    const currentCollateral = parseFloat(latestPosition[collateralSlot].collateral);
    const currentCollateralPriceUsd = parseFloat(latestPosition[collateralSlot].usdPrice);
    const currentSameTokenDebt = parseFloat(latestPosition[collateralSlot].debt);
    const currentOrphanDebt = parseFloat(latestPosition[orphanDebtSlot].debt);
    const currentOrphanDebtPriceUsd = parseFloat(latestPosition[orphanDebtSlot].usdPrice);

    // Exit if orphan debt is fully repaid
    if (currentOrphanDebt <= 0) {
      console.log(`[FixSingleCollateralBothDebt] TIER 3: Orphan debt fully repaid. Done.`);
      break;
    }

    console.log(`[FixSingleCollateralBothDebt] TIER 3 Iteration ${iteration}: orphanDebt=${currentOrphanDebt.toFixed(6)}, collateral=${currentCollateral.toFixed(6)}`);

    // Calculate max withdrawable (considering both debts)
    const collateralUsd = currentCollateral * currentCollateralPriceUsd;
    const totalDebtUsd = currentSameTokenDebt * currentCollateralPriceUsd + currentOrphanDebt * currentOrphanDebtPriceUsd;
    const maxBorrowableUsd = collateralUsd * collateralLtv;
    const excessUsd = (maxBorrowableUsd - totalDebtUsd) / collateralLtv;

    if (excessUsd <= 0) {
      console.log(`[FixSingleCollateralBothDebt] TIER 3: No excess collateral. Cannot withdraw. Breaking.`);
      break;
    }

    // We want to withdraw 10% more than needed to repay remaining debt
    const remainingDebtUsd = currentOrphanDebt * currentOrphanDebtPriceUsd;
    const targetWithdrawUsd = remainingDebtUsd * 1.1;
    const withdrawUsd = Math.min(targetWithdrawUsd, excessUsd);
    const withdrawAmount = withdrawUsd / currentCollateralPriceUsd;

    if (withdrawAmount <= 0) {
      console.log(`[FixSingleCollateralBothDebt] TIER 3: Cannot withdraw more. Breaking.`);
      break;
    }

    console.log(`[FixSingleCollateralBothDebt] TIER 3: Withdrawing ${withdrawAmount.toFixed(6)} ${collateralToken.symbol} (~$${withdrawUsd.toFixed(2)})...`);

    const withdrawHash = await lendingProviderManager.withdrawCollateral(
      orphanDebtSlot,
      {
        tokenContract: collateralContract,
        amount: withdrawAmount.toFixed(6),
        assetDecimals: collateralToken.decimals,
        priceUsd: currentCollateralPriceUsd,
        tokenSymbol: collateralToken.symbol,
        receiver: userAddress
      }
    );
    lastHash = withdrawHash;

    // Swap withdrawn collateral to debt token
    const withdrawnBalance = await collateralContract.balanceOf(userAddress);
    if (withdrawnBalance > 0n) {
      console.log(`[FixSingleCollateralBothDebt] TIER 3: Swapping withdrawn ${collateralToken.symbol} to ${orphanDebtToken.symbol}...`);

      await executeSwap(
        chain,
        collateralToken.address,
        orphanDebtToken.address,
        withdrawnBalance.toString(),
        signingWallet,
        aggregator,
        slippage,
        false,
        approveToken,
        {
          signalPrice,
          swapDirection,
          fromSymbol: collateralToken.symbol,
          toSymbol: orphanDebtToken.symbol,
          fromDecimals: collateralToken.decimals,
          toDecimals: orphanDebtToken.decimals,
          fromPriceUsd: currentCollateralPriceUsd,
          toPriceUsd: currentOrphanDebtPriceUsd
        }
      );
    }

    // Repay with whatever we have
    const debtWalletBalance = await orphanDebtContract.balanceOf(userAddress);
    if (debtWalletBalance > 0n) {
      const debtWalletHuman = ethers.formatUnits(debtWalletBalance, orphanDebtToken.decimals);

      console.log(`[FixSingleCollateralBothDebt] TIER 3: Repaying ${debtWalletHuman} ${orphanDebtToken.symbol}...`);

      const repayHash = await lendingProviderManager.repay(
        orphanDebtSlot,
        {
          tokenContract: orphanDebtContract,
          amount: parseFloat(debtWalletHuman) >= currentOrphanDebt ? "max" : debtWalletHuman,
          assetDecimals: orphanDebtToken.decimals,
          priceUsd: currentOrphanDebtPriceUsd,
          tokenSymbol: orphanDebtToken.symbol,
          onBehalfOf: userAddress,
          approve: approveToken
        }
      );
      lastHash = repayHash;
    } else {
      console.log(`[FixSingleCollateralBothDebt] TIER 3: No ${orphanDebtToken.symbol} in wallet. Breaking.`);
      break;
    }
  }

  return lastHash;
}

// ============================================================================
// SIGNAL-INDEPENDENT WRAPPER FUNCTIONS
// These wrapper functions encode the direction in their name, making executeAction
// decoupled from signal. The existing helper functions above are called internally.
// ============================================================================

/**
 * Fix BOTH_COLLATERAL_NO_DEBT → TOKEN0_SUPPLY
 * Withdraw token1 collateral, keep token0 collateral
 */
export async function fixBothCollateralNoDebtToToken0Supply(params) {
  return fixBothCollateralNoDebt({ ...params, signal: 'TOKEN0_BUY' });
}

/**
 * Fix BOTH_COLLATERAL_NO_DEBT → TOKEN1_SUPPLY
 * Withdraw token0 collateral, keep token1 collateral
 */
export async function fixBothCollateralNoDebtToToken1Supply(params) {
  return fixBothCollateralNoDebt({ ...params, signal: 'TOKEN1_BUY' });
}

/**
 * Fix BOTH_COLLATERAL_TOKEN0_DEBT → TOKEN1
 * Signal aligns with debt (TOKEN1_BUY): withdraw token0 collateral, keep token1 + token0 debt
 */
export async function fixBothCollateralToken0DebtToToken1(params) {
  return fixBothCollateralSingleDebt({ ...params, debtSlot: 'token0', signal: 'TOKEN1_BUY' });
}

/**
 * Fix BOTH_COLLATERAL_TOKEN0_DEBT → TOKEN0_SUPPLY
 * Signal opposes debt (TOKEN0_BUY): withdraw collateral, swap, repay debt until debt=0
 */
export async function fixBothCollateralToken0DebtToToken0Supply(params) {
  return fixBothCollateralSingleDebt({ ...params, debtSlot: 'token0', signal: 'TOKEN0_BUY' });
}

/**
 * Fix BOTH_COLLATERAL_TOKEN1_DEBT → TOKEN0
 * Signal aligns with debt (TOKEN0_BUY): withdraw token1 collateral, keep token0 + token1 debt
 */
export async function fixBothCollateralToken1DebtToToken0(params) {
  return fixBothCollateralSingleDebt({ ...params, debtSlot: 'token1', signal: 'TOKEN0_BUY' });
}

/**
 * Fix BOTH_COLLATERAL_TOKEN1_DEBT → TOKEN1_SUPPLY
 * Signal opposes debt (TOKEN1_BUY): withdraw collateral, swap, repay debt until debt=0
 */
export async function fixBothCollateralToken1DebtToToken1Supply(params) {
  return fixBothCollateralSingleDebt({ ...params, debtSlot: 'token1', signal: 'TOKEN1_BUY' });
}

/**
 * Fix BOTH_DEBT_BOTH_COLLATERAL → BOTH_COLLATERAL_TOKEN0_DEBT
 * Keep token0 debt (TOKEN1_BUY signal): repay token1 debt
 */
export async function fixBothDebtBothCollateralToToken0Debt(params) {
  return fixBothDebtBothCollateral({ ...params, signal: 'TOKEN1_BUY' });
}

/**
 * Fix BOTH_DEBT_BOTH_COLLATERAL → BOTH_COLLATERAL_TOKEN1_DEBT
 * Keep token1 debt (TOKEN0_BUY signal): repay token0 debt
 */
export async function fixBothDebtBothCollateralToToken1Debt(params) {
  return fixBothDebtBothCollateral({ ...params, signal: 'TOKEN0_BUY' });
}
