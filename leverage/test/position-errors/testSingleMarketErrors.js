import "dotenv/config";
import { ethers } from "ethers";
import { initializeTokenContracts } from "../../../config/tokenConfig.js";
import { LendingProviderManager } from "../../providers.js";
import { address } from "../../../config/addressConfig.js";
import { checkPosition, buildSigningWallet } from "../../../services/utils.js";
import { determinePosition, determineAction, Signal, Position } from "../../../services/meanRevertSignal.js";
import { executeAction } from "../../../services/actionExecutor.js";
import { executeSwap, TradeDirection } from "../../../aggregator/swapUtils.js";
import { cleanupAllPositions, CleanupError } from "./setupHelpers.js";
import { TokenPair } from "../../../config/tokenPair.js";

const CHAIN = "arbitrum";
const WALLET_INDEX = 1; // Default test wallet index

// Best markets for Arbitrum WETH/wstETH
// For single market errors, we only use Aave since it's the only provider
// with one pool for collateral and borrow for all tokens
const BEST_MARKETS = {
  bestLending: {
    token0: {
      id: "aave:arbitrum:WETH:wstETH",
      liquidityToTargetUsage: 76045302.0723258,
      fullyLeveragedLiquidityRequired: 8949.377006168026,
      tradingLtv: 0.749,
      targetLtv: 0.7389755989123651,
    },
    token1: {
      id: "aave:arbitrum:WETH:wstETH",
      liquidityToTargetUsage: 76045302.0723258,
      fullyLeveragedLiquidityRequired: 8949.377006168026,
      tradingLtv: 0.749,
      targetLtv: 0.7389755989123651,
    },
  },
  bestEarning: {
    token0: {
      id: "aave:arbitrum:WETH:wstETH",
      tvlToken: 24349.9727279901,
      tvlUsd: 92769609.18003964,
      apy: 0.000037414109442098956,
    },
    token1: {
      id: "aave:arbitrum:WETH:wstETH",
      tvlToken: 24349.9727279901,
      tvlUsd: 92769609.18003964,
      apy: 0.000037414109442098956,
    },
  },
};

// Single market error positions (Aave-specific)
// Note: BOTH_DEBT_NO_COLLATERAL is excluded - it's impossible in practice
// (can't have debt without collateral, would be liquidated first)
const SINGLE_MARKET_ERROR_POSITIONS = [
  Position.BOTH_DEBT_BOTH_COLLATERAL,
  Position.BOTH_DEBT_TOKEN0_COLLATERAL,
  Position.BOTH_DEBT_TOKEN1_COLLATERAL,
  Position.BOTH_COLLATERAL_TOKEN0_DEBT,
  Position.BOTH_COLLATERAL_TOKEN1_DEBT,
  Position.BOTH_COLLATERAL_NO_DEBT,
  Position.TOKEN0_COLLATERAL_AND_DEBT,
  Position.TOKEN1_COLLATERAL_AND_DEBT,
];

/**
 * Test single market error positions in Aave
 * These error states only occur in Aave because it's the only provider
 * that allows both tokens as collateral and both tokens as debt in the same pool.
 * @param {Object|null} filter - Optional filter to run specific test(s)
 */
async function testSingleMarketErrors(filter = null) {
  console.log("\n=== Test: Single Market Error Positions (Aave) ===\n");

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
  console.log("[Test] Using Aave-only markets for single market testing");

  // Get Aave provider
  const aaveProviderId = BEST_MARKETS.bestLending.token0.id;
  const aaveProvider = lendingProviderManager.providerMap[aaveProviderId];

  if (!aaveProvider) {
    throw new Error(`Aave provider not found: ${aaveProviderId}`);
  }

  console.log(`[Test] Using Aave provider: ${aaveProviderId}`);

  // Test each single market error position
  const testResults = [];

  // Determine which positions to test
  const positionsToTest = filter !== null
    ? [SINGLE_MARKET_ERROR_POSITIONS[filter.value]]
    : SINGLE_MARKET_ERROR_POSITIONS;

  if (filter !== null) {
    console.log(`[Test] Running single test: ${positionsToTest[0]} (index ${filter.value})\n`);
  }

  // Run single market error tests
  for (const errorPosition of positionsToTest) {
    console.log(`\n${"=".repeat(60)}`);
    console.log(`[Test] Testing error position: ${errorPosition}`);
    console.log("=".repeat(60));

    try {
      const result = await testSingleErrorPosition({
        errorPosition,
        tokenContracts,
        tokenPair,
        signer,
        lendingProviderManager,
        aaveProvider,
      });
      testResults.push({ position: errorPosition, success: true, ...result });
      console.log(`\n[Result] ✓ PASS: ${errorPosition} → ${result.finalPosition}`);
    } catch (error) {
      const isCleanupError = error instanceof CleanupError;
      const errorType = isCleanupError ? "CLEANUP" : "TEST";
      console.error(`\n[Result] ✗ FAIL: ${errorPosition} [${errorType}] ${error.message}`);
      testResults.push({
        position: errorPosition,
        success: false,
        error: error.message,
        errorType,
      });
    }
  }

  // Print summary
  console.log(`\n${"=".repeat(60)}`);
  console.log("[Test] Summary");
  console.log("=".repeat(60));

  for (const result of testResults) {
    const status = result.success ? "✓ PASS" : "✗ FAIL";
    const details = result.success
      ? `→ ${result.finalPosition}`
      : `[${result.errorType}] ${result.error}`;
    console.log(`  ${status}: ${result.position} ${details}`);
  }

  const passCount = testResults.filter((r) => r.success).length;
  const failCount = testResults.filter((r) => !r.success).length;

  console.log(`\n[Test] Results: ${passCount} passed, ${failCount} failed`);

  if (failCount > 0) {
    process.exit(1);
  }

  console.log("\n=== All Tests Complete ===");
}

