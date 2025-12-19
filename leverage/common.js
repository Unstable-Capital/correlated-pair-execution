import { ethers } from "ethers";
import { executeSwap, TradeDirection } from "../aggregator/swapUtils.js";

export const Market = {
  TOKEN0: "token0",
  TOKEN1: "token1",
};

/**
 * Leverage a position by borrowing against collateral and swapping back into the target asset.
 * @param {Object} params
 * @param {'token0'|'token1'} params.targetSlot - Which side to grow.
 * @param {import('../config/tokenPair.js').TokenPair} params.tokenPair - Static token metadata.
 * @param {string} params.userAddress - Wallet executing the flow.
 * @param {Object} params.tokenContracts - Token contracts bound to the signer.
 * @param {import('./providers.js').LendingProviderManager} params.lendingProviderManager - Active lending provider.
 * @param {import('ethers').Wallet} params.signingWallet - Wallet used for swaps.
 * @param {string} params.chain - Chain identifier passed to the aggregator.
 * @param {string} [params.aggregator='kyberswap'] - Aggregator name.
 * @param {string} [params.slippage='0.5'] - Slippage percentage string.
 * @param {boolean} [params.approveToken=false] - Whether swaps should auto-approve.
 * @param {number|null} [params.signalPrice=null] - Latest signal price for logging.
 * @returns {Promise<string>} Final transaction hash from the last step.
 */
