import { ethers } from "ethers";
import { executeSwap, TradeDirection } from "../aggregator/swapUtils.js";

export const Market = {
  TOKEN0: "token0",
  TOKEN1: "token1",
};

/**
 * Leverage a position by borrowing against collateral and swapping back into the target asset.
 * @param {Object} params
 * @param {'token0'|'token1'} params.targetToken - Which side to grow.
 * @param {Object} params.positionData - Result from `checkPosition`.
 * @param {string} params.userAddress - Wallet executing the flow.
 * @param {Object} params.signingTokenContracts - Token contracts bound to the signer.
 * @param {import('./providers.js').LendingProviderManager} params.lendingProviderManager - Active lending provider.
 * @param {import('ethers').Wallet} params.signingWallet - Wallet used for swaps.
 * @param {number} params.tradingLtv - Target trading LTV (0-1).
 * @param {string} params.chain - Chain identifier passed to the aggregator.
 * @param {string} [params.aggregator='kyberswap'] - Aggregator name.
 * @param {string} [params.slippage='0.5'] - Slippage percentage string.
 * @param {boolean} [params.approveToken=false] - Whether swaps should auto-approve.
 * @param {number|null} [params.signalPrice=null] - Latest signal price for logging.
 * @returns {Promise<string>} Final transaction hash from the last step.
 */