/**
 * Get expected result position(s) after fixing an error position
 * The error-correcting functions loop internally until they reach their target state
 * Returns an array of acceptable positions (some positions may result in either
 * leveraged or supply-only states depending on amounts involved)
 */
function getExpectedResult(errorPosition, signal) {
  // Based on the summary tables in common.js
  switch (errorPosition) {
    case Position.TOKEN0_COLLATERAL_AND_DEBT:
      return [Position.TOKEN0_SUPPLY];
    case Position.TOKEN1_COLLATERAL_AND_DEBT:
      return [Position.TOKEN1_SUPPLY];
    case Position.BOTH_COLLATERAL_NO_DEBT:
      return signal === Signal.TOKEN1_BUY || signal === Signal.TOKEN0_MEAN_REVERT
        ? [Position.TOKEN1_SUPPLY]
        : [Position.TOKEN0_SUPPLY];
    case Position.BOTH_COLLATERAL_TOKEN0_DEBT:
      // Signal aligns (TOKEN1_BUY) → TOKEN1 or TOKEN1_SUPPLY (if debt fully repaid)
      // Signal opposes (TOKEN0_BUY) → TOKEN0_SUPPLY
      return signal === Signal.TOKEN1_BUY || signal === Signal.TOKEN0_MEAN_REVERT
        ? [Position.TOKEN1, Position.TOKEN1_SUPPLY]
        : [Position.TOKEN0_SUPPLY];
    case Position.BOTH_COLLATERAL_TOKEN1_DEBT:
      // Signal aligns (TOKEN0_BUY) → TOKEN0 or TOKEN0_SUPPLY (if debt fully repaid)
      // Signal opposes (TOKEN1_BUY) → TOKEN1_SUPPLY
      return signal === Signal.TOKEN0_BUY || signal === Signal.TOKEN1_MEAN_REVERT
        ? [Position.TOKEN0, Position.TOKEN0_SUPPLY]
        : [Position.TOKEN1_SUPPLY];
    case Position.BOTH_DEBT_BOTH_COLLATERAL:
      // Reduces to BOTH_COLLATERAL_TOKEN0_DEBT or BOTH_COLLATERAL_TOKEN1_DEBT
      return signal === Signal.TOKEN1_BUY || signal === Signal.TOKEN0_MEAN_REVERT
        ? [Position.BOTH_COLLATERAL_TOKEN0_DEBT]
        : [Position.BOTH_COLLATERAL_TOKEN1_DEBT];
    case Position.BOTH_DEBT_TOKEN0_COLLATERAL:
      return [Position.TOKEN0_COLLATERAL_AND_DEBT];
    case Position.BOTH_DEBT_TOKEN1_COLLATERAL:
      return [Position.TOKEN1_COLLATERAL_AND_DEBT];
    default:
      return null;
  }
}

/**
 * Test a single error position: setup, detect, and fix
 */