export async function leverage({
  targetSlot, // 'token0' or 'token1'
  tokenPair,
  userAddress,
  tokenContracts,
  lendingProviderManager,
  signingWallet,
  chain,
  aggregator = 'kyberswap',
  slippage = '0.5',
  approveToken = false,
  signalPrice = null
}) {
  // Get token metadata from TokenPair (static)
  const targetToken = tokenPair.get(targetSlot);
  const borrowSlot = tokenPair.getOppositeSlot(targetSlot);
  const borrowToken = tokenPair.get(borrowSlot);

  const targetTokenContract = targetSlot === 'token0' ? tokenContracts.token0 : tokenContracts.token1;
  const borrowTokenContract = targetSlot === 'token0' ? tokenContracts.token1 : tokenContracts.token0;

  const swapDirection = targetSlot === 'token0' ? TradeDirection.TOKEN1_TO_TOKEN0 : TradeDirection.TOKEN0_TO_TOKEN1;

  // Get provider-specific position data (single source of truth for lending positions)
  // When leveraging token0, we borrow token1, so we need the lending market for token1
  // When leveraging token1, we borrow token0, so we need the lending market for token0
  const providerData = lendingProviderManager.getLendingProviderPositionData(borrowSlot);
  const providerPosition = providerData.position;
  const providerTradingLtv = providerData.tradingLtv;

  console.log(`[Leverage] Starting leverage operation for ${targetToken.symbol} against ${borrowToken.symbol}`);
  console.log(`[Leverage] Using provider: ${providerData.providerId}`);
  console.log(`[Leverage] Provider trading LTV: ${(providerTradingLtv * 100).toFixed(1)}%`);

  let lastHash = '';

  try {
    // Use provider-specific position data for collateral, debt, and prices
    const currentCollateral = providerPosition[targetSlot].collateral;
    const currentDebt = providerPosition[borrowSlot].debt;
    const targetPriceUsd = providerPosition[targetSlot].usdPrice;
    const borrowPriceUsd = providerPosition[borrowSlot].usdPrice;

    console.log(`[Leverage] Current ${targetToken.symbol} collateral: ${currentCollateral} (~$${(parseFloat(currentCollateral) * parseFloat(targetPriceUsd)).toFixed(2)})`);
    console.log(`[Leverage] Current ${borrowToken.symbol} debt: ${currentDebt} (~$${(parseFloat(currentDebt) * parseFloat(borrowPriceUsd)).toFixed(2)})`);

    // Calculate how much more we can borrow using provider's trading LTV
    const collateralValueUsd = parseFloat(currentCollateral) * parseFloat(targetPriceUsd);
    const currentDebtValueUsd = parseFloat(currentDebt) * parseFloat(borrowPriceUsd);
    const maxBorrowValueUsd = collateralValueUsd * providerTradingLtv;
    const additionalBorrowValueUsd = maxBorrowValueUsd - currentDebtValueUsd;
    
    if (additionalBorrowValueUsd <= 0.01) {
      console.log(`[Leverage] Already at or above trading LTV (${((currentDebtValueUsd / collateralValueUsd) * 100).toFixed(1)}%). No additional borrowing needed.`);

      // Swap any borrow tokens in wallet to target (collateral) token
      const borrowWalletBalance = await borrowTokenContract.balanceOf(userAddress);
      if (borrowWalletBalance > 0n) {
        const borrowWalletBalanceHuman = ethers.formatUnits(borrowWalletBalance, borrowToken.decimals);
        console.log(`[Leverage] Found ${borrowWalletBalanceHuman} ${borrowToken.symbol} in wallet. Swapping to ${targetToken.symbol}...`);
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
            swapDirection,
            fromSymbol: borrowToken.symbol,
            toSymbol: targetToken.symbol,
            fromDecimals: borrowToken.decimals,
            toDecimals: targetToken.decimals,
            fromPriceUsd: Number(borrowPriceUsd),
            toPriceUsd: Number(targetPriceUsd)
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
            signingSupplyTokenContract: targetTokenContract,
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

    const additionalBorrowAmount = additionalBorrowValueUsd / parseFloat(borrowPriceUsd);
    console.log("borrow amount: ", additionalBorrowAmount);
    console.log(`[Leverage] Can borrow additional ${additionalBorrowAmount.toFixed(6)} ${borrowToken.symbol} (~$${additionalBorrowValueUsd.toFixed(2)})`);

    // Step 1: Borrow additional tokens
    console.log(`[Leverage] Borrowing ${additionalBorrowAmount.toFixed(6)} ${borrowToken.symbol}...`);
    const borrowHash = await lendingProviderManager.borrow(
      borrowSlot,
      {
        borrowTokenContract: borrowTokenContract,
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
          swapDirection,
          fromSymbol: borrowToken.symbol,
          toSymbol: targetToken.symbol,
          fromDecimals: borrowToken.decimals,
          toDecimals: targetToken.decimals,
          fromPriceUsd: Number(borrowPriceUsd),
          toPriceUsd: Number(targetPriceUsd)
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
          signingSupplyTokenContract: targetTokenContract,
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
 * @param {Object} params
 * @param {'token0'|'token1'} params.collateralSlot - Which collateral to unwind.
 * @param {import('../config/tokenPair.js').TokenPair} params.tokenPair - Static token metadata.
 * @param {string} params.userAddress - Wallet executing the flow.
 * @param {Object} params.tokenContracts - Token contracts bound to the signer.
 * @param {import('./providers.js').LendingProviderManager} params.lendingProviderManager - Active lending provider.
 * @param {import('ethers').Wallet} params.signingWallet - Wallet used for swaps.
 * @param {string} params.chain - Chain identifier passed to the aggregator.
 * @param {string} [params.aggregator='kyberswap'] - Aggregator name.
 * @param {string} [params.slippage='1.0'] - Slippage percentage string.
 * @param {boolean} [params.approveToken=false] - Whether swaps should auto-approve.
 * @param {number|null} [params.signalPrice=null] - Latest signal price for logging.
 * @returns {Promise<string>} Final transaction hash from the last step.
 */
export async function deleverage({
  collateralSlot, // 'token0' or 'token1'
  tokenPair,
  userAddress,
  tokenContracts,
  lendingProviderManager,
  signingWallet,
  chain,
  aggregator = 'kyberswap',
  slippage = '1.0',
  approveToken = false,
  signalPrice = null
}) {
  // Get token metadata from TokenPair (static)
  const collateralToken = tokenPair.get(collateralSlot);
  const debtSlot = tokenPair.getOppositeSlot(collateralSlot);
  const debtToken = tokenPair.get(debtSlot);

  const collateralTokenContract = collateralSlot === 'token0' ? tokenContracts.token0 : tokenContracts.token1;
  const debtTokenContract = collateralSlot === 'token0' ? tokenContracts.token1 : tokenContracts.token0;

  const swapDirection = collateralSlot === 'token0' ? TradeDirection.TOKEN0_TO_TOKEN1 : TradeDirection.TOKEN1_TO_TOKEN0;

  // Get provider-specific position data (single source of truth for lending positions)
  // When deleveraging token0 collateral, we have token1 debt, so we need the lending market for token1
  // When deleveraging token1 collateral, we have token0 debt, so we need the lending market for token0
  const providerData = lendingProviderManager.getLendingProviderPositionData(debtSlot);
  const providerPosition = providerData.position;
  const providerTradingLtv = providerData.tradingLtv;

  // Get aggregated position for error scenarios (uses totalPosition which is consistent)
  const totalPosition = lendingProviderManager.totalPosition;

  console.log(`[Deleverage] Starting deleverage operation for ${collateralToken.symbol} collateral`);
  console.log(`[Deleverage] Using provider: ${providerData.providerId}`);
  console.log(`[Deleverage] Provider trading LTV: ${(providerTradingLtv * 100).toFixed(1)}%`);

  let lastHash = '';

  try {
    // Use provider-specific position data for collateral, debt, and prices
    const currentCollateral = providerPosition[collateralSlot].collateral;
    const currentDebt = providerPosition[debtSlot].debt;
    const collateralPriceUsd = providerPosition[collateralSlot].usdPrice;
    const debtPriceUsd = providerPosition[debtSlot].usdPrice;

    // ERROR SCENARIO: Get aggregated totals for "other" positions (when in error state)
    // FIXED: Now using consistent source (totalPosition) instead of mixing positionData and providerPosition
    const otherCollateral = Number(totalPosition[debtSlot]?.collateral || 0);
    const otherDebt = Number(totalPosition[collateralSlot]?.debt || 0);

    console.log(`[Deleverage] Current ${collateralToken.symbol} collateral: ${currentCollateral} (~$${(parseFloat(currentCollateral) * parseFloat(collateralPriceUsd)).toFixed(2)})`);
    console.log(`[Deleverage] Current ${debtToken.symbol} debt: ${currentDebt} (~$${(parseFloat(currentDebt) * parseFloat(debtPriceUsd)).toFixed(2)})`);

    // Debt is zero: withdraw max amount and return
    // ERROR SCENARIO NOTE: in case of BOTH_COLLATERAL_NO_DEBT, this will withdraw max amount of one collateral and become a valid scenario
    if (parseFloat(currentDebt) === 0) {
      console.log(`[Deleverage] No debt found. Withdrawing all collateral...`);

      if (parseFloat(currentCollateral) > 0) {
        const withdrawHash = await lendingProviderManager.withdrawCollateral(
          debtSlot,
          {
            withdrawTokenContract: collateralTokenContract,
            amount: "max", // Withdraw everything
            assetDecimals: collateralToken.decimals,
            priceUsd: Number(collateralPriceUsd),
            tokenSymbol: collateralToken.symbol,
            to: userAddress
          }
        );
        lastHash = withdrawHash;
        console.log(`[Deleverage] Withdrew all ${collateralToken.symbol} collateral`);
      } else {
        console.log(`[Deleverage] No collateral to withdraw`);
      }

      return lastHash;
    }

    // Debt is greater than zero: calculate how much collateral we can withdraw while maintaining target LTV
    const collateralValueUsd = parseFloat(currentCollateral) * parseFloat(collateralPriceUsd);
    const debtValueUsd = parseFloat(currentDebt) * parseFloat(debtPriceUsd);
    
    // ERROR SCENARIO NOTE: otherCollateral and otherDebt are only non-zero in an error scenario
    // FIXED: Now using prices from provider position consistently
    const otherCollateralValueUsd = otherCollateral * parseFloat(debtPriceUsd);
    const otherDebtValueUsd = otherDebt * parseFloat(collateralPriceUsd);

    // Get otherTradingLtv from the other market (for error scenario calculations)
    let otherTradingLtv = providerTradingLtv; // Default to same LTV
    try {
      const otherProviderData = lendingProviderManager.getLendingProviderPositionData(collateralSlot);
      otherTradingLtv = otherProviderData.tradingLtv;
    } catch {
      // If no other provider, use the same LTV
    }

    // After withdrawing collateral amount `w`, the following equation must hold:
    // (collateralValueUsd - w) * providerTradingLtv + otherCollateralValueUsd * otherTradingLtv >= debtValueUsd + otherDebtValueUsd
    // Solve for `w`: w <= (collateralValueUsd * providerTradingLtv + otherCollateralValueUsd * otherTradingLtv - debtValueUsd - otherDebtValueUsd) / providerTradingLtv
    const numerator = collateralValueUsd * providerTradingLtv + otherCollateralValueUsd * otherTradingLtv - debtValueUsd - otherDebtValueUsd;
    // This value can be negative (when we are above providerTradingLtv, potentially due to price fluctuations)
    // OR greater than collateralValueUsd (when we can withdraw all collateral)
    // These conditions are checked below
    const excessCollateralValueUsd = numerator / providerTradingLtv;

    if (excessCollateralValueUsd <= 0.01) {
      console.log(`[Deleverage] Already at or below trading LTV. No collateral can be withdrawn.`);
      console.log(`[Deleverage] Checking wallet for debt tokens to repay...`);

      // Swap any collateral tokens in wallet to debt token
      const collateralWalletBalance = await collateralTokenContract.balanceOf(userAddress);
      if (collateralWalletBalance > 0n) {
        const collateralWalletBalanceHuman = ethers.formatUnits(collateralWalletBalance, collateralToken.decimals);
        console.log(`[Deleverage] Found ${collateralWalletBalanceHuman} ${collateralToken.symbol} in wallet. Swapping to ${debtToken.symbol}...`);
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
            swapDirection,
            fromSymbol: collateralToken.symbol,
            toSymbol: debtToken.symbol,
            fromDecimals: collateralToken.decimals,
            toDecimals: debtToken.decimals,
            fromPriceUsd: Number(collateralPriceUsd),
            toPriceUsd: Number(debtPriceUsd)
          }
        );
      }

      // Check if there are debt tokens in wallet to repay
      const walletBalance = await debtTokenContract.balanceOf(userAddress);

      if (walletBalance > 0n) {
        const walletBalanceHuman = ethers.formatUnits(walletBalance, debtToken.decimals);
        const currentDebtAmount = parseFloat(currentDebt);
        const walletBalanceAmount = parseFloat(walletBalanceHuman);

        console.log(`[Deleverage] Found ${walletBalanceHuman} ${debtToken.symbol} in wallet to repay debt`);

        // Check if wallet balance is greater than or equal to total debt
        if (walletBalanceAmount >= currentDebtAmount) {
          console.log(`[Deleverage] Wallet balance (${walletBalanceHuman}) >= debt (${currentDebt}). Repaying max debt...`);

          const repayHash = await lendingProviderManager.repay(
            debtSlot,
            {
              signingRepayTokenContract: debtTokenContract,
              amount: "max", // Repay all debt
              assetDecimals: debtToken.decimals,
              priceUsd: Number(debtPriceUsd),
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
              signingRepayTokenContract: debtTokenContract,
              amount: walletBalanceHuman,
              assetDecimals: debtToken.decimals,
              priceUsd: Number(debtPriceUsd),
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
      console.log(`[Deleverage] Excess collateral value (${excessCollateralValueUsd.toFixed(2)} USD) > collateral value (${collateralValueUsd.toFixed(2)} USD). Withdrawing max collateral...`);
      const withdrawHash = await lendingProviderManager.withdrawCollateral(
        debtSlot,
        {
          withdrawTokenContract: collateralTokenContract,
          amount: "max", // Withdraw everything
          assetDecimals: collateralToken.decimals,
          priceUsd: Number(collateralPriceUsd),
          tokenSymbol: collateralToken.symbol,
          to: userAddress
        }
      );
      lastHash = withdrawHash;
    } else {
      // We technically don't need to do `Math.min` here if this arm has excessCollateralValueUsd < collateralValueUsd already,
      // but still do it anyways in case of rounding errors (so that we don't withdraw too much and abort the whole `deleverage`).
      const withdrawAmount = Math.min(excessCollateralValueUsd / parseFloat(collateralPriceUsd), parseFloat(currentCollateral));
      console.log(`[Deleverage] Withdrawing ${withdrawAmount.toFixed(6)} ${collateralToken.symbol} (~$${(withdrawAmount * parseFloat(collateralPriceUsd)).toFixed(2)})...`);
      const withdrawHash = await lendingProviderManager.withdrawCollateral(
        debtSlot,
        {
          withdrawTokenContract: collateralTokenContract,
          amount: withdrawAmount.toFixed(6),
          assetDecimals: collateralToken.decimals,
          priceUsd: Number(collateralPriceUsd),
          tokenSymbol: collateralToken.symbol,
          to: userAddress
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
          swapDirection,
          fromSymbol: collateralToken.symbol,
          toSymbol: debtToken.symbol,
          fromDecimals: collateralToken.decimals,
          toDecimals: debtToken.decimals,
          fromPriceUsd: Number(collateralPriceUsd),
          toPriceUsd: Number(debtPriceUsd)
        }
      );
    } else {
      console.log(`[Deleverage] No ${collateralToken.symbol} in wallet to swap`);
    }

    // Step 3: Use all tokens in wallet to repay debt
    const walletBalance = await debtTokenContract.balanceOf(userAddress);

    if (walletBalance > 0n) {
      const walletBalanceHuman = ethers.formatUnits(walletBalance, debtToken.decimals);
      const currentDebtAmount = parseFloat(currentDebt);
      const walletBalanceAmount = parseFloat(walletBalanceHuman);

      // Check if wallet balance is greater than or equal to total debt
      if (walletBalanceAmount >= currentDebtAmount) {
        console.log(`[Deleverage] Wallet balance (${walletBalanceHuman}) >= debt (${currentDebt}). Repaying max debt...`);

        const repayHash = await lendingProviderManager.repay(
          debtSlot,
          {
            signingRepayTokenContract: debtTokenContract,
            amount: "max", // Repay all debt
            assetDecimals: debtToken.decimals,
            priceUsd: Number(debtPriceUsd),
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
            signingRepayTokenContract: debtTokenContract,
            amount: walletBalanceHuman,
            assetDecimals: debtToken.decimals,
            priceUsd: Number(debtPriceUsd),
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
