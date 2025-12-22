import "dotenv/config";
import { ethers } from "ethers";
import { initializeTokenContracts } from "../../../config/tokenConfig.js";
import { LendingProviderManager } from "../../providers.js";
import { address } from "../../../config/addressConfig.js";
import { checkPosition, buildSigningWallet } from "../../../services/utils.js";
import { determinePosition, determineAction, Signal } from "../../../services/meanRevertSignal.js";
import { executeAction } from "../../../services/actionExecutor.js";
import { executeSwap, TradeDirection } from "../../../aggregator/swapUtils.js";
import { cleanupAllPositions, CleanupError } from "./setupHelpers.js";
import { TokenPair } from "../../../config/tokenPair.js";

const CHAIN = "base";
const WALLET_INDEX = 1; // Default test wallet index

// Best markets from log (base WETH/wstETH 2025-12-14)
const BEST_MARKETS = {
  bestLending: {
    token0: {
      id: "morpho:base:0x6aa81f51dfc955df598e18006deae56ce907ac02b0b5358705f1a28fcea23cc0:token1->token0",
      liquidityToTargetUsage: 132460.59461316434,
      fullyLeveragedLiquidityRequired: 20195.773569975696,
      tradingLtv: 0.950525,
      targetLtv: 0.8843319487095402,
    },
    token1: {
      id: "aave:base:WETH:wstETH",
      liquidityToTargetUsage: 76045302.0723258,
      fullyLeveragedLiquidityRequired: 8949.377006168026,
      tradingLtv: 0.749,
      targetLtv: 0.7389755989123651,
    },
  },
  bestEarning: {
    token0: {
      id: "morpho:base:vault:0x5A32099837D89E3a794a44fb131CBbAD41f87a8C", // exmWETH
      tvlToken: 2381.920738820779,
      tvlUsd: 7427860.579820295,
      apy: 0.022061589165259465,
    },
    token1: {
      id: "aave:base:WETH:wstETH",
      tvlToken: 24349.9727279901,
      tvlUsd: 92769609.18003964,
      apy: 0.000037414109442098956,
    },
  },
};

/**
 * Test: Most complex multi-market error state
 * Prerequisites: Only WETH in wallet, no positions in any markets
 * Setup:
 *   1. Swap 50% WETH to wstETH
 *   2. Aave: Create BOTH_COLLATERAL_TOKEN1_DEBT (single market error within multi-market)
 *      - Supply WETH as collateral
 *      - Supply wstETH as collateral
 *      - Borrow wstETH only (Aave is bestLending.token1 = WETH collateral → wstETH debt direction)
 *   3. Morpho lending: Supply wstETH as collateral, borrow WETH
 *   4. Morpho earning: Supply WETH to vault
 * Result: Positions in 2 lending markets + 1 earning market
 *   - Aave: BOTH tokens as collateral, wstETH debt (single market error)
 *   - Morpho lending: wstETH collateral (token1), WETH debt (token0)
 *   - Morpho earning: WETH asset
 * Expected: Should unwind all positions through position detection loop
 */