async function testSingleErrorPosition({
  errorPosition,
  tokenContracts,
  tokenPair,
  signer,
  lendingProviderManager,
  aaveProvider,
}) {
  // Step 1: Initialize to clean state
  console.log("\n[Test] Initializing to clean state...");
  const initialPosition = await cleanupAllPositions({
    tokenContracts,
    tokenPair,
    userAddress: signer.address,
    lendingProviderManager,
    signer,
    chain: CHAIN,
    token0TargetLtv: BEST_MARKETS.bestLending.token0.targetLtv,
    token1TargetLtv: BEST_MARKETS.bestLending.token1.targetLtv,
  });

  const initialWethBalance = parseFloat(initialPosition.token0.wallet);
  if (initialWethBalance === 0) {
    throw new Error("No WETH in wallet - need some WETH to run test");
  }

  console.log(`[Test] ✓ Clean state verified - ${initialWethBalance} WETH in wallet`);

  // Step 2: Setup the error position in Aave
  console.log(`\n[Test] Setting up error position: ${errorPosition}...`);
  await setupErrorPosition({
    errorPosition,
    tokenContracts,
    signer,
    aaveProvider,
    initialPosition,
    lendingProviderManager,
  });

  // Step 3: Verify position detection
  console.log("\n[Test] Verifying position detection...");
  const setupPosition = await checkPosition({
    tokenContracts,
    userAddress: signer.address,
    lendingProviderManager,
  });
  lendingProviderManager.totalPosition = setupPosition;

  console.log("[Test] Position after setup:");
  console.log(`  Token0 (WETH): collateral=${setupPosition.token0.collateral}, debt=${setupPosition.token0.debt}`);
  console.log(`  Token1 (wstETH): collateral=${setupPosition.token1.collateral}, debt=${setupPosition.token1.debt}`);

  const detectedPosition = determinePosition(
    lendingProviderManager,
    BEST_MARKETS.bestLending.token0.targetLtv,
    BEST_MARKETS.bestLending.token1.targetLtv
  );

  console.log(`[Test] Detected position: ${detectedPosition}`);

  if (detectedPosition !== errorPosition) {
    throw new Error(`Position setup failed: Expected ${errorPosition}, got ${detectedPosition}`);
  }
  console.log(`[Test] ✓ Confirmed error position: ${errorPosition}`);

  // Step 4: Determine action and expected result
  const signal = Signal.TOKEN1_BUY; // Use consistent signal for predictable results
  const action = determineAction(detectedPosition, signal, lendingProviderManager, null);
  const expectedResult = getExpectedResult(errorPosition, signal);

  console.log(`\n[Test] Fixing error position...`);
  console.log(`[Test] Signal: ${signal}`);
  console.log(`[Test] Action: ${action}`);
  console.log(`[Test] Expected result(s): ${expectedResult.join(" or ")}`);

  if (action === "NO_ACTION") {
    throw new Error("No action determined for error position");
  }

  // Step 5: Execute the error-correcting action (loops internally)
  // Note: signal is no longer needed for executeAction - direction is encoded in action name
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

  const finalPosition = result.position;
  console.log(`\n[Test] Final position: ${finalPosition}`);

  // Step 6: Assert expected result (check if final position is in the list of acceptable results)
  if (!expectedResult.includes(finalPosition)) {
    throw new Error(`Assertion failed: Expected one of [${expectedResult.join(", ")}], got ${finalPosition}`);
  }

  console.log(`[Test] ✓ Assertion passed: ${errorPosition} → ${finalPosition}`);

  return { finalPosition };
}

/**
 * Setup a specific error position in Aave
 */
