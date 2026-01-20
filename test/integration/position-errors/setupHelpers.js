import { ethers } from "ethers";
import { fetchPosition } from "../../../services/utils.js";
import { executeSwap } from "../../../aggregator/swapUtils.js";
import { TradeDirection } from "../../../services/swap/swapConstants.js";

/**
 * Custom error class for cleanup failures (distinct from test failures)
 */
export class CleanupError extends Error {
  constructor(message, cause = null) {
    super(message);
    this.name = "CleanupError";
    this.cause = cause;
  }
}


/**
 * Clean up all positions to a clean slate (WETH-only in wallet).
 * Loops over each provider individually, bypassing bestMarkets routing
 * to correctly handle positions across multiple markets.
 *
 * Steps:
 * 1. Loop through each provider and clean up directly
 *    - Withdraw from earning vaults
 *    - Deleverage lending positions (withdraw → swap → repay loop)
 * 2. Swap all token1 to token0
 * 3. Verify clean state
 *
 * @param {Object} params
 * @param {import('../../../services/TokenService.js').TokenService} params.tokenService - Token service
 * @param {string} params.userAddress - User address
 * @param {Object} params.lendingProviderManager - Lending provider manager
 * @param {Object} params.signer - Ethers signer
 * @param {string} params.chain - Chain name
 * @returns {Promise<Object>} Final clean position
 */