async function testMultiMarketError() {
  console.log("\n=== Test: Multi-Market Error Position ===\n");

  // Step 1: Initialize
  console.log("[Test] Step 1: Initializing contracts and providers...");
  const signer = buildSigningWallet(CHAIN, WALLET_INDEX);

  console.log(`[Test] Using wallet: ${signer.address}`);

  const tokenContracts = await initializeTokenContracts(
    address[CHAIN].weth,
    address[CHAIN].wsteth,
    signer
  );

  // Create TokenPair for the refactored interface
  const tokenPair = new TokenPair(
    {
      address: tokenContracts.addresses.token0,
      symbol: tokenContracts.token0Symbol,
      decimals: tokenContracts.token0Decimals,
    },
    {
      address: tokenContracts.addresses.token1,
      symbol: tokenContracts.token1Symbol,
      decimals: tokenContracts.token1Decimals,
    }
  );

  const lendingProviderManager = await LendingProviderManager.buildTest({
    chain: CHAIN,
    tokenContracts,
    signingWallet: signer,
    safetyMarginPercent: 1.5,
    roundingMarginPercent: 0.1,
    targetNumTrades: 10,
    userAddress: signer.address,
    bestMarkets: BEST_MARKETS,
  });

  // Step 2: Initialize to clean state using multi-market cleanup
  // This loops through each provider individually, bypassing bestMarkets routing
  const initialPosition = await cleanupAllPositions({
    tokenContracts,
    tokenPair,
    userAddress: signer.address,
    lendingProviderManager,
    signer,
    chain: CHAIN,
  });

  // Verify clean state (exact zero checks)
  if (initialPosition.token0.usdPrice == null || initialPosition.token1.usdPrice == null) {
    throw new Error("[Test] Missing price data in initial position - cannot proceed with test");
  }
  const token0Price = Number(initialPosition.token0.usdPrice);
  const token1Price = Number(initialPosition.token1.usdPrice);

  const isClean =
    parseFloat(initialPosition.token0.collateral) === 0 &&
    parseFloat(initialPosition.token0.debt) === 0 &&
    parseFloat(initialPosition.token0.asset) === 0 &&
    parseFloat(initialPosition.token1.collateral) === 0 &&
    parseFloat(initialPosition.token1.debt) === 0 &&
    parseFloat(initialPosition.token1.asset) === 0 &&
    parseFloat(initialPosition.token1.wallet) === 0;

  if (!isClean) {
    throw new Error("Failed to initialize clean state - aborting test");
  }

  const initialWethBalance = parseFloat(initialPosition.token0.wallet);
  if (initialWethBalance === 0) {
    throw new Error("No WETH in wallet - need some WETH to run test");
  }

  const totalUsdBalance = initialWethBalance * token0Price;
  console.log(`\n[Test] ✓ Clean state verified - ${initialWethBalance.toFixed(6)} WETH ($${totalUsdBalance.toFixed(2)})`);

  // Step 3: Setup most complex multi-market error state
  console.log("\n[Test] Step 3: Setting up most complex multi-market error state...");
  console.log("[Test] Target: Aave BOTH_COLLATERAL_TOKEN1_DEBT + Morpho lending + Morpho earning");

  // Get Aave provider for setup
  const aaveProviderId = BEST_MARKETS.bestLending.token1.id;
  const aaveProvider = lendingProviderManager.providerMap[aaveProviderId];

  // 3a: Swap 50% WETH to wstETH
  console.log(`[Test] 3a: Swapping 50% of ${initialWethBalance} WETH to wstETH...`);
  const initialWethBalanceWei = ethers.parseUnits(initialPosition.token0.wallet.toString(), initialPosition.token0.decimals);

  const wethForSwapWei = (initialWethBalanceWei * 50n) / 100n;
  await executeSwap(
    CHAIN,
    tokenContracts.addresses.token0, // WETH
    tokenContracts.addresses.token1, // wstETH
    wethForSwapWei.toString(),
    signer,
    'kyberswap',
    '0.5',
    false,
    true, // approve
    {
      swapDirection: TradeDirection.TOKEN0_TO_TOKEN1,
      fromSymbol: initialPosition.token0.symbol,
      toSymbol: initialPosition.token1.symbol,
      fromDecimals: initialPosition.token0.decimals,
      toDecimals: initialPosition.token1.decimals,
      fromPriceUsd: Number(initialPosition.token0.usdPrice),
      toPriceUsd: Number(initialPosition.token1.usdPrice),
    }
  );

  // Check balances after swap
  let wstethBalanceWei = await tokenContracts.token1.balanceOf(signer.address);
  let wstethBalance = ethers.formatUnits(wstethBalanceWei, initialPosition.token1.decimals);
  let wethRemainingWei = await tokenContracts.token0.balanceOf(signer.address);
  let wethRemaining = ethers.formatUnits(wethRemainingWei, initialPosition.token0.decimals);
  console.log(`[Test] ✓ Swapped to ${wstethBalance} wstETH, kept ${wethRemaining} WETH`);

  // Get other providers (aaveProvider already declared above)
  const morphoLendingProviderId = BEST_MARKETS.bestLending.token0.id;
  const morphoLendingProvider = lendingProviderManager.providerMap[morphoLendingProviderId];
  const morphoEarningProviderId = BEST_MARKETS.bestEarning.token0.id;
  const morphoEarningProvider = lendingProviderManager.providerMap[morphoEarningProviderId];

  const aaveTradingLtv = BEST_MARKETS.bestLending.token1.tradingLtv;
  const morphoTradingLtv = BEST_MARKETS.bestLending.token0.tradingLtv;

  // Allocate tokens:
  // - 40% wstETH to Aave collateral, 30% to Morpho lending collateral, 30% kept for Aave collateral add
  // - 50% WETH to Aave collateral, rest for Morpho earning
  const wstethForAaveWei = (wstethBalanceWei * 40n) / 100n;
  const wstethForMorphoWei = (wstethBalanceWei * 30n) / 100n;
  const wethForAaveWei = (wethRemainingWei * 50n) / 100n;

  const wstethForAave = ethers.formatUnits(wstethForAaveWei, initialPosition.token1.decimals);
  const wstethForMorpho = ethers.formatUnits(wstethForMorphoWei, initialPosition.token1.decimals);
  const wethForAave = ethers.formatUnits(wethForAaveWei, initialPosition.token0.decimals);

  // === AAVE: Create BOTH_COLLATERAL_TOKEN1_DEBT ===
  console.log("\n[Test] === Setting up Aave BOTH_COLLATERAL_TOKEN1_DEBT ===");

  // 3b: Supply WETH to Aave as collateral
  console.log(`[Test] 3b: Supplying ${wethForAave} WETH to Aave as collateral...`);
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token0,
    amount: wethForAave,
    assetDecimals: initialPosition.token0.decimals,
    priceUsd: Number(initialPosition.token0.usdPrice),
    tokenSymbol: initialPosition.token0.symbol,
    approve: true,
  });

  // 3c: Supply wstETH to Aave as collateral (now BOTH collateral)
  console.log(`[Test] 3c: Supplying ${wstethForAave} wstETH to Aave as collateral...`);
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token1,
    amount: wstethForAave,
    assetDecimals: initialPosition.token1.decimals,
    priceUsd: Number(initialPosition.token1.usdPrice),
    tokenSymbol: initialPosition.token1.symbol,
    approve: true,
  });

  // Calculate max borrow based on total collateral
  const totalAaveCollateralUsd =
    parseFloat(wethForAave) * Number(initialPosition.token0.usdPrice) +
    parseFloat(wstethForAave) * Number(initialPosition.token1.usdPrice);
  const maxAaveBorrowUsd = totalAaveCollateralUsd * aaveTradingLtv * 0.4; // Use 40% of max

  // 3d: Borrow wstETH from Aave (only wstETH debt, matching Aave's token1 direction)
  const wstethToBorrowAave = (maxAaveBorrowUsd / Number(initialPosition.token1.usdPrice)).toFixed(18);
  console.log(`[Test] 3d: Borrowing ${Number(wstethToBorrowAave).toFixed(6)} wstETH from Aave...`);
  await aaveProvider.borrow({
    borrowTokenContract: tokenContracts.token1,
    amount: wstethToBorrowAave,
    assetDecimals: initialPosition.token1.decimals,
    tokenSymbol: initialPosition.token1.symbol,
    priceUsd: Number(initialPosition.token1.usdPrice),
  });

  console.log("[Test] ✓ Aave BOTH_COLLATERAL_TOKEN1_DEBT setup complete");

  // === MORPHO LENDING: Create lending position ===
  console.log("\n[Test] === Setting up Morpho Lending position ===");

  // 3e: Supply wstETH to Morpho lending as collateral
  console.log(`[Test] 3e: Supplying ${wstethForMorpho} wstETH to Morpho lending...`);
  await morphoLendingProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token1,
    amount: wstethForMorpho,
    assetDecimals: initialPosition.token1.decimals,
    priceUsd: Number(initialPosition.token1.usdPrice),
    tokenSymbol: initialPosition.token1.symbol,
    approve: true,
  });

  // 3f: Borrow WETH from Morpho
  const wstethValueUsdMorpho = parseFloat(wstethForMorpho) * Number(initialPosition.token1.usdPrice);
  const maxBorrowUsdMorpho = wstethValueUsdMorpho * morphoTradingLtv * 0.5;
  const wethToBorrowMorpho = (maxBorrowUsdMorpho / Number(initialPosition.token0.usdPrice)).toFixed(18);

  console.log(`[Test] 3f: Borrowing ${Number(wethToBorrowMorpho).toFixed(6)} WETH from Morpho lending...`);
  await morphoLendingProvider.borrow({
    amount: wethToBorrowMorpho,
    assetDecimals: initialPosition.token0.decimals,
    tokenSymbol: initialPosition.token0.symbol,
    priceUsd: Number(initialPosition.token0.usdPrice),
  });

  console.log("[Test] ✓ Morpho Lending position setup complete");

  // === MORPHO EARNING: Supply to vault ===
  console.log("\n[Test] === Setting up Morpho Earning position ===");

  // 3g: Get current WETH balance and supply to Morpho earning vault
  const wethWalletBalance = await tokenContracts.token0.balanceOf(signer.address);
  const wethWalletHuman = ethers.formatUnits(wethWalletBalance, initialPosition.token0.decimals);

  console.log(`[Test] 3g: Supplying ${wethWalletHuman} WETH to Morpho earning vault...`);
  await morphoEarningProvider.supply({
    amount: wethWalletHuman,
    assetDecimals: initialPosition.token0.decimals,
    tokenSymbol: initialPosition.token0.symbol,
    priceUsd: Number(initialPosition.token0.usdPrice),
    receiver: signer.address,
    approve: true,
  });

  console.log("[Test] ✓ Morpho Earning position setup complete");
  console.log("\n[Test] ✓ Most complex multi-market error state setup complete");

  // Step 4: Verify position detection and log detailed position across 3 markets
  console.log("\n[Test] Step 4: Verifying position detection across 3 markets...");

  const setupPosition = await checkPosition({
    tokenContracts,
    userAddress: signer.address,
    lendingProviderManager,
  });
  // Update totalPosition with full data including wallet for determinePosition
  lendingProviderManager.totalPosition = setupPosition;

  console.log("[Test] Aggregated position after setup:");
  console.log(`  Token0 (WETH): collateral=${setupPosition.token0.collateral}, debt=${setupPosition.token0.debt}, asset=${setupPosition.token0.asset}, wallet=${setupPosition.token0.wallet}`);
  console.log(`  Token1 (wstETH): collateral=${setupPosition.token1.collateral}, debt=${setupPosition.token1.debt}, asset=${setupPosition.token1.asset}, wallet=${setupPosition.token1.wallet}`);

  console.log("\n[Test] Position breakdown by market:");

  // Aave position
  if (aaveProvider && aaveProvider.position) {
    console.log(`  Aave:`);
    console.log(`    WETH: collateral=${aaveProvider.position.token0.collateral}, debt=${aaveProvider.position.token0.debt}`);
    console.log(`    wstETH: collateral=${aaveProvider.position.token1.collateral}, debt=${aaveProvider.position.token1.debt}`);
  }

  // Morpho lending position
  if (morphoLendingProvider && morphoLendingProvider.position) {
    console.log(`  Morpho Lending:`);
    console.log(`    WETH: collateral=${morphoLendingProvider.position.token0.collateral}, debt=${morphoLendingProvider.position.token0.debt}`);
    console.log(`    wstETH: collateral=${morphoLendingProvider.position.token1.collateral}, debt=${morphoLendingProvider.position.token1.debt}`);
  }

  // Morpho earning position
  if (morphoEarningProvider && morphoEarningProvider.position) {
    console.log(`  Morpho Earning:`);
    console.log(`    WETH: asset=${morphoEarningProvider.position.token0.asset}`);
  }

  const detectedPosition = determinePosition(
    lendingProviderManager,
    BEST_MARKETS.bestLending.token0.targetLtv,
    BEST_MARKETS.bestLending.token1.targetLtv
  );

  console.log(`\n[Test] Detected position enum: ${detectedPosition}`);

  // Should detect multi-market error
  const isMultiMarketError = detectedPosition.includes("MULTI_MARKET");

  if (!isMultiMarketError) {
    console.log("[Test] ⚠️  Warning: Expected multi-market error state");
    console.log(`[Test] Got: ${detectedPosition}`);
  } else {
    console.log("[Test] ✓ Confirmed multi-market error state");
  }

  // Step 5: Execute unwinding loop (like actual execution)
  // Uses position detection → action determination → action execution loop
  console.log("\n[Test] Step 5: Executing unwinding actions (like actual execution)...");

  // Hardcoded signal for consistent behavior
  const HARDCODED_SIGNAL = Signal.TOKEN1_BUY;
  console.log(`[Test] Using hardcoded signal: ${HARDCODED_SIGNAL}`);

  let currentPosition = setupPosition;
  let currentPositionEnum = detectedPosition;
  let iteration = 0;
  const MAX_ITERATIONS = 20; // Increased for complex multi-market + single-market error

  // Helper to check if position needs unwinding
  const needsUnwinding = (posEnum) => {
    // Continue if multi-market error OR single-market error positions
    return posEnum.includes("MULTI_MARKET") ||
           posEnum.includes("BOTH_DEBT") ||
           posEnum.includes("BOTH_COLLATERAL") ||
           posEnum.includes("COLLATERAL_AND_DEBT");
  };

  while (needsUnwinding(currentPositionEnum) && iteration < MAX_ITERATIONS) {
    iteration++;
    console.log(`\n[Test] ${"=".repeat(50)}`);
    console.log(`[Test] Unwinding iteration ${iteration}`);
    console.log(`[Test] ${"=".repeat(50)}`);
    console.log(`[Test] Current position type: ${currentPositionEnum}`);
    console.log(`[Test] Aggregated position:`);
    console.log(`  token0: collateral=${currentPosition.token0.collateral}, debt=${currentPosition.token0.debt}, asset=${currentPosition.token0.asset}, wallet=${currentPosition.token0.wallet}`);
    console.log(`  token1: collateral=${currentPosition.token1.collateral}, debt=${currentPosition.token1.debt}, asset=${currentPosition.token1.asset}, wallet=${currentPosition.token1.wallet}`);

    // Step 5a: Determine action based on position and signal (like actual execution)
    const action = determineAction(
      currentPositionEnum,
      HARDCODED_SIGNAL,
      lendingProviderManager,
      currentPosition
    );

    console.log(`[Test] Determined action: ${action}`);

    if (action === "NO_ACTION") {
      console.log("[Test] No action determined - checking if we're done...");
      // Re-check position in case we need to exit
      break;
    }

    // Step 5b: Execute the action (like actual execution)
    console.log(`[Test] Executing action: ${action}...`);
    const result = await executeAction({
      action,
      tokenPair,
      signer,
      tokenContracts,
      lendingProviderManager,
      chain: CHAIN,
      approveToken: true,
      signalPrice: null,
      checkPosition: async () => {
        const pos = await checkPosition({
          tokenContracts,
          userAddress: signer.address,
          lendingProviderManager,
        });
        lendingProviderManager.totalPosition = pos;
        return pos;
      },
      determinePosition: () =>
        determinePosition(
          lendingProviderManager,
          BEST_MARKETS.bestLending.token0.targetLtv,
          BEST_MARKETS.bestLending.token1.targetLtv
        ),
      requireLido: true,
    });

    // Step 5c: Update state after action
    currentPositionEnum = result.position;
    currentPosition = lendingProviderManager.totalPosition;

    console.log(`[Test] ✓ Action completed`);
    console.log(`[Test] New position type: ${currentPositionEnum}`);
    console.log(`[Test] New aggregated position:`);
    console.log(`  token0: collateral=${currentPosition.token0.collateral}, debt=${currentPosition.token0.debt}, asset=${currentPosition.token0.asset}, wallet=${currentPosition.token0.wallet}`);
    console.log(`  token1: collateral=${currentPosition.token1.collateral}, debt=${currentPosition.token1.debt}, asset=${currentPosition.token1.asset}, wallet=${currentPosition.token1.wallet}`);
  }

  if (iteration >= MAX_ITERATIONS) {
    throw new Error(`Unwinding loop exceeded ${MAX_ITERATIONS} iterations - position: ${currentPositionEnum}`);
  }

  console.log(`\n[Test] ✓ Exited unwinding loop after ${iteration} iterations`);
  console.log(`[Test] Final position type after unwinding: ${currentPositionEnum}`);

  // Step 6: Verify final position is only in Aave (single market)
  console.log("\n[Test] Step 6: Verifying final position...");

  const finalPosition = await checkPosition({
    tokenContracts,
    userAddress: signer.address,
    lendingProviderManager,
  });
  // Update totalPosition with full data including wallet for determinePosition
  lendingProviderManager.totalPosition = finalPosition;

  console.log("[Test] Final aggregated position:");
  console.log(`  Token0 (WETH): collateral=${finalPosition.token0.collateral}, debt=${finalPosition.token0.debt}, asset=${finalPosition.token0.asset}, wallet=${finalPosition.token0.wallet}`);
  console.log(`  Token1 (wstETH): collateral=${finalPosition.token1.collateral}, debt=${finalPosition.token1.debt}, asset=${finalPosition.token1.asset}, wallet=${finalPosition.token1.wallet}`);

  console.log("\n[Test] Final position breakdown by market:");

  // Check Aave position
  const finalAaveProvider = lendingProviderManager.providerMap[BEST_MARKETS.bestLending.token1.id];
  if (finalAaveProvider && finalAaveProvider.position) {
    console.log(`  Aave:`);
    console.log(`    WETH: collateral=${finalAaveProvider.position.token0.collateral}, debt=${finalAaveProvider.position.token0.debt}`);
    console.log(`    wstETH: collateral=${finalAaveProvider.position.token1.collateral}, debt=${finalAaveProvider.position.token1.debt}`);
  }

  // Check Morpho lending position (should be zero)
  const finalMorphoLendingProvider = lendingProviderManager.providerMap[BEST_MARKETS.bestLending.token0.id];
  if (finalMorphoLendingProvider && finalMorphoLendingProvider.position) {
    console.log(`  Morpho Lending:`);
    console.log(`    WETH: collateral=${finalMorphoLendingProvider.position.token0.collateral}, debt=${finalMorphoLendingProvider.position.token0.debt}`);
    console.log(`    wstETH: collateral=${finalMorphoLendingProvider.position.token1.collateral}, debt=${finalMorphoLendingProvider.position.token1.debt}`);
  }

  // Check Morpho earning position (should be zero)
  const finalMorphoEarningProvider = lendingProviderManager.providerMap[BEST_MARKETS.bestEarning.token0.id];
  if (finalMorphoEarningProvider && finalMorphoEarningProvider.position) {
    console.log(`  Morpho Earning:`);
    console.log(`    WETH: asset=${finalMorphoEarningProvider.position.token0.asset}`);
  }

  const finalPositionEnum = determinePosition(
    lendingProviderManager,
    BEST_MARKETS.bestLending.token0.targetLtv,
    BEST_MARKETS.bestLending.token1.targetLtv
  );

  console.log(`\n[Test] Final position enum: ${finalPositionEnum}`);

  // Valid end states after unwinding
  const VALID_END_STATES = [
    "TOKEN0",
    "TOKEN0_FULLY_LEVERAGED",
    "TOKEN0_SUPPLY",
    "TOKEN1",
    "TOKEN1_FULLY_LEVERAGED",
    "TOKEN1_SUPPLY",
    "NEUTRAL",
  ];

  const isValidEndState = VALID_END_STATES.includes(finalPositionEnum);
  const noMultiMarket = !finalPositionEnum.includes("MULTI_MARKET");
  const noSingleMarketError =
    !finalPositionEnum.includes("BOTH_DEBT") &&
    !finalPositionEnum.includes("BOTH_COLLATERAL") &&
    !finalPositionEnum.includes("COLLATERAL_AND_DEBT");

  console.log("\n[Test] Validation:");
  console.log(`  Valid end state: ${isValidEndState ? "✓" : "✗"} (${finalPositionEnum})`);
  console.log(`  No multi-market error: ${noMultiMarket ? "✓" : "✗"}`);
  console.log(`  No single-market error: ${noSingleMarketError ? "✓" : "✗"}`);

  if (isValidEndState && noMultiMarket && noSingleMarketError) {
    console.log("\n[Test] ✓ Successfully unwound all error positions!");
  } else {
    throw new Error(`Final position ${finalPositionEnum} is not a valid end state`);
  }

  console.log("\n=== Test Complete ===");
}

// Run test
testMultiMarketError()
  .then(() => {
    console.log("\n[Result] ✓ PASS: Multi-market error test completed successfully");
    process.exit(0);
  })
  .catch((error) => {
    const isCleanupError = error instanceof CleanupError;
    const errorType = isCleanupError ? "CLEANUP" : "TEST";
    console.error(`\n[Result] ✗ FAIL: [${errorType}] ${error.message}`);
    process.exit(1);
  });