async function setupErrorPosition({
  errorPosition,
  tokenContracts,
  signer,
  aaveProvider,
  initialPosition,
  lendingProviderManager,
}) {
  const wethBalanceWei = ethers.parseUnits(
    initialPosition.token0.wallet.toString(),
    initialPosition.token0.decimals
  );

  // For positions requiring wstETH, swap some WETH first
  // Note: TOKEN0_COLLATERAL_AND_DEBT also needs wstETH because we must first
  // supply wstETH as collateral to borrow WETH, then swap collateral types
  const needsWsteth =
    errorPosition.includes("TOKEN1_COLLATERAL") ||
    errorPosition.includes("BOTH_COLLATERAL") ||
    errorPosition.includes("TOKEN1_DEBT") ||
    errorPosition.includes("BOTH_DEBT") ||
    errorPosition.includes("COLLATERAL_AND_DEBT"); // Catches both TOKEN0 and TOKEN1

  let wstethBalanceWei = 0n;
  let wethAfterSwapWei = wethBalanceWei;

  if (needsWsteth) {
    // Swap 50% of WETH to wstETH
    const swapAmountWei = wethBalanceWei / 2n;
    console.log(`[Setup] Swapping ${ethers.formatUnits(swapAmountWei, 18)} WETH to wstETH...`);

    await executeSwap(
      CHAIN,
      tokenContracts.addresses.token0,
      tokenContracts.addresses.token1,
      swapAmountWei.toString(),
      signer,
      "kyberswap",
      "0.5",
      false,
      true,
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

    wstethBalanceWei = await tokenContracts.token1.balanceOf(signer.address);
    wethAfterSwapWei = await tokenContracts.token0.balanceOf(signer.address);

    console.log(`[Setup] ✓ Have ${ethers.formatUnits(wstethBalanceWei, 18)} wstETH`);
    console.log(`[Setup] ✓ Have ${ethers.formatUnits(wethAfterSwapWei, 18)} WETH`);
  }

  // Calculate amounts based on what we have
  const tradingLtv = BEST_MARKETS.bestLending.token0.tradingLtv;

  // Setup based on error position type
  switch (errorPosition) {
    case Position.BOTH_DEBT_BOTH_COLLATERAL:
      // Supply both tokens as collateral, borrow both tokens
      await setupBothDebtBothCollateral({
        tokenContracts,
        aaveProvider,
        initialPosition,
        wethAfterSwapWei,
        wstethBalanceWei,
        tradingLtv,
      });
      break;

    case Position.BOTH_DEBT_TOKEN0_COLLATERAL:
      // Supply token0 as collateral, borrow both tokens
      await setupBothDebtToken0Collateral({
        tokenContracts,
        aaveProvider,
        initialPosition,
        wethAfterSwapWei,
        tradingLtv,
      });
      break;

    case Position.BOTH_DEBT_TOKEN1_COLLATERAL:
      // Supply token1 as collateral, borrow both tokens
      await setupBothDebtToken1Collateral({
        tokenContracts,
        aaveProvider,
        initialPosition,
        wstethBalanceWei,
        tradingLtv,
      });
      break;

    case Position.BOTH_COLLATERAL_TOKEN0_DEBT:
      // Supply both tokens as collateral, borrow token0 only
      await setupBothCollateralToken0Debt({
        tokenContracts,
        aaveProvider,
        initialPosition,
        wethAfterSwapWei,
        wstethBalanceWei,
        tradingLtv,
      });
      break;

    case Position.BOTH_COLLATERAL_TOKEN1_DEBT:
      // Supply both tokens as collateral, borrow token1 only
      await setupBothCollateralToken1Debt({
        tokenContracts,
        aaveProvider,
        initialPosition,
        wethAfterSwapWei,
        wstethBalanceWei,
        tradingLtv,
      });
      break;

    case Position.BOTH_COLLATERAL_NO_DEBT:
      // Supply both tokens as collateral, no borrowing
      await setupBothCollateralNoDebt({
        tokenContracts,
        aaveProvider,
        initialPosition,
        wethAfterSwapWei,
        wstethBalanceWei,
      });
      break;

    case Position.TOKEN0_COLLATERAL_AND_DEBT:
      // Token0 as both collateral and debt (need token1 to make this work)
      await setupToken0CollateralAndDebt({
        tokenContracts,
        aaveProvider,
        initialPosition,
        wethAfterSwapWei,
        wstethBalanceWei,
        tradingLtv,
      });
      break;

    case Position.TOKEN1_COLLATERAL_AND_DEBT:
      // Token1 as both collateral and debt (need token0 to make this work)
      await setupToken1CollateralAndDebt({
        tokenContracts,
        aaveProvider,
        initialPosition,
        wstethBalanceWei,
        wethAfterSwapWei,
        tradingLtv,
      });
      break;

    default:
      throw new Error(`Unknown error position: ${errorPosition}`);
  }

  // Refresh position data after setup
  const refreshedPosition = await checkPosition({
    tokenContracts,
    userAddress: signer.address,
    lendingProviderManager,
  });
  lendingProviderManager.totalPosition = refreshedPosition;
}

// Helper functions to setup each error position

async function setupBothDebtBothCollateral({
  tokenContracts,
  aaveProvider,
  initialPosition,
  wethAfterSwapWei,
  wstethBalanceWei,
  tradingLtv,
}) {
  // Supply 70% of WETH as collateral
  const wethCollateralWei = (wethAfterSwapWei * 70n) / 100n;
  const wethCollateral = ethers.formatUnits(wethCollateralWei, 18);

  console.log(`[Setup] Supplying ${wethCollateral} WETH as collateral...`);
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token0,
    amount: wethCollateral,
    assetDecimals: initialPosition.token0.decimals,
    priceUsd: Number(initialPosition.token0.usdPrice),
    tokenSymbol: initialPosition.token0.symbol,
    approve: true,
  });

  // Supply 70% of wstETH as collateral
  const wstethCollateralWei = (wstethBalanceWei * 70n) / 100n;
  const wstethCollateral = ethers.formatUnits(wstethCollateralWei, 18);

  console.log(`[Setup] Supplying ${wstethCollateral} wstETH as collateral...`);
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token1,
    amount: wstethCollateral,
    assetDecimals: initialPosition.token1.decimals,
    priceUsd: Number(initialPosition.token1.usdPrice),
    tokenSymbol: initialPosition.token1.symbol,
    approve: true,
  });

  // Calculate total collateral value and max borrow
  const totalCollateralUsd =
    parseFloat(wethCollateral) * Number(initialPosition.token0.usdPrice) +
    parseFloat(wstethCollateral) * Number(initialPosition.token1.usdPrice);
  const maxBorrowUsd = totalCollateralUsd * tradingLtv * 0.4; // Use 40% of max

  // Borrow 50% as WETH
  const wethBorrowUsd = maxBorrowUsd * 0.5;
  const wethToBorrow = (wethBorrowUsd / Number(initialPosition.token0.usdPrice)).toFixed(18);

  console.log(`[Setup] Borrowing ${wethToBorrow} WETH...`);
  await aaveProvider.borrow({
    borrowTokenContract: tokenContracts.token0,
    amount: wethToBorrow,
    assetDecimals: initialPosition.token0.decimals,
    tokenSymbol: initialPosition.token0.symbol,
    priceUsd: Number(initialPosition.token0.usdPrice),
  });

  // Borrow 50% as wstETH
  const wstethBorrowUsd = maxBorrowUsd * 0.5;
  const wstethToBorrow = (wstethBorrowUsd / Number(initialPosition.token1.usdPrice)).toFixed(18);

  console.log(`[Setup] Borrowing ${wstethToBorrow} wstETH...`);
  await aaveProvider.borrow({
    borrowTokenContract: tokenContracts.token1,
    amount: wstethToBorrow,
    assetDecimals: initialPosition.token1.decimals,
    tokenSymbol: initialPosition.token1.symbol,
    priceUsd: Number(initialPosition.token1.usdPrice),
  });

  console.log("[Setup] ✓ BOTH_DEBT_BOTH_COLLATERAL setup complete");
}