export async function cleanupAllPositions({
  tokenService,
  userAddress,
  lendingProviderManager,
  signer,
  chain,
}) {
  console.log("\n[Cleanup] Cleaning up all positions to WETH-only state...");

  // Step 1: Check current aggregated position
  const initialPosition = await fetchPosition({
    tokenService,
    userAddress,
    lendingProviderManager,
  });

  console.log("[Cleanup] Current aggregated position:");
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
    console.log("[Cleanup] ✓ Already in clean state (WETH-only in wallet)");
    return initialPosition;
  }

  console.log("[Cleanup] Processing each provider...");

  // Step 2: Loop through each provider and clean up directly
  for (const [providerId, provider] of Object.entries(lendingProviderManager.providerMap)) {
    // Refresh this provider's position via multicall
    await fetchPosition({ tokenService, userAddress, providers: [provider], signer });
    const pos = provider.readPosition();

    if (!pos || !pos.token0 || !pos.token1) {
      console.log(`[Cleanup] Provider ${providerId}: No position data, skipping`);
      continue;
    }

    // Check if this provider has any position
    const token0Collateral = parseFloat(pos.token0.collateral ?? 0);
    const token0Debt = parseFloat(pos.token0.debt ?? 0);
    const token0Asset = parseFloat(pos.token0.asset ?? 0);
    const token1Collateral = parseFloat(pos.token1.collateral ?? 0);
    const token1Debt = parseFloat(pos.token1.debt ?? 0);
    const token1Asset = parseFloat(pos.token1.asset ?? 0);

    const hasPosition = token0Collateral > 0 || token0Debt > 0 || token0Asset > 0 ||
                        token1Collateral > 0 || token1Debt > 0 || token1Asset > 0;

    if (!hasPosition) {
      console.log(`[Cleanup] Provider ${providerId}: No positions, skipping`);
      continue;
    }

    console.log(`\n[Cleanup] === Cleaning provider: ${providerId} ===`);
    console.log(`  Token0: collateral=${token0Collateral}, debt=${token0Debt}, asset=${token0Asset}`);
    console.log(`  Token1: collateral=${token1Collateral}, debt=${token1Debt}, asset=${token1Asset}`);

    // Determine provider type based on available methods
    const isEarningProvider = typeof provider.withdraw === 'function' && token0Asset > 0;
    const isLendingProvider = typeof provider.repay === 'function';

    try {
      // Step 2a: Withdraw from earning vaults first
      if (isEarningProvider && token0Asset > 0) {
        if (pos.token0.usdPrice == null) {
          throw new CleanupError(`[Cleanup] Provider ${providerId}: Missing token0 price data for withdrawal`);
        }
        console.log(`[Cleanup] Withdrawing ${token0Asset} token0 from earning vault...`);
        await provider.withdraw({
          receiver: userAddress,
          owner: userAddress,
          sharesAmount: "max",
          assetDecimals: tokenService.getDecimals('token0'),
          tokenSymbol: tokenService.getSymbol('token0'),
          priceUsd: Number(pos.token0.usdPrice),
        });
        console.log(`[Cleanup] ✓ Withdrew token0 from earning vault`);
      }

      if (isEarningProvider && token1Asset > 0) {
        if (pos.token1.usdPrice == null) {
          throw new CleanupError(`[Cleanup] Provider ${providerId}: Missing token1 price data for withdrawal`);
        }
        console.log(`[Cleanup] Withdrawing ${token1Asset} token1 from earning vault...`);
        await provider.withdraw({
          receiver: userAddress,
          owner: userAddress,
          sharesAmount: "max",
          assetDecimals: tokenService.getDecimals('token1'),
          tokenSymbol: tokenService.getSymbol('token1'),
          priceUsd: Number(pos.token1.usdPrice),
        });
        console.log(`[Cleanup] ✓ Withdrew token1 from earning vault`);
      }

      // Step 2b: Clear lending positions (deleverage loop per provider)
      if (isLendingProvider && (token0Collateral > 0 || token0Debt > 0 || token1Collateral > 0 || token1Debt > 0)) {
        await cleanupProviderLendingPosition({
          provider,
          providerId,
          tokenService,
          userAddress,
          signer,
          chain,
        });
      }
    } catch (error) {
      throw new CleanupError(`Failed to clean up provider ${providerId}: ${error.message}`, error);
    }
  }

  // Step 3: Get updated position and swap remaining token1 to token0
  let currentPosition = await fetchPosition({
    tokenService,
    userAddress,
    lendingProviderManager,
  });

  console.log("\n[Cleanup] Position after provider cleanup:");
  console.log(`  Token0: collateral=${currentPosition.token0.collateral}, debt=${currentPosition.token0.debt}, wallet=${currentPosition.token0.wallet}`);
  console.log(`  Token1: collateral=${currentPosition.token1.collateral}, debt=${currentPosition.token1.debt}, wallet=${currentPosition.token1.wallet}`);

  // Step 4: Swap all token1 back to token0
  console.log("\n[Cleanup] Swapping all token1 to token0...");

  const token1WalletBalance = parseFloat(currentPosition.token1.wallet);
  if (token1WalletBalance > 0.00001) {
    console.log(`[Cleanup] Swapping ${token1WalletBalance} token1 to token0...`);
    const token1WalletWei = ethers.parseUnits(
      token1WalletBalance.toString(),
      currentPosition.token1.decimals
    );

    try {
      await executeSwap(
        chain,
        tokenService.getAddress('token1'),
        tokenService.getAddress('token0'),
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
      console.log("[Cleanup] ✓ Swapped token1 to token0");
    } catch (error) {
      throw new CleanupError(`Failed to swap token1 to token0: ${error.message}`, error);
    }
  }

  // Step 5: Final verification
  const finalPosition = await fetchPosition({
    tokenService,
    userAddress,
    lendingProviderManager,
  });

  console.log("\n[Cleanup] Final position:");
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
    throw new CleanupError(
      `Failed to achieve clean state - positions remain after cleanup. ` +
      `Token0: collateral=${finalPosition.token0.collateral}, debt=${finalPosition.token0.debt}, asset=${finalPosition.token0.asset}. ` +
      `Token1: collateral=${finalPosition.token1.collateral}, debt=${finalPosition.token1.debt}, asset=${finalPosition.token1.asset}, wallet=${finalPosition.token1.wallet}`
    );
  }

  console.log("[Cleanup] ✓ Successfully cleaned up to WETH-only state");
  return finalPosition;
}

