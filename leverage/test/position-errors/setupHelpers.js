import { ethers } from "ethers";
import { checkPosition } from "../../../services/utils.js";
import { executeSwap, TradeDirection } from "../../../aggregator/swapUtils.js";
import { deleverage, Market } from "../../common.js";

/**
 * Initialize test position to clean slate (WETH-only in wallet)
 * Steps:
 * 1. Withdraw all from earning markets
 * 2. Deleverage all lending positions (auto swap + repay)
 * 3. Swap all token1 to token0
 * 4. Verify clean state
 *
 * @param {Object} params
 * @param {Object} params.tokenContracts - Token contracts
 * @param {string} params.userAddress - User address
 * @param {Object} params.lendingProviderManager - Lending provider manager
 * @param {Object} params.signer - Ethers signer
 * @param {string} params.chain - Chain name
 * @param {number} params.token0TradingLTV - Token0 trading LTV
 * @param {number} params.token1TradingLTV - Token1 trading LTV
 * @returns {Promise<Object>} Final clean position
 */
export async function initializeTestPosition({
  tokenContracts,
  userAddress,
  lendingProviderManager,
  signer,
  chain,
  token0TradingLTV,
  token1TradingLTV,
}) {
  console.log("\n[Setup] Initializing test position to clean slate...");

  // Step 1: Check current position
  const initialPosition = await checkPosition({
    tokenContracts,
    userAddress,
    lendingProviderManager,
  });

  console.log("[Setup] Current position:");
  console.log(`  Token0: collateral=${initialPosition.token0.collateral}, debt=${initialPosition.token0.debt}, asset=${initialPosition.token0.asset}, wallet=${initialPosition.token0.wallet}`);
  console.log(`  Token1: collateral=${initialPosition.token1.collateral}, debt=${initialPosition.token1.debt}, asset=${initialPosition.token1.asset}, wallet=${initialPosition.token1.wallet}`);

  // Check if already clean
  const isClean =
    parseFloat(initialPosition.token0.collateral) === 0 &&
    parseFloat(initialPosition.token0.debt) === 0 &&
    parseFloat(initialPosition.token0.asset) === 0 &&
    parseFloat(initialPosition.token1.collateral) === 0 &&
    parseFloat(initialPosition.token1.debt) === 0 &&
    parseFloat(initialPosition.token1.asset) === 0 &&
    parseFloat(initialPosition.token1.wallet) === 0;

  if (isClean) {
    console.log("[Setup] ✓ Already in clean state (WETH-only in wallet)");
    return initialPosition;
  }

  console.log("[Setup] Cleaning up positions...");

  // Step 2: Withdraw from earning markets
  console.log("\n[Setup] Step 1: Withdrawing from earning markets...");

  if (parseFloat(initialPosition.token0.asset) > 0) {
    console.log(`[Setup] Withdrawing ${initialPosition.token0.asset} token0 from earning market...`);
    try {
      await lendingProviderManager.withdraw(Market.TOKEN0, {
        receiver: userAddress,
        owner: userAddress,
        sharesAmount: "max",
        assetDecimals: initialPosition.token0.decimals,
        tokenSymbol: initialPosition.token0.symbol,
        priceUsd: Number(initialPosition.token0.usdPrice),
      });
      console.log("[Setup] ✓ Withdrew token0 from earning market");
    } catch (error) {
      console.error("[Setup] Error withdrawing token0 from earning market:", error.message);
    }
  }

  if (parseFloat(initialPosition.token1.asset) > 0) {
    console.log(`[Setup] Withdrawing ${initialPosition.token1.asset} token1 from earning market...`);
    try {
      await lendingProviderManager.withdraw(Market.TOKEN1, {
        receiver: userAddress,
        owner: userAddress,
        sharesAmount: "max",
        assetDecimals: initialPosition.token1.decimals,
        tokenSymbol: initialPosition.token1.symbol,
        priceUsd: Number(initialPosition.token1.usdPrice),
      });
      console.log("[Setup] ✓ Withdrew token1 from earning market");
    } catch (error) {
      console.error("[Setup] Error withdrawing token1 from earning market:", error.message);
    }
  }

  // Step 3: Get updated position after earning withdrawals
  let currentPosition = await checkPosition({
    tokenContracts,
    userAddress,
    lendingProviderManager,
  });

  console.log("\n[Setup] Position after earning withdrawals:");
  console.log(`  Token0: collateral=${currentPosition.token0.collateral}, debt=${currentPosition.token0.debt}, wallet=${currentPosition.token0.wallet}`);
  console.log(`  Token1: collateral=${currentPosition.token1.collateral}, debt=${currentPosition.token1.debt}, wallet=${currentPosition.token1.wallet}`);

  // Step 4: Deleverage lending positions in a loop until no debt/collateral remains
  console.log("\n[Setup] Step 2: Deleveraging lending positions...");

  const MAX_DELEVERAGE_ITERATIONS = 10;
  let deleverageIteration = 0;

  while (deleverageIteration < MAX_DELEVERAGE_ITERATIONS) {
    deleverageIteration++;

    // Check if any lending position remains
    const hasToken0LendingPosition =
      parseFloat(currentPosition.token0.collateral) > 0 ||
      parseFloat(currentPosition.token1.debt) > 0;
    const hasToken1LendingPosition =
      parseFloat(currentPosition.token1.collateral) > 0 ||
      parseFloat(currentPosition.token0.debt) > 0;

    if (!hasToken0LendingPosition && !hasToken1LendingPosition) {
      console.log(`[Setup] All lending positions cleared after ${deleverageIteration - 1} iterations`);
      break;
    }

    console.log(`\n[Setup] Deleverage iteration ${deleverageIteration}...`);
    console.log(`  token0 position: collateral=${currentPosition.token0.collateral}, debt=${currentPosition.token0.debt}`);
    console.log(`  token1 position: collateral=${currentPosition.token1.collateral}, debt=${currentPosition.token1.debt}`);

    // Deleverage token0 position (if has token0 collateral or token1 debt)
    if (hasToken0LendingPosition) {
      console.log("[Setup] Deleveraging token0 position...");
      try {
        await deleverage({
          collateralToken: "token0",
          positionData: currentPosition,
          userAddress,
          signingTokenContracts: tokenContracts,
          lendingProviderManager,
          signingWallet: signer,
          tradingLtv: token0TradingLTV,
          otherTradingLtv: token1TradingLTV,
          chain,
          aggregator: "kyberswap",
          slippage: "1.0",
          approveToken: true,
          signalPrice: null,
        });
        console.log("[Setup] ✓ Deleveraged token0 position");

        // Update position
        currentPosition = await checkPosition({
          tokenContracts,
          userAddress,
          lendingProviderManager,
        });
      } catch (error) {
        console.error("[Setup] Error deleveraging token0:", error.message);
      }
    }

    // Deleverage token1 position (if has token1 collateral or token0 debt)
    if (hasToken1LendingPosition) {
      console.log("[Setup] Deleveraging token1 position...");
      try {
        await deleverage({
          collateralToken: "token1",
          positionData: currentPosition,
          userAddress,
          signingTokenContracts: tokenContracts,
          lendingProviderManager,
          signingWallet: signer,
          tradingLtv: token1TradingLTV,
          otherTradingLtv: token0TradingLTV,
          chain,
          aggregator: "kyberswap",
          slippage: "1.0",
          approveToken: true,
          signalPrice: null,
        });
        console.log("[Setup] ✓ Deleveraged token1 position");

        // Update position
        currentPosition = await checkPosition({
          tokenContracts,
          userAddress,
          lendingProviderManager,
        });
      } catch (error) {
        console.error("[Setup] Error deleveraging token1:", error.message);
      }
    }
  }

  if (deleverageIteration >= MAX_DELEVERAGE_ITERATIONS) {
    // Re-check if positions still remain after hitting max iterations
    const hasRemainingToken0Position =
      parseFloat(currentPosition.token0.collateral) > 0 ||
      parseFloat(currentPosition.token1.debt) > 0;
    const hasRemainingToken1Position =
      parseFloat(currentPosition.token1.collateral) > 0 ||
      parseFloat(currentPosition.token0.debt) > 0;

    if (hasRemainingToken0Position || hasRemainingToken1Position) {
      throw new Error(
        `[Setup] Failed to fully deleverage after ${MAX_DELEVERAGE_ITERATIONS} iterations. ` +
        `Remaining: token0 collateral=${currentPosition.token0.collateral}, debt=${currentPosition.token0.debt}, ` +
        `token1 collateral=${currentPosition.token1.collateral}, debt=${currentPosition.token1.debt}`
      );
    }
  }

  console.log("\n[Setup] Position after deleveraging:");
  console.log(`  Token0: collateral=${currentPosition.token0.collateral}, debt=${currentPosition.token0.debt}, wallet=${currentPosition.token0.wallet}`);
  console.log(`  Token1: collateral=${currentPosition.token1.collateral}, debt=${currentPosition.token1.debt}, wallet=${currentPosition.token1.wallet}`);

  // Step 4b: Manual cleanup of any remaining dust positions after deleverage
  // Repay any remaining token0 debt with wallet balance in ALL providers
  if (parseFloat(currentPosition.token0.debt) > 0 && parseFloat(currentPosition.token0.wallet) > 0) {
    console.log("\n[Setup] Step 2b: Repaying remaining token0 debt...");
    // Find ALL providers with token0 debt
    const providersWithDebt = Object.values(lendingProviderManager.providerMap).filter(
      p => p.position && parseFloat(p.position.token0?.debt || 0) > 0
    );
    for (const providerWithDebt of providersWithDebt) {
      try {
        const debtAmount = providerWithDebt.position.token0?.debt || "0";
        console.log(`[Setup] Repaying ${debtAmount} token0 debt from ${providerWithDebt.id}...`);
        await providerWithDebt.repay({
          signingRepayTokenContract: tokenContracts.token0,
          amount: "max",
          assetDecimals: currentPosition.token0.decimals,
          tokenSymbol: currentPosition.token0.symbol,
          priceUsd: Number(currentPosition.token0.usdPrice),
          approve: true,
        });
        console.log(`[Setup] ✓ Repaid token0 debt from ${providerWithDebt.id}`);
      } catch (error) {
        console.error(`[Setup] Error repaying token0 debt from ${providerWithDebt.id}:`, error.message);
      }
    }
    currentPosition = await checkPosition({
      tokenContracts,
      userAddress,
      lendingProviderManager,
    });
  }

  // Withdraw any remaining token1 collateral from ALL providers (only after debt is repaid)
  if (parseFloat(currentPosition.token1.collateral) > 0 && parseFloat(currentPosition.token0.debt) === 0) {
    console.log("\n[Setup] Step 2c: Withdrawing remaining token1 collateral...");
    // Find ALL providers with token1 collateral
    const providersWithCollateral = Object.values(lendingProviderManager.providerMap).filter(
      p => p.position && parseFloat(p.position.token1?.collateral || 0) > 0
    );
    for (const providerWithCollateral of providersWithCollateral) {
      try {
        const collateralAmount = providerWithCollateral.position.token1?.collateral || "0";
        console.log(`[Setup] Withdrawing ${collateralAmount} token1 collateral from ${providerWithCollateral.id}...`);
        await providerWithCollateral.withdrawCollateral({
          withdrawTokenContract: tokenContracts.token1,
          amount: "max",
          assetDecimals: currentPosition.token1.decimals,
          tokenSymbol: currentPosition.token1.symbol,
          priceUsd: Number(currentPosition.token1.usdPrice),
        });
        console.log(`[Setup] ✓ Withdrew token1 collateral from ${providerWithCollateral.id}`);
      } catch (error) {
        console.error(`[Setup] Error withdrawing token1 collateral from ${providerWithCollateral.id}:`, error.message);
      }
    }
    currentPosition = await checkPosition({
      tokenContracts,
      userAddress,
      lendingProviderManager,
    });
  }

  console.log("\n[Setup] Position after manual cleanup:");
  console.log(`  Token0: collateral=${currentPosition.token0.collateral}, debt=${currentPosition.token0.debt}, wallet=${currentPosition.token0.wallet}`);
  console.log(`  Token1: collateral=${currentPosition.token1.collateral}, debt=${currentPosition.token1.debt}, wallet=${currentPosition.token1.wallet}`);

  // Step 5: Swap all token1 back to token0
  console.log("\n[Setup] Step 3: Swapping all token1 to token0...");

  const token1WalletBalance = parseFloat(currentPosition.token1.wallet);
  if (token1WalletBalance > 0.00001) {
    console.log(`[Setup] Swapping ${token1WalletBalance} token1 to token0...`);
    const token1WalletWei = ethers.parseUnits(
      token1WalletBalance.toString(),
      currentPosition.token1.decimals
    );

    try {
      await executeSwap(
        chain,
        tokenContracts.addresses.token1,
        tokenContracts.addresses.token0,
        token1WalletWei.toString(),
        signer,
        "kyberswap",
        "0.5",
        false,
        true,
        {
          swapDirection: TradeDirection.TOKEN1_TO_TOKEN0,
          fromSymbol: currentPosition.token1.symbol,
          toSymbol: currentPosition.token0.symbol,
          fromDecimals: currentPosition.token1.decimals,
          toDecimals: currentPosition.token0.decimals,
          fromPriceUsd: Number(currentPosition.token1.usdPrice),
          toPriceUsd: Number(currentPosition.token0.usdPrice),
        }
      );
      console.log("[Setup] ✓ Swapped token1 to token0");
    } catch (error) {
      console.error("[Setup] Error swapping token1 to token0:", error.message);
    }
  }

  // Step 6: Final verification
  const finalPosition = await checkPosition({
    tokenContracts,
    userAddress,
    lendingProviderManager,
  });

  console.log("\n[Setup] Final position:");
  console.log(`  Token0: collateral=${finalPosition.token0.collateral}, debt=${finalPosition.token0.debt}, asset=${finalPosition.token0.asset}, wallet=${finalPosition.token0.wallet}`);
  console.log(`  Token1: collateral=${finalPosition.token1.collateral}, debt=${finalPosition.token1.debt}, asset=${finalPosition.token1.asset}, wallet=${finalPosition.token1.wallet}`);

  const isFinalClean =
    parseFloat(finalPosition.token0.collateral) === 0 &&
    parseFloat(finalPosition.token0.debt) === 0 &&
    parseFloat(finalPosition.token0.asset) === 0 &&
    parseFloat(finalPosition.token1.collateral) === 0 &&
    parseFloat(finalPosition.token1.debt) === 0 &&
    parseFloat(finalPosition.token1.asset) === 0 &&
    parseFloat(finalPosition.token1.wallet) === 0;

  if (isFinalClean) {
    console.log("[Setup] ✓ Successfully cleaned up to WETH-only state");
  } else {
    console.log("[Setup] ⚠️  Warning: Some positions remain (not fully clean)");
  }

  return finalPosition;
}