async function setupBothDebtToken0Collateral({
  tokenContracts,
  aaveProvider,
  initialPosition,
  wethAfterSwapWei,
  tradingLtv,
}) {
  // Supply all available WETH as collateral
  const wethCollateral = ethers.formatUnits(wethAfterSwapWei, 18);

  console.log(`[Setup] Supplying ${wethCollateral} WETH as collateral...`);
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token0,
    amount: wethCollateral,
    assetDecimals: initialPosition.token0.decimals,
    priceUsd: Number(initialPosition.token0.usdPrice),
    tokenSymbol: initialPosition.token0.symbol,
    approve: true,
  });

  // Calculate max borrow
  const collateralUsd = parseFloat(wethCollateral) * Number(initialPosition.token0.usdPrice);
  const maxBorrowUsd = collateralUsd * tradingLtv * 0.4;

  // Borrow some WETH
  const wethBorrowUsd = maxBorrowUsd * 0.5;
  const wethToBorrow = (wethBorrowUsd / Number(initialPosition.token0.usdPrice)).toFixed(18);

  console.log(`[Setup] Borrowing ${wethToBorrow} WETH...`);
  await aaveProvider.borrow({
    borrowTokenContract: tokenContracts.token0,
    amount: wethToBorrow,
    assetDecimals: initialPosition.token0.decimals,
    tokenSymbol: initialPosition.token0.symbol,
    priceUsd: Number(initialPosition.token0.usdPrice),
  });

  // Borrow some wstETH
  const wstethBorrowUsd = maxBorrowUsd * 0.5;
  const wstethToBorrow = (wstethBorrowUsd / Number(initialPosition.token1.usdPrice)).toFixed(18);

  console.log(`[Setup] Borrowing ${wstethToBorrow} wstETH...`);
  await aaveProvider.borrow({
    borrowTokenContract: tokenContracts.token1,
    amount: wstethToBorrow,
    assetDecimals: initialPosition.token1.decimals,
    tokenSymbol: initialPosition.token1.symbol,
    priceUsd: Number(initialPosition.token1.usdPrice),
  });

  console.log("[Setup] ✓ BOTH_DEBT_TOKEN0_COLLATERAL setup complete");
}