export async function leverage({
  targetToken, // 'token0' or 'token1'
  positionData,
  userAddress,
  signingTokenContracts,
  lendingProviderManager,
  signingWallet,
  tradingLtv,
  chain,
  aggregator = 'kyberswap',
  slippage = '0.5',
  approveToken = false,
  signalPrice = null
}) {
  // Determine which token is target and which is borrow
  const isToken0Target = targetToken === 'token0';
  const targetTokenAddress = isToken0Target ? positionData.token0.address : positionData.token1.address;
  const borrowTokenAddress = isToken0Target ? positionData.token1.address : positionData.token0.address;

  const targetTokenContract = isToken0Target ? signingTokenContracts.token0 : signingTokenContracts.token1;
  const borrowTokenContract = isToken0Target ? signingTokenContracts.token1 : signingTokenContracts.token0;

  const targetSymbol = isToken0Target ? positionData.token0.symbol : positionData.token1.symbol;
  const borrowSymbol = isToken0Target ? positionData.token1.symbol : positionData.token0.symbol;
  const targetDecimals = isToken0Target ? positionData.token0.decimals : positionData.token1.decimals;
  const borrowDecimals = isToken0Target ? positionData.token1.decimals : positionData.token0.decimals;

  const swapDirection = isToken0Target ? TradeDirection.TOKEN1_TO_TOKEN0 : TradeDirection.TOKEN0_TO_TOKEN1;

  // Get provider-specific position data instead of using aggregated totals
  // When leveraging token0, we borrow token1, so we need the lending market for token1
  // When leveraging token1, we borrow token0, so we need the lending market for token0
  const borrowToken = isToken0Target ? 'token1' : 'token0';
  const providerData = lendingProviderManager.getLendingProviderPositionData(borrowToken);
  const providerPosition = providerData.position;
  const providerTradingLtv = providerData.tradingLtv;

  console.log(`[Leverage] Starting leverage operation for ${targetSymbol} against ${borrowSymbol}`);
  console.log(`[Leverage] Using provider: ${providerData.providerId}`);
  console.log(`[Leverage] Provider trading LTV: ${(providerTradingLtv * 100).toFixed(1)}%`);

  let lastHash = '';

  try {
    // Use provider-specific position data for collateral and debt
    const currentCollateral = isToken0Target ? providerPosition.token0.collateral : providerPosition.token1.collateral;
    const currentDebt = isToken0Target ? providerPosition.token1.debt : providerPosition.token0.debt;
    const targetPriceUsd = isToken0Target ? providerPosition.token0.usdPrice : providerPosition.token1.usdPrice;
    const borrowPriceUsd = isToken0Target ? providerPosition.token1.usdPrice : providerPosition.token0.usdPrice;

    console.log(`[Leverage] Current ${targetSymbol} collateral: ${currentCollateral} (~$${(parseFloat(currentCollateral) * parseFloat(targetPriceUsd)).toFixed(2)})`);
    console.log(`[Leverage] Current ${borrowSymbol} debt: ${currentDebt} (~$${(parseFloat(currentDebt) * parseFloat(borrowPriceUsd)).toFixed(2)})`);

    // Calculate how much more we can borrow using provider's trading LTV
    const collateralValueUsd = parseFloat(currentCollateral) * parseFloat(targetPriceUsd);
    const currentDebtValueUsd = parseFloat(currentDebt) * parseFloat(borrowPriceUsd);
    const maxBorrowValueUsd = collateralValueUsd * providerTradingLtv;
    const additionalBorrowValueUsd = maxBorrowValueUsd - currentDebtValueUsd;
    
    if (additionalBorrowValueUsd <= 0.01) {
      console.log(`[Leverage] Already at or above trading LTV (${((currentDebtValueUsd / collateralValueUsd) * 100).toFixed(1)}%). No additional borrowing needed.`);

      // Swap any borrow tokens in wallet to target (collateral) token
      const borrowWalletBalanceHuman = isToken0Target ? positionData.token1.wallet : positionData.token0.wallet; // already human-readable
      const borrowWalletBalanceWei = ethers.parseUnits(String(borrowWalletBalanceHuman), borrowDecimals);
      if (borrowWalletBalanceWei > 0n) {
        console.log(`[Leverage] Found ${borrowWalletBalanceHuman} ${borrowSymbol} in wallet. Swapping to ${targetSymbol}...`);
        await executeSwap(
          chain,
          borrowTokenAddress,
          targetTokenAddress,
          borrowWalletBalanceWei.toString(),
          signingWallet,
          aggregator,
          slippage,
          false,
          approveToken,
          {
            signalPrice,
            swapDirection,
            fromSymbol: borrowSymbol,
            toSymbol: targetSymbol,
            fromDecimals: borrowDecimals,
            toDecimals: targetDecimals,
            fromPriceUsd: Number(borrowPriceUsd),
            toPriceUsd: Number(targetPriceUsd)
          }
        );
      }
      
      // Still check if there are tokens in wallet to supply as collateral
      const walletBalance = await targetTokenContract.balanceOf(userAddress);
      
      if (walletBalance > 0n) {
        const walletBalanceHuman = ethers.formatUnits(walletBalance, targetDecimals);
        console.log(`[Leverage] Found ${walletBalanceHuman} ${targetSymbol} in wallet. Supplying as additional collateral...`);
        
        const supplyHash = await lendingProviderManager.supplyCollateral(
          borrowToken,
          {
            signingSupplyTokenContract: targetTokenContract,
            amount: walletBalanceHuman,
            assetDecimals: targetDecimals,
            priceUsd: Number(targetPriceUsd),
            tokenSymbol: targetSymbol,
            approve: approveToken,
          }
        );
        lastHash = supplyHash;
        console.log(`[Leverage] Successfully supplied additional ${walletBalanceHuman} ${targetSymbol} as collateral`);
      }
      
      return lastHash;
    }

    const additionalBorrowAmount = additionalBorrowValueUsd / parseFloat(borrowPriceUsd);
    console.log("borrow amount: ", additionalBorrowAmount);
    console.log(`[Leverage] Can borrow additional ${additionalBorrowAmount.toFixed(6)} ${borrowSymbol} (~$${additionalBorrowValueUsd.toFixed(2)})`);

    // Step 1: Borrow additional tokens
    console.log(`[Leverage] Borrowing ${additionalBorrowAmount.toFixed(6)} ${borrowSymbol}...`);
    const borrowHash = await lendingProviderManager.borrow(
      borrowToken,
      {
        borrowTokenContract: borrowTokenContract,
        amount: additionalBorrowAmount.toFixed(6),
        assetDecimals: borrowDecimals,
        priceUsd: Number(borrowPriceUsd),
        tokenSymbol: borrowSymbol,
        onBehalfOf: userAddress
      }
    );
    lastHash = borrowHash;

    // Step 2: Swap all borrow tokens in wallet for target token
    const borrowWalletBalance = await borrowTokenContract.balanceOf(userAddress);
    
    if (borrowWalletBalance > 0n) {
      const borrowWalletBalanceHuman = ethers.formatUnits(borrowWalletBalance, borrowDecimals);
      console.log(`[Leverage] Swapping entire wallet balance: ${borrowWalletBalanceHuman} ${borrowSymbol} for ${targetSymbol}...`);
      
      await executeSwap(
        chain,
        borrowTokenAddress,
        targetTokenAddress,
        borrowWalletBalance.toString(),
        signingWallet,
        aggregator,
        slippage,
        false,
        approveToken,
        {
          signalPrice,
          swapDirection,
          fromSymbol: borrowSymbol,
          toSymbol: targetSymbol,
          fromDecimals: borrowDecimals,
          toDecimals: targetDecimals,
          fromPriceUsd: Number(borrowPriceUsd),
          toPriceUsd: Number(targetPriceUsd)
        }
      );
    } else {
      console.log(`[Leverage] No ${borrowSymbol} in wallet to swap`);
    }

    // Step 3: Supply all target tokens in wallet to Aave
    const walletBalance = await targetTokenContract.balanceOf(userAddress);
    
    if (walletBalance > 0n) {
      const walletBalanceHuman = ethers.formatUnits(walletBalance, targetDecimals);
      console.log(`[Leverage] Supplying ${walletBalanceHuman} ${targetSymbol} to Aave as collateral...`);

      const supplyHash = await lendingProviderManager.supplyCollateral(
        borrowToken,
        {
          signingSupplyTokenContract: targetTokenContract,
          amount: walletBalanceHuman,
          assetDecimals: targetDecimals,
          priceUsd: Number(targetPriceUsd),
          tokenSymbol: targetSymbol,
          approve: approveToken,
        }
      );
      lastHash = supplyHash;
      console.log(`[Leverage] Successfully supplied ${walletBalanceHuman} ${targetSymbol} as collateral`);
    } else {
      console.log(`[Leverage] No ${targetSymbol} in wallet to supply as collateral`);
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
 * @param {'token0'|'token1'} params.collateralToken - Which collateral to unwind.
 * @param {Object} params.positionData - Result from `checkPosition`.
 * @param {string} params.userAddress - Wallet executing the flow.
 * @param {Object} params.signingTokenContracts - Token contracts bound to the signer.
 * @param {import('./providers.js').LendingProviderManager} params.lendingProviderManager - Active lending provider.
 * @param {import('ethers').Wallet} params.signingWallet - Wallet used for swaps.
 * @param {number} params.tradingLtv - Target LTV for the collateral leg.
 * @param {number} params.otherTradingLtv - Target LTV for the opposite leg (used in error scenarios).
 * @param {string} params.chain - Chain identifier passed to the aggregator.
 * @param {string} [params.aggregator='kyberswap'] - Aggregator name.
 * @param {string} [params.slippage='1.0'] - Slippage percentage string.
 * @param {boolean} [params.approveToken=false] - Whether swaps should auto-approve.
 * @param {number|null} [params.signalPrice=null] - Latest signal price for logging.
 * @returns {Promise<string>} Final transaction hash from the last step.
 */
export async function deleverage({
  collateralToken, // 'token0' or 'token1'
  positionData,
  userAddress,
  signingTokenContracts,
  lendingProviderManager,
  signingWallet,
  tradingLtv,
  otherTradingLtv,
  chain,
  aggregator = 'kyberswap',
  slippage = '1.0',
  approveToken = false,
  signalPrice = null
}) {
  // Determine which token is collateral and which is debt
  const isToken0Collateral = collateralToken === 'token0';
  const collateralTokenAddress = isToken0Collateral ? positionData.token0.address : positionData.token1.address;
  const debtTokenAddress = isToken0Collateral ? positionData.token1.address : positionData.token0.address;

  const collateralTokenContract = isToken0Collateral ? signingTokenContracts.token0 : signingTokenContracts.token1;
  const debtTokenContract = isToken0Collateral ? signingTokenContracts.token1 : signingTokenContracts.token0;

  const collateralSymbol = isToken0Collateral ? positionData.token0.symbol : positionData.token1.symbol;
  const debtSymbol = isToken0Collateral ? positionData.token1.symbol : positionData.token0.symbol;
  const collateralDecimals = isToken0Collateral ? positionData.token0.decimals : positionData.token1.decimals;
  const debtDecimals = isToken0Collateral ? positionData.token1.decimals : positionData.token0.decimals;

  const swapDirection = isToken0Collateral ? TradeDirection.TOKEN0_TO_TOKEN1 : TradeDirection.TOKEN1_TO_TOKEN0;

  // Get provider-specific position data instead of using aggregated totals
  // When deleveraging token0 collateral, we have token1 debt, so we need the lending market for token1
  // When deleveraging token1 collateral, we have token0 debt, so we need the lending market for token0
  const debtToken = isToken0Collateral ? 'token1' : 'token0';
  const providerData = lendingProviderManager.getLendingProviderPositionData(debtToken);
  const providerPosition = providerData.position;
  const providerTradingLtv = providerData.tradingLtv;

  console.log(`[Deleverage] Starting deleverage operation for ${collateralSymbol} collateral`);
  console.log(`[Deleverage] Using provider: ${providerData.providerId}`);
  console.log(`[Deleverage] Provider trading LTV: ${(providerTradingLtv * 100).toFixed(1)}%`);

  let lastHash = '';

  try {
    // Use provider-specific position data for collateral and debt
    const currentCollateral = isToken0Collateral ? providerPosition.token0.collateral : providerPosition.token1.collateral;
    const currentDebt = isToken0Collateral ? providerPosition.token1.debt : providerPosition.token0.debt;
    const collateralPriceUsd = isToken0Collateral ? providerPosition.token0.usdPrice : providerPosition.token1.usdPrice;
    const debtPriceUsd = isToken0Collateral ? providerPosition.token1.usdPrice : providerPosition.token0.usdPrice;

    // ERROR SCENARIO NOTE: otherCollateral and otherDebt are only non-zero in an error scenario
    // Because we might have more than one token debt or collateral
    const otherCollateral = isToken0Collateral ? positionData.token1.collateral : positionData.token0.collateral;
    const otherDebt = isToken0Collateral ? positionData.token0.debt : positionData.token1.debt;

    console.log(`[Deleverage] Current ${collateralSymbol} collateral: ${currentCollateral} (~$${(parseFloat(currentCollateral) * parseFloat(collateralPriceUsd)).toFixed(2)})`);
    console.log(`[Deleverage] Current ${debtSymbol} debt: ${currentDebt} (~$${(parseFloat(currentDebt) * parseFloat(debtPriceUsd)).toFixed(2)})`);

    // Debt is zero: withdraw max amount and return
    // ERROR SCENARIO NOTE: in case of BOTH_COLLATERAL_NO_DEBT, this will withdraw max amount of one collateral and become a valid scenario
    if (parseFloat(currentDebt) === 0) {
      console.log(`[Deleverage] No debt found. Withdrawing all collateral...`);

      if (parseFloat(currentCollateral) > 0) {
        const withdrawHash = await lendingProviderManager.withdrawCollateral(
          debtToken,
          {
            withdrawTokenContract: collateralTokenContract,
            amount: "max", // Withdraw everything
            assetDecimals: collateralDecimals,
            priceUsd: Number(collateralPriceUsd),
            tokenSymbol: collateralSymbol,
            to: userAddress
          }
        );
        lastHash = withdrawHash;
        console.log(`[Deleverage] Withdrew all ${collateralSymbol} collateral`);
      } else {
        console.log(`[Deleverage] No collateral to withdraw`);
      }
      
      return lastHash;
    }

    // Debt is greater than zero: calculate how much collateral we can withdraw while maintaining target LTV
    const collateralValueUsd = parseFloat(currentCollateral) * parseFloat(collateralPriceUsd);
    const debtValueUsd = parseFloat(currentDebt) * parseFloat(debtPriceUsd);
    
    // ERROR SCENARIO NOTE: otherCollateral and otherDebt are only non-zero in an error scenario
    const otherCollateralValueUsd = parseFloat(otherCollateral) * parseFloat(debtPriceUsd);
    const otherDebtValueUsd = parseFloat(otherDebt) * parseFloat(collateralPriceUsd);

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
      const collateralWalletBalanceHuman = isToken0Collateral ? positionData.token0.wallet : positionData.token1.wallet; // already human-readable
      const collateralWalletBalanceWei = ethers.parseUnits(String(collateralWalletBalanceHuman), collateralDecimals);
      if (collateralWalletBalanceWei > 0n) {
        console.log(`[Deleverage] Found ${collateralWalletBalanceHuman} ${collateralSymbol} in wallet. Swapping to ${debtSymbol}...`);
        await executeSwap(
          chain,
          collateralTokenAddress,
          debtTokenAddress,
          collateralWalletBalanceWei.toString(),
          signingWallet,
          aggregator,
          slippage,
          false,
          approveToken,
          {
            signalPrice,
            swapDirection,
            fromSymbol: collateralSymbol,
            toSymbol: debtSymbol,
            fromDecimals: collateralDecimals,
            toDecimals: debtDecimals,
            fromPriceUsd: Number(collateralPriceUsd),
            toPriceUsd: Number(debtPriceUsd)
          }
        );
      }
      
      // Check if there are debt tokens in wallet to repay
      const walletBalance = await debtTokenContract.balanceOf(userAddress);
      
      if (walletBalance > 0n) {
        const walletBalanceHuman = ethers.formatUnits(walletBalance, debtDecimals);
        const currentDebtAmount = parseFloat(currentDebt);
        const walletBalanceAmount = parseFloat(walletBalanceHuman);
        
        console.log(`[Deleverage] Found ${walletBalanceHuman} ${debtSymbol} in wallet to repay debt`);
        
        // Check if wallet balance is greater than or equal to total debt
        if (walletBalanceAmount >= currentDebtAmount) {
          console.log(`[Deleverage] Wallet balance (${walletBalanceHuman}) >= debt (${currentDebt}). Repaying max debt...`);

          const repayHash = await lendingProviderManager.repay(
            debtToken,
            {
              signingRepayTokenContract: debtTokenContract,
              amount: "max", // Repay all debt
              assetDecimals: debtDecimals,
              priceUsd: Number(debtPriceUsd),
              tokenSymbol: debtSymbol,
              onBehalfOf: userAddress,
              approve: approveToken
            }
          );
          lastHash = repayHash;
          console.log(`[Deleverage] Repaid all ${debtSymbol} debt`);
        } else {
          console.log(`[Deleverage] Repaying ${walletBalanceHuman} ${debtSymbol} debt (partial repayment)...`);

          const repayHash = await lendingProviderManager.repay(
            debtToken,
            {
              signingRepayTokenContract: debtTokenContract,
              amount: walletBalanceHuman,
              assetDecimals: debtDecimals,
              priceUsd: Number(debtPriceUsd),
              tokenSymbol: debtSymbol,
              onBehalfOf: userAddress,
              approve: approveToken
            }
          );
          lastHash = repayHash;
        }
      } else {
        console.log(`[Deleverage] No ${debtSymbol} in wallet to repay debt`);
      }
      
      return lastHash;
    }

    // Step 1: Withdraw collateral from Aave
    if (excessCollateralValueUsd >= collateralValueUsd) {
      console.log(`[Deleverage] Excess collateral value (${excessCollateralValueUsd.toFixed(2)} USD) > collateral value (${collateralValueUsd.toFixed(2)} USD). Withdrawing max collateral...`);
      const withdrawHash = await lendingProviderManager.withdrawCollateral(
        debtToken,
        {
          withdrawTokenContract: collateralTokenContract,
          amount: "max", // Withdraw everything
          assetDecimals: collateralDecimals,
          priceUsd: Number(collateralPriceUsd),
          tokenSymbol: collateralSymbol,
          to: userAddress
        }
      );
      lastHash = withdrawHash;
    } else {
      // We technically don't need to do `Math.min` here if this arm has excessCollateralValueUsd < collateralValueUsd already, 
      // but still do it anyways in case of rounding errors (so that we don't withdraw too much and abort the whole `deleverage`).
      const withdrawAmount = Math.min(excessCollateralValueUsd / parseFloat(collateralPriceUsd), parseFloat(currentCollateral));
      console.log(`[Deleverage] Withdrawing ${withdrawAmount.toFixed(6)} ${collateralSymbol} (~$${(withdrawAmount * parseFloat(collateralPriceUsd)).toFixed(2)}) from Aave...`);
      const withdrawHash = await lendingProviderManager.withdrawCollateral(
        debtToken,
        {
          withdrawTokenContract: collateralTokenContract,
          amount: withdrawAmount.toFixed(6),
          assetDecimals: collateralDecimals,
          priceUsd: Number(collateralPriceUsd),
          tokenSymbol: collateralSymbol,
          to: userAddress
        }
      );
      lastHash = withdrawHash;
    }

    // Step 2: Swap all collateral tokens in wallet for debt token
    const collateralWalletBalance = await collateralTokenContract.balanceOf(userAddress);
    
    if (collateralWalletBalance > 0n) {
      const collateralWalletBalanceHuman = ethers.formatUnits(collateralWalletBalance, collateralDecimals);
      console.log(`[Deleverage] Swapping entire wallet balance: ${collateralWalletBalanceHuman} ${collateralSymbol} for ${debtSymbol}...`);
      
      await executeSwap(
        chain,
        collateralTokenAddress,
        debtTokenAddress,
        collateralWalletBalance.toString(),
        signingWallet,
        aggregator,
        slippage,
        false,
        approveToken,
        {
          signalPrice,
          swapDirection,
          fromSymbol: collateralSymbol,
          toSymbol: debtSymbol,
          fromDecimals: collateralDecimals,
          toDecimals: debtDecimals,
          fromPriceUsd: Number(collateralPriceUsd),
          toPriceUsd: Number(debtPriceUsd)
        }
      );
    } else {
      console.log(`[Deleverage] No ${collateralSymbol} in wallet to swap`);
    }

    // Step 3: Use all tokens in wallet to repay debt
    const walletBalance = await debtTokenContract.balanceOf(userAddress);
    
    if (walletBalance > 0n) {
      const walletBalanceHuman = ethers.formatUnits(walletBalance, debtDecimals);
      const currentDebtAmount = parseFloat(currentDebt);
      const walletBalanceAmount = parseFloat(walletBalanceHuman);
      
      // Check if wallet balance is greater than or equal to total debt
      if (walletBalanceAmount >= currentDebtAmount) {
        console.log(`[Deleverage] Wallet balance (${walletBalanceHuman}) >= debt (${currentDebt}). Repaying max debt...`);

        const repayHash = await lendingProviderManager.repay(
          debtToken,
          {
            signingRepayTokenContract: debtTokenContract,
            amount: "max", // Repay all debt
            assetDecimals: debtDecimals,
            priceUsd: Number(debtPriceUsd),
            tokenSymbol: debtSymbol,
            onBehalfOf: userAddress,
            approve: approveToken
          }
        );
        lastHash = repayHash;
        console.log(`[Deleverage] Repaid all ${debtSymbol} debt`);
      } else {
        console.log(`[Deleverage] Repaying ${walletBalanceHuman} ${debtSymbol} debt (partial repayment)...`);

        const repayHash = await lendingProviderManager.repay(
          debtToken,
          {
            signingRepayTokenContract: debtTokenContract,
            amount: walletBalanceHuman,
            assetDecimals: debtDecimals,
            priceUsd: Number(debtPriceUsd),
            tokenSymbol: debtSymbol,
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
