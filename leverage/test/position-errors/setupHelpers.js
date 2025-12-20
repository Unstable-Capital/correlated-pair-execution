import { ethers } from "ethers";
import { checkPosition } from "../../../services/utils.js";
import { executeSwap, TradeDirection } from "../../../aggregator/swapUtils.js";
import { deleverage, Market } from "../../common.js";
import { determinePosition, determineAction, Signal, Position } from "../../../services/meanRevertSignal.js";
import { executeAction } from "../../../services/actionExecutor.js";

/**
 * Custom error class for setup failures (distinct from test failures)
 */
export class SetupError extends Error {
  constructor(message, cause = null) {
    super(message);
    this.name = "SetupError";
    this.cause = cause;
  }
}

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
 * @param {import('../../../config/tokenPair.js').TokenPair} params.tokenPair - Static token metadata
 * @param {string} params.userAddress - User address
 * @param {Object} params.lendingProviderManager - Lending provider manager
 * @param {Object} params.signer - Ethers signer
 * @param {string} params.chain - Chain name
 * @param {number} params.token0TargetLtv - Target LTV for token0 position
 * @param {number} params.token1TargetLtv - Target LTV for token1 position
 * @returns {Promise<Object>} Final clean position
 */
export async function initializeTestPosition({
  tokenContracts,
  tokenPair,
  userAddress,
  lendingProviderManager,
  signer,
  chain,
  token0TargetLtv = 0.75,
  token1TargetLtv = 0.75,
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
      throw new SetupError(`Failed to withdraw token0 from earning market: ${error.message}`, error);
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
      throw new SetupError(`Failed to withdraw token1 from earning market: ${error.message}`, error);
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

  // Step 4: Clear lending positions in a loop until no debt/collateral remains
  // Uses position detection to handle single market error positions correctly
  console.log("\n[Setup] Step 2: Clearing lending positions...");

  // Single market error positions that need special handling via determineAction/executeAction
  // Note: BOTH_DEBT_NO_COLLATERAL is excluded - it's impossible in practice
  // (can't have debt without collateral, would be liquidated first)
  const SINGLE_MARKET_ERROR_POSITIONS = new Set([
    Position.BOTH_DEBT_BOTH_COLLATERAL,
    Position.BOTH_DEBT_TOKEN0_COLLATERAL,
    Position.BOTH_DEBT_TOKEN1_COLLATERAL,
    Position.BOTH_COLLATERAL_TOKEN0_DEBT,
    Position.BOTH_COLLATERAL_TOKEN1_DEBT,
    Position.BOTH_COLLATERAL_NO_DEBT,
    Position.TOKEN0_COLLATERAL_AND_DEBT,
    Position.TOKEN1_COLLATERAL_AND_DEBT,
  ]);

  // Regular leveraged positions that need deleverage
  const LEVERAGED_POSITIONS = new Set([
    Position.TOKEN0,
    Position.TOKEN0_FULLY_LEVERAGED,
    Position.TOKEN1,
    Position.TOKEN1_FULLY_LEVERAGED,
  ]);

  // Supply positions (collateral only, no debt) - need to withdraw collateral
  const SUPPLY_POSITIONS = new Set([
    Position.TOKEN0_SUPPLY,
    Position.TOKEN1_SUPPLY,
  ]);

  // Use a consistent signal for error position handling
  const CLEANUP_SIGNAL = Signal.TOKEN1_BUY;

  const MAX_ITERATIONS = 15;
  let iteration = 0;

  // Update lendingProviderManager.totalPosition for determinePosition
  lendingProviderManager.totalPosition = currentPosition;

  while (iteration < MAX_ITERATIONS) {
    iteration++;

    // Check if any lending position remains (collateral OR debt)
    const hasCollateral =
      parseFloat(currentPosition.token0.collateral) > 0 ||
      parseFloat(currentPosition.token1.collateral) > 0;
    const hasDebt =
      parseFloat(currentPosition.token0.debt) > 0 ||
      parseFloat(currentPosition.token1.debt) > 0;

    if (!hasCollateral && !hasDebt) {
      console.log(`[Setup] All lending positions cleared after ${iteration - 1} iterations`);
      break;
    }

    // Determine current position type
    const positionType = determinePosition(lendingProviderManager, token0TargetLtv, token1TargetLtv);

    console.log(`\n[Setup] Iteration ${iteration}, position type: ${positionType}`);
    console.log(`  token0: collateral=${currentPosition.token0.collateral}, debt=${currentPosition.token0.debt}`);
    console.log(`  token1: collateral=${currentPosition.token1.collateral}, debt=${currentPosition.token1.debt}`);

    try {
      if (SINGLE_MARKET_ERROR_POSITIONS.has(positionType)) {
        // Single market error position - use determineAction + executeAction
        console.log(`[Setup] Detected single market error position, using error correction...`);

        const action = determineAction(positionType, CLEANUP_SIGNAL, lendingProviderManager, {
          token0: { wallet: currentPosition.token0.wallet },
          token1: { wallet: currentPosition.token1.wallet },
        });

        console.log(`[Setup] Action determined: ${action}`);

        await executeAction({
          action,
          tokenPair,
          signer,
          tokenContracts,
          lendingProviderManager,
          chain,
          approveToken: true,
          signalPrice: null,
          checkPosition: async () => {
            currentPosition = await checkPosition({
              tokenContracts,
              userAddress,
              lendingProviderManager,
            });
            lendingProviderManager.totalPosition = currentPosition;
            return currentPosition;
          },
          determinePosition: () => determinePosition(lendingProviderManager, token0TargetLtv, token1TargetLtv),
          requireLido: true,
        });

        console.log(`[Setup] ✓ Error correction action completed`);
      } else if (LEVERAGED_POSITIONS.has(positionType)) {
        // Regular leveraged position - use deleverage
        const collateralSlot = positionType.includes("TOKEN0") ? "token0" : "token1";
        console.log(`[Setup] Deleveraging ${collateralSlot} position...`);

        await deleverage({
          collateralSlot,
          tokenPair,
          userAddress,
          tokenContracts,
          lendingProviderManager,
          signingWallet: signer,
          chain,
          aggregator: "kyberswap",
          slippage: "1.0",
          approveToken: true,
          signalPrice: null,
        });

        console.log(`[Setup] ✓ Deleveraged ${collateralSlot} position`);
      } else if (SUPPLY_POSITIONS.has(positionType)) {
        // Supply position (collateral only) - withdraw collateral
        const collateralSlot = positionType === Position.TOKEN0_SUPPLY ? "token0" : "token1";
        console.log(`[Setup] Withdrawing ${collateralSlot} collateral...`);

        const token = tokenPair.get(collateralSlot);
        const withdrawTokenContract = collateralSlot === "token0" ? tokenContracts.token0 : tokenContracts.token1;
        await lendingProviderManager.withdrawCollateral(
          collateralSlot === "token0" ? Market.TOKEN0 : Market.TOKEN1,
          {
            withdrawTokenContract,
            amount: "max",
            assetDecimals: token.decimals,
            tokenSymbol: token.symbol,
            priceUsd: Number(currentPosition[collateralSlot].usdPrice),
          }
        );

        console.log(`[Setup] ✓ Withdrew ${collateralSlot} collateral`);
      } else if (positionType === Position.NEUTRAL) {
        // Already clean
        console.log(`[Setup] Position is NEUTRAL, no action needed`);
        break;
      } else {
        // Unknown position type - log warning and try generic deleverage
        console.log(`[Setup] Warning: Unknown position type ${positionType}, attempting generic cleanup...`);

        // Try deleveraging whichever side has collateral
        if (parseFloat(currentPosition.token0.collateral) > 0) {
          await deleverage({
            collateralSlot: "token0",
            tokenPair,
            userAddress,
            tokenContracts,
            lendingProviderManager,
            signingWallet: signer,
            chain,
            aggregator: "kyberswap",
            slippage: "1.0",
            approveToken: true,
            signalPrice: null,
          });
        } else if (parseFloat(currentPosition.token1.collateral) > 0) {
          await deleverage({
            collateralSlot: "token1",
            tokenPair,
            userAddress,
            tokenContracts,
            lendingProviderManager,
            signingWallet: signer,
            chain,
            aggregator: "kyberswap",
            slippage: "1.0",
            approveToken: true,
            signalPrice: null,
          });
        }
      }

      // Update position after action
      currentPosition = await checkPosition({
        tokenContracts,
        userAddress,
        lendingProviderManager,
      });
      lendingProviderManager.totalPosition = currentPosition;
    } catch (error) {
      throw new SetupError(`Failed in cleanup iteration ${iteration}: ${error.message}`, error);
    }
  }

  if (iteration >= MAX_ITERATIONS) {
    // Re-check if positions still remain after hitting max iterations
    const hasRemainingCollateral =
      parseFloat(currentPosition.token0.collateral) > 0 ||
      parseFloat(currentPosition.token1.collateral) > 0;
    const hasRemainingDebt =
      parseFloat(currentPosition.token0.debt) > 0 ||
      parseFloat(currentPosition.token1.debt) > 0;

    if (hasRemainingCollateral || hasRemainingDebt) {
      throw new Error(
        `[Setup] Failed to clear lending positions after ${MAX_ITERATIONS} iterations. ` +
        `Remaining: token0 collateral=${currentPosition.token0.collateral}, debt=${currentPosition.token0.debt}, ` +
        `token1 collateral=${currentPosition.token1.collateral}, debt=${currentPosition.token1.debt}`
      );
    }
  }

  console.log("\n[Setup] Position after deleveraging:");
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
      throw new SetupError(`Failed to swap token1 to token0: ${error.message}`, error);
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

  if (!isFinalClean) {
    throw new SetupError(
      `Failed to achieve clean state - positions remain after cleanup. ` +
      `Token0: collateral=${finalPosition.token0.collateral}, debt=${finalPosition.token0.debt}, asset=${finalPosition.token0.asset}. ` +
      `Token1: collateral=${finalPosition.token1.collateral}, debt=${finalPosition.token1.debt}, asset=${finalPosition.token1.asset}, wallet=${finalPosition.token1.wallet}`
    );
  }

  console.log("[Setup] ✓ Successfully cleaned up to WETH-only state");
  return finalPosition;
}