async function setupBothDebtToken1Collateral({
  tokenContracts,
  aaveProvider,
  initialPosition,
  wstethBalanceWei,
  tradingLtv,
}) {
  // Supply all wstETH as collateral
  const wstethCollateral = ethers.formatUnits(wstethBalanceWei, 18);

  console.log(`[Setup] Supplying ${wstethCollateral} wstETH as collateral...`);
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token1,
    amount: wstethCollateral,
    assetDecimals: initialPosition.token1.decimals,
    priceUsd: Number(initialPosition.token1.usdPrice),
    tokenSymbol: initialPosition.token1.symbol,
    approve: true,
  });

  // Calculate max borrow
  const collateralUsd = parseFloat(wstethCollateral) * Number(initialPosition.token1.usdPrice);
  const maxBorrowUsd = collateralUsd * tradingLtv * 0.4;

  // Borrow some WETH
  const wethBorrowUsd = maxBorrowUsd * 0.5;
  const wethToBorrow = (wethBorrowUsd / Number(initialPosition.token0.usdPrice)).toFixed(18);

  console.log(`[Setup] Borrowing ${wethToBorrow} WETH...`);
  await aaveProvider.borrow({
    borrowTokenContract: tokenContracts.token0,
    amount: wethToBorrow,
    assetDecimals: initialPosition.token0.decimals,
    tokenSymbol: initialPosition.token0.symbol,
    priceUsd: Number(initialPosition.token0.usdPrice),
  });

  // Borrow some wstETH
  const wstethBorrowUsd = maxBorrowUsd * 0.5;
  const wstethToBorrow = (wstethBorrowUsd / Number(initialPosition.token1.usdPrice)).toFixed(18);

  console.log(`[Setup] Borrowing ${wstethToBorrow} wstETH...`);
  await aaveProvider.borrow({
    borrowTokenContract: tokenContracts.token1,
    amount: wstethToBorrow,
    assetDecimals: initialPosition.token1.decimals,
    tokenSymbol: initialPosition.token1.symbol,
    priceUsd: Number(initialPosition.token1.usdPrice),
  });

  console.log("[Setup] ✓ BOTH_DEBT_TOKEN1_COLLATERAL setup complete");
}

async function setupBothCollateralToken0Debt({
  tokenContracts,
  aaveProvider,
  initialPosition,
  wethAfterSwapWei,
  wstethBalanceWei,
  tradingLtv,
}) {
  // Supply WETH as collateral
  const wethCollateral = ethers.formatUnits(wethAfterSwapWei, 18);

  console.log(`[Setup] Supplying ${wethCollateral} WETH as collateral...`);
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token0,
    amount: wethCollateral,
    assetDecimals: initialPosition.token0.decimals,
    priceUsd: Number(initialPosition.token0.usdPrice),
    tokenSymbol: initialPosition.token0.symbol,
    approve: true,
  });

  // Supply wstETH as collateral
  const wstethCollateral = ethers.formatUnits(wstethBalanceWei, 18);

  console.log(`[Setup] Supplying ${wstethCollateral} wstETH as collateral...`);
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token1,
    amount: wstethCollateral,
    assetDecimals: initialPosition.token1.decimals,
    priceUsd: Number(initialPosition.token1.usdPrice),
    tokenSymbol: initialPosition.token1.symbol,
    approve: true,
  });

  // Calculate max borrow
  const totalCollateralUsd =
    parseFloat(wethCollateral) * Number(initialPosition.token0.usdPrice) +
    parseFloat(wstethCollateral) * Number(initialPosition.token1.usdPrice);
  const maxBorrowUsd = totalCollateralUsd * tradingLtv * 0.3;

  // Borrow only WETH
  const wethToBorrow = (maxBorrowUsd / Number(initialPosition.token0.usdPrice)).toFixed(18);

  console.log(`[Setup] Borrowing ${wethToBorrow} WETH...`);
  await aaveProvider.borrow({
    borrowTokenContract: tokenContracts.token0,
    amount: wethToBorrow,
    assetDecimals: initialPosition.token0.decimals,
    tokenSymbol: initialPosition.token0.symbol,
    priceUsd: Number(initialPosition.token0.usdPrice),
  });

  console.log("[Setup] ✓ BOTH_COLLATERAL_TOKEN0_DEBT setup complete");
}