/**
 * Helper function to clean up a single provider's lending position.
 * Uses a withdraw → swap → repay loop until the provider has no positions.
 */
async function cleanupProviderLendingPosition({
  provider,
  providerId,
  tokenService,
  userAddress,
  signer,
  chain,
}) {
  const MAX_ITERATIONS = 20;

  for (let iteration = 1; iteration <= MAX_ITERATIONS; iteration++) {
    // Refresh position via multicall
    await fetchPosition({ tokenService, userAddress, providers: [provider], signer });
    const pos = provider.readPosition();

    if (!pos || !pos.token0 || !pos.token1) {
      throw new Error(`[Cleanup] Provider ${providerId}: Invalid position structure after fetch`);
    }

    const token0Collateral = parseFloat(pos.token0.collateral ?? 0);
    const token0Debt = parseFloat(pos.token0.debt ?? 0);
    const token1Collateral = parseFloat(pos.token1.collateral ?? 0);
    const token1Debt = parseFloat(pos.token1.debt ?? 0);

    // Price data is required for cleanup operations
    if (pos.token0.usdPrice == null || pos.token1.usdPrice == null) {
      throw new Error(`[Cleanup] Provider ${providerId}: Missing price data for cleanup`);
    }
    const token0Price = parseFloat(pos.token0.usdPrice);
    const token1Price = parseFloat(pos.token1.usdPrice);

    // Check if clean
    if (token0Collateral === 0 && token0Debt === 0 && token1Collateral === 0 && token1Debt === 0) {
      console.log(`[Cleanup] Provider ${providerId} cleaned after ${iteration - 1} iterations`);
      break;
    }

    console.log(`[Cleanup] ${providerId} iteration ${iteration}:`);
    console.log(`  token0: collateral=${token0Collateral.toFixed(6)}, debt=${token0Debt.toFixed(6)}`);
    console.log(`  token1: collateral=${token1Collateral.toFixed(6)}, debt=${token1Debt.toFixed(6)}`);

    // Step 1: Repay any debts using wallet balance first
    if (token0Debt > 0) {
      const walletBalance = await tokenService.getContract('token0').balanceOf(userAddress);
      const walletHuman = parseFloat(ethers.formatUnits(walletBalance, tokenService.getDecimals('token0')));

      if (walletHuman > 0) {
        const repayAmount = Math.min(walletHuman, token0Debt);
        console.log(`[Cleanup] Repaying ${repayAmount.toFixed(6)} token0 debt...`);

        await provider.repay({
          signingRepayTokenContract: tokenService.getContract('token0'),
          amount: walletHuman >= token0Debt ? "max" : repayAmount.toFixed(18),
          assetDecimals: tokenService.getDecimals('token0'),
          priceUsd: token0Price,
          tokenSymbol: tokenService.getSymbol('token0'),
          onBehalfOf: userAddress,
          approve: true,
        });
        console.log(`[Cleanup] ✓ Repaid token0 debt`);
        continue; // Re-check position
      }
    }

    if (token1Debt > 0) {
      const walletBalance = await tokenService.getContract('token1').balanceOf(userAddress);
      const walletHuman = parseFloat(ethers.formatUnits(walletBalance, tokenService.getDecimals('token1')));

      if (walletHuman > 0) {
        const repayAmount = Math.min(walletHuman, token1Debt);
        console.log(`[Cleanup] Repaying ${repayAmount.toFixed(6)} token1 debt...`);

        await provider.repay({
          signingRepayTokenContract: tokenService.getContract('token1'),
          amount: walletHuman >= token1Debt ? "max" : repayAmount.toFixed(18),
          assetDecimals: tokenService.getDecimals('token1'),
          priceUsd: token1Price,
          tokenSymbol: tokenService.getSymbol('token1'),
          onBehalfOf: userAddress,
          approve: true,
        });
        console.log(`[Cleanup] ✓ Repaid token1 debt`);
        continue; // Re-check position
      }
    }

    // Step 2: If we have collateral but no wallet balance for debt, withdraw some collateral
    // Then swap to debt token and repay
    const totalDebtUsd = token0Debt * token0Price + token1Debt * token1Price;
    const totalCollateralUsd = token0Collateral * token0Price + token1Collateral * token1Price;

    if (totalDebtUsd > 0 && totalCollateralUsd > 0) {
      // Calculate how much we can withdraw based on LTV
      const maxLtv = provider.getTradingLtv ? provider.getTradingLtv() : 0.75;

      // Calculate excess collateral that can be withdrawn
      const requiredCollateralUsd = totalDebtUsd / maxLtv;
      const excessCollateralUsd = Math.max(0, totalCollateralUsd - requiredCollateralUsd);

      if (excessCollateralUsd > 0) {
        // Withdraw from whichever collateral slot has value
        if (token0Collateral > 0) {
          const withdrawUsd = Math.min(excessCollateralUsd, token0Collateral * token0Price * 0.9);
          const withdrawAmount = withdrawUsd / token0Price;

          if (withdrawAmount > 0.000001) {
            console.log(`[Cleanup] Withdrawing ${withdrawAmount.toFixed(6)} token0 collateral...`);

            await provider.withdrawCollateral({
              withdrawTokenContract: tokenService.getContract('token0'),
              amount: withdrawAmount.toFixed(18),
              assetDecimals: tokenService.getDecimals('token0'),
              priceUsd: token0Price,
              tokenSymbol: tokenService.getSymbol('token0'),
              to: userAddress,
            });
            console.log(`[Cleanup] ✓ Withdrew token0 collateral`);

            // Swap to debt token if needed
            if (token1Debt > 0) {
              const withdrawnBalance = await tokenService.getContract('token0').balanceOf(userAddress);
              if (withdrawnBalance > 0n) {
                console.log(`[Cleanup] Swapping withdrawn token0 to token1...`);
                await executeSwap(
                  chain,
                  tokenService.getAddress('token0'),
                  tokenService.getAddress('token1'),
                  withdrawnBalance.toString(),
                  signer,
                  "kyberswap",
                  "1.0",
                  false,
                  true,
                  {
                    swapDirection: TradeDirection.TOKEN0_TO_TOKEN1,
                    fromSymbol: tokenService.getSymbol('token0'),
                    toSymbol: tokenService.getSymbol('token1'),
                    fromDecimals: tokenService.getDecimals('token0'),
                    toDecimals: tokenService.getDecimals('token1'),
                    fromPriceUsd: token0Price,
                    toPriceUsd: token1Price,
                  }
                );
              }
            }
            continue;
          }
        }

        if (token1Collateral > 0) {
          const withdrawUsd = Math.min(excessCollateralUsd, token1Collateral * token1Price * 0.9);
          const withdrawAmount = withdrawUsd / token1Price;

          if (withdrawAmount > 0.000001) {
            console.log(`[Cleanup] Withdrawing ${withdrawAmount.toFixed(6)} token1 collateral...`);

            await provider.withdrawCollateral({
              withdrawTokenContract: tokenService.getContract('token1'),
              amount: withdrawAmount.toFixed(18),
              assetDecimals: tokenService.getDecimals('token1'),
              priceUsd: token1Price,
              tokenSymbol: tokenService.getSymbol('token1'),
              to: userAddress,
            });
            console.log(`[Cleanup] ✓ Withdrew token1 collateral`);

            // Swap to debt token if needed
            if (token0Debt > 0) {
              const withdrawnBalance = await tokenService.getContract('token1').balanceOf(userAddress);
              if (withdrawnBalance > 0n) {
                console.log(`[Cleanup] Swapping withdrawn token1 to token0...`);
                await executeSwap(
                  chain,
                  tokenService.getAddress('token1'),
                  tokenService.getAddress('token0'),
                  withdrawnBalance.toString(),
                  signer,
                  "kyberswap",
                  "1.0",
                  false,
                  true,
                  {
                    swapDirection: TradeDirection.TOKEN1_TO_TOKEN0,
                    fromSymbol: tokenService.getSymbol('token1'),
                    toSymbol: tokenService.getSymbol('token0'),
                    fromDecimals: tokenService.getDecimals('token1'),
                    toDecimals: tokenService.getDecimals('token0'),
                    fromPriceUsd: token1Price,
                    toPriceUsd: token0Price,
                  }
                );
              }
            }
            continue;
          }
        }
      }

      // If we can't withdraw (at max LTV), we need wallet funds
      // Try swapping any available wallet balance
      const token0Wallet = await tokenService.getContract('token0').balanceOf(userAddress);
      const token1Wallet = await tokenService.getContract('token1').balanceOf(userAddress);

      if (token0Debt > 0 && token1Wallet > 0n) {
        console.log(`[Cleanup] Swapping wallet token1 to token0 for debt repayment...`);
        await executeSwap(
          chain,
          tokenService.getAddress('token1'),
          tokenService.getAddress('token0'),
          token1Wallet.toString(),
          signer,
          "kyberswap",
          "1.0",
          false,
          true,
          {
            swapDirection: TradeDirection.TOKEN1_TO_TOKEN0,
            fromSymbol: tokenService.getSymbol('token1'),
            toSymbol: tokenService.getSymbol('token0'),
            fromDecimals: tokenService.getDecimals('token1'),
            toDecimals: tokenService.getDecimals('token0'),
            fromPriceUsd: token1Price,
            toPriceUsd: token0Price,
          }
        );
        continue;
      }

      if (token1Debt > 0 && token0Wallet > 0n) {
        console.log(`[Cleanup] Swapping wallet token0 to token1 for debt repayment...`);
        await executeSwap(
          chain,
          tokenService.getAddress('token0'),
          tokenService.getAddress('token1'),
          token0Wallet.toString(),
          signer,
          "kyberswap",
          "1.0",
          false,
          true,
          {
            swapDirection: TradeDirection.TOKEN0_TO_TOKEN1,
            fromSymbol: tokenService.getSymbol('token0'),
            toSymbol: tokenService.getSymbol('token1'),
            fromDecimals: tokenService.getDecimals('token0'),
            toDecimals: tokenService.getDecimals('token1'),
            fromPriceUsd: token0Price,
            toPriceUsd: token1Price,
          }
        );
        continue;
      }

      // Can't make progress - throw error
      throw new CleanupError(
        `Cannot make progress on provider ${providerId}: ` +
        `debt requires collateral withdrawal but at max LTV and no wallet funds available`
      );
    }

    // Step 3: No debt remaining, just withdraw collateral
    if (token0Collateral > 0 && token0Debt === 0 && token1Debt === 0) {
      console.log(`[Cleanup] Withdrawing all token0 collateral (no debt)...`);
      await provider.withdrawCollateral({
        withdrawTokenContract: tokenService.getContract('token0'),
        amount: "max",
        assetDecimals: tokenService.getDecimals('token0'),
        priceUsd: token0Price,
        tokenSymbol: tokenService.getSymbol('token0'),
        to: userAddress,
      });
      console.log(`[Cleanup] ✓ Withdrew all token0 collateral`);
      continue;
    }

    if (token1Collateral > 0 && token0Debt === 0 && token1Debt === 0) {
      console.log(`[Cleanup] Withdrawing all token1 collateral (no debt)...`);
      await provider.withdrawCollateral({
        withdrawTokenContract: tokenService.getContract('token1'),
        amount: "max",
        assetDecimals: tokenService.getDecimals('token1'),
        priceUsd: token1Price,
        tokenSymbol: tokenService.getSymbol('token1'),
        to: userAddress,
      });
      console.log(`[Cleanup] ✓ Withdrew all token1 collateral`);
      continue;
    }
  }
}