async function setupBothCollateralToken1Debt({
  tokenContracts,
  aaveProvider,
  initialPosition,
  wethAfterSwapWei,
  wstethBalanceWei,
  tradingLtv,
}) {
  // Supply WETH as collateral
  const wethCollateral = ethers.formatUnits(wethAfterSwapWei, 18);

  console.log(`[Setup] Supplying ${wethCollateral} WETH as collateral...`);
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token0,
    amount: wethCollateral,
    assetDecimals: initialPosition.token0.decimals,
    priceUsd: Number(initialPosition.token0.usdPrice),
    tokenSymbol: initialPosition.token0.symbol,
    approve: true,
  });

  // Supply wstETH as collateral
  const wstethCollateral = ethers.formatUnits(wstethBalanceWei, 18);

  console.log(`[Setup] Supplying ${wstethCollateral} wstETH as collateral...`);
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token1,
    amount: wstethCollateral,
    assetDecimals: initialPosition.token1.decimals,
    priceUsd: Number(initialPosition.token1.usdPrice),
    tokenSymbol: initialPosition.token1.symbol,
    approve: true,
  });

  // Calculate max borrow
  const totalCollateralUsd =
    parseFloat(wethCollateral) * Number(initialPosition.token0.usdPrice) +
    parseFloat(wstethCollateral) * Number(initialPosition.token1.usdPrice);
  const maxBorrowUsd = totalCollateralUsd * tradingLtv * 0.3;

  // Borrow only wstETH
  const wstethToBorrow = (maxBorrowUsd / Number(initialPosition.token1.usdPrice)).toFixed(18);

  console.log(`[Setup] Borrowing ${wstethToBorrow} wstETH...`);
  await aaveProvider.borrow({
    borrowTokenContract: tokenContracts.token1,
    amount: wstethToBorrow,
    assetDecimals: initialPosition.token1.decimals,
    tokenSymbol: initialPosition.token1.symbol,
    priceUsd: Number(initialPosition.token1.usdPrice),
  });

  console.log("[Setup] ✓ BOTH_COLLATERAL_TOKEN1_DEBT setup complete");
}

async function setupBothCollateralNoDebt({
  tokenContracts,
  aaveProvider,
  initialPosition,
  wethAfterSwapWei,
  wstethBalanceWei,
}) {
  // Supply WETH as collateral
  const wethCollateral = ethers.formatUnits(wethAfterSwapWei, 18);

  console.log(`[Setup] Supplying ${wethCollateral} WETH as collateral...`);
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token0,
    amount: wethCollateral,
    assetDecimals: initialPosition.token0.decimals,
    priceUsd: Number(initialPosition.token0.usdPrice),
    tokenSymbol: initialPosition.token0.symbol,
    approve: true,
  });

  // Supply wstETH as collateral
  const wstethCollateral = ethers.formatUnits(wstethBalanceWei, 18);

  console.log(`[Setup] Supplying ${wstethCollateral} wstETH as collateral...`);
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token1,
    amount: wstethCollateral,
    assetDecimals: initialPosition.token1.decimals,
    priceUsd: Number(initialPosition.token1.usdPrice),
    tokenSymbol: initialPosition.token1.symbol,
    approve: true,
  });

  console.log("[Setup] ✓ BOTH_COLLATERAL_NO_DEBT setup complete");
}

async function setupToken0CollateralAndDebt({
  tokenContracts,
  aaveProvider,
  initialPosition,
  wethAfterSwapWei,
  wstethBalanceWei,
  tradingLtv,
}) {
  // First supply wstETH as collateral to enable borrowing WETH
  const wstethCollateral = ethers.formatUnits(wstethBalanceWei, 18);

  console.log(`[Setup] Supplying ${wstethCollateral} wstETH as collateral...`);
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token1,
    amount: wstethCollateral,
    assetDecimals: initialPosition.token1.decimals,
    priceUsd: Number(initialPosition.token1.usdPrice),
    tokenSymbol: initialPosition.token1.symbol,
    approve: true,
  });

  // Borrow some WETH
  const collateralUsd = parseFloat(wstethCollateral) * Number(initialPosition.token1.usdPrice);
  const maxBorrowUsd = collateralUsd * tradingLtv * 0.3;
  const wethToBorrow = (maxBorrowUsd / Number(initialPosition.token0.usdPrice)).toFixed(18);

  console.log(`[Setup] Borrowing ${wethToBorrow} WETH...`);
  await aaveProvider.borrow({
    borrowTokenContract: tokenContracts.token0,
    amount: wethToBorrow,
    assetDecimals: initialPosition.token0.decimals,
    tokenSymbol: initialPosition.token0.symbol,
    priceUsd: Number(initialPosition.token0.usdPrice),
  });

  // Now supply the WETH we have as collateral (creating token0 as both collateral and debt)
  const wethCollateral = ethers.formatUnits(wethAfterSwapWei, 18);

  console.log(`[Setup] Supplying ${wethCollateral} WETH as collateral...`);
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token0,
    amount: wethCollateral,
    assetDecimals: initialPosition.token0.decimals,
    priceUsd: Number(initialPosition.token0.usdPrice),
    tokenSymbol: initialPosition.token0.symbol,
    approve: true,
  });

  // Withdraw wstETH collateral to leave only token0 collateral
  console.log("[Setup] Withdrawing wstETH collateral...");
  await aaveProvider.withdrawCollateral({
    withdrawTokenContract: tokenContracts.token1,
    amount: "max",
    assetDecimals: initialPosition.token1.decimals,
    tokenSymbol: initialPosition.token1.symbol,
    priceUsd: Number(initialPosition.token1.usdPrice),
  });

  console.log("[Setup] ✓ TOKEN0_COLLATERAL_AND_DEBT setup complete");
}

async function setupToken1CollateralAndDebt({
  tokenContracts,
  aaveProvider,
  initialPosition,
  wstethBalanceWei,
  wethAfterSwapWei,
  tradingLtv,
}) {
  // First supply WETH as collateral to enable borrowing wstETH
  const wethCollateral = ethers.formatUnits(wethAfterSwapWei, 18);

  console.log(`[Setup] Supplying ${wethCollateral} WETH as collateral...`);
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token0,
    amount: wethCollateral,
    assetDecimals: initialPosition.token0.decimals,
    priceUsd: Number(initialPosition.token0.usdPrice),
    tokenSymbol: initialPosition.token0.symbol,
    approve: true,
  });

  // Borrow some wstETH
  const collateralUsd = parseFloat(wethCollateral) * Number(initialPosition.token0.usdPrice);
  const maxBorrowUsd = collateralUsd * tradingLtv * 0.3;
  const wstethToBorrow = (maxBorrowUsd / Number(initialPosition.token1.usdPrice)).toFixed(18);

  console.log(`[Setup] Borrowing ${wstethToBorrow} wstETH...`);
  await aaveProvider.borrow({
    borrowTokenContract: tokenContracts.token1,
    amount: wstethToBorrow,
    assetDecimals: initialPosition.token1.decimals,
    tokenSymbol: initialPosition.token1.symbol,
    priceUsd: Number(initialPosition.token1.usdPrice),
  });

  // Now supply the wstETH we have as collateral (creating token1 as both collateral and debt)
  const wstethCollateral = ethers.formatUnits(wstethBalanceWei, 18);

  console.log(`[Setup] Supplying ${wstethCollateral} wstETH as collateral...`);
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token1,
    amount: wstethCollateral,
    assetDecimals: initialPosition.token1.decimals,
    priceUsd: Number(initialPosition.token1.usdPrice),
    tokenSymbol: initialPosition.token1.symbol,
    approve: true,
  });

  // Withdraw WETH collateral to leave only token1 collateral
  console.log("[Setup] Withdrawing WETH collateral...");
  await aaveProvider.withdrawCollateral({
    withdrawTokenContract: tokenContracts.token0,
    amount: "max",
    assetDecimals: initialPosition.token0.decimals,
    tokenSymbol: initialPosition.token0.symbol,
    priceUsd: Number(initialPosition.token0.usdPrice),
  });

  console.log("[Setup] ✓ TOKEN1_COLLATERAL_AND_DEBT setup complete");
}

// Parse command line arguments
// Usage: node testSingleMarketErrors.js [position_name_or_index]
// Examples:
//   node testSingleMarketErrors.js                    # Run all tests
//   node testSingleMarketErrors.js 1                  # Run test at index 1
//   node testSingleMarketErrors.js BOTH_DEBT_TOKEN0_COLLATERAL  # Run specific position
function getTestFilter() {
  const arg = process.argv[2];
  if (!arg) return null;

  // Check if it's an index
  const index = parseInt(arg, 10);
  if (!isNaN(index) && index >= 0 && index < SINGLE_MARKET_ERROR_POSITIONS.length) {
    return { type: 'index', value: index };
  }

  // Check if it's a position name
  const positionName = arg.toUpperCase();
  const matchIndex = SINGLE_MARKET_ERROR_POSITIONS.findIndex(p => p === positionName);
  if (matchIndex !== -1) {
    return { type: 'name', value: matchIndex };
  }

  console.error(`\n[Error] Invalid argument: "${arg}"`);
  console.error(`\nAvailable positions:`);
  SINGLE_MARKET_ERROR_POSITIONS.forEach((pos, i) => {
    console.error(`  ${i}: ${pos}`);
  });
  process.exit(1);
}

// Run test
const filter = getTestFilter();
testSingleMarketErrors(filter).catch((error) => {
  console.error("\n[Test] Error:", error);
  process.exit(1);
});
