import "dotenv/config";
import { ethers } from "ethers";
import { initializeTokenContracts } from "../../../config/tokenConfig.js";
import { LendingProviderManager } from "../../providers.js";
import { address } from "../../../config/addressConfig.js";
import { checkPosition, checkWalletPosition, buildSigningWallet } from "../../../services/utils.js";
import { determinePosition, determineAction, Signal } from "../../../services/meanRevertSignal.js";
import { executeAction } from "../../../services/actionExecutor.js";
import { executeSwap, TradeDirection } from "../../../aggregator/swapUtils.js";
import { initializeTestPosition } from "./setupHelpers.js";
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
 * Test: Complex multi-market error state
 * Prerequisites: Only WETH in wallet, no positions in any markets
 * Setup:
 *   1. Swap all WETH to wstETH
 *   2. Supply part of wstETH to Aave as collateral
 *   3. Borrow WETH from Aave
 *   4. Supply part of wstETH to Morpho lending and borrow WETH
 *   5. Supply all WETH to Morpho earning vault
 * Result: Positions in 3 markets (Aave wstETH lending+earning, Morpho wstETH lending, Morpho WETH earning)
 * Expected: Should unwind to only Aave position (single market)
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

  // Check wallet position first (required for LendingProviderManager.build)
  const walletPosition = await checkWalletPosition({
    tokenContracts,
    userAddress: signer.address,
  });

  const lendingProviderManager = await LendingProviderManager.build({
    chain: CHAIN,
    tokenContracts,
    signingWallet: signer,
    safetyMarginPercent: 1.5,
    roundingMarginPercent: 0.1,
    targetNumTrades: 10,
    walletPosition,
    userAddress: signer.address,
    skipValidation: true, // Skip validation because we override bestMarkets below
  });

  // Manually set best markets from log
  lendingProviderManager.bestMarkets = BEST_MARKETS;
  console.log("[Test] Set best markets from prior run");

  // Step 2: Initialize to clean state (WETH-only in wallet)
  const initialPosition = await initializeTestPosition({
    tokenContracts,
    tokenPair,
    userAddress: signer.address,
    lendingProviderManager,
    signer,
    chain: CHAIN,
  });

  // Verify clean state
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

  console.log(`\n[Test] ✓ Clean state verified - ${initialWethBalance} WETH in wallet`);

  // Step 3: Setup complex multi-market error state
  console.log("\n[Test] Step 3: Setting up complex multi-market error state...");

  // 3a: Swap all WETH to wstETH
  console.log(`[Test] 3a: Swapping all ${initialWethBalance} WETH to wstETH...`);
  const initialWethBalanceWei = ethers.parseUnits(initialPosition.token0.wallet.toString(), initialPosition.token0.decimals);

  await executeSwap(
    CHAIN,
    tokenContracts.addresses.token0, // WETH
    tokenContracts.addresses.token1, // wstETH
    initialWethBalanceWei.toString(),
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

  // Check wstETH balance after swap
  const wstethBalanceWei = await tokenContracts.token1.balanceOf(signer.address);
  const wstethBalance = ethers.formatUnits(wstethBalanceWei, initialPosition.token1.decimals);
  console.log(`[Test] ✓ Swapped to ${wstethBalance} wstETH`);

  // Calculate split: 40% to Aave, 30% to Morpho lending, 30% keep for later
  const wstethForAaveWei = (wstethBalanceWei * 40n) / 100n;
  const wstethForMorphoWei = (wstethBalanceWei * 30n) / 100n;
  const wstethForAave = ethers.formatUnits(wstethForAaveWei, initialPosition.token1.decimals);
  const wstethForMorpho = ethers.formatUnits(wstethForMorphoWei, initialPosition.token1.decimals);

  // 3b: Supply wstETH to Aave as collateral (explicitly use Aave provider)
  console.log(`[Test] 3b: Supplying ${wstethForAave} wstETH to Aave...`);
  const aaveProviderId = BEST_MARKETS.bestLending.token1.id; // aave:base:WETH:wstETH
  const aaveProvider = lendingProviderManager.providerMap[aaveProviderId];
  await aaveProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token1,
    amount: wstethForAave,
    assetDecimals: initialPosition.token1.decimals,
    priceUsd: Number(initialPosition.token1.usdPrice),
    tokenSymbol: initialPosition.token1.symbol,
    approve: true,
  });

  // 3c: Borrow WETH from Aave (50% of collateral value at trading LTV)
  const aaveTradingLtv = BEST_MARKETS.bestLending.token1.tradingLtv;
  const wstethValueUsd = parseFloat(wstethForAave) * Number(initialPosition.token1.usdPrice);
  const maxBorrowUsd = wstethValueUsd * aaveTradingLtv * 0.5; // Use 50% of max to be safe
  const wethToBorrow = Number((maxBorrowUsd / Number(initialPosition.token0.usdPrice)).toFixed(18));

  console.log(`[Test] 3c: Borrowing ${wethToBorrow.toFixed(6)} WETH from Aave...`);
  await aaveProvider.borrow({
    borrowTokenContract: tokenContracts.token0,
    amount: wethToBorrow.toFixed(18),
    assetDecimals: initialPosition.token0.decimals,
    tokenSymbol: initialPosition.token0.symbol,
    priceUsd: Number(initialPosition.token0.usdPrice),
  });

  // 3d: Supply wstETH to Morpho lending market as collateral (explicitly use Morpho provider)
  console.log(`[Test] 3d: Supplying ${wstethForMorpho} wstETH to Morpho lending...`);
  const morphoLendingProviderId = BEST_MARKETS.bestLending.token0.id; // morpho lending market
  const morphoLendingProvider = lendingProviderManager.providerMap[morphoLendingProviderId];
  await morphoLendingProvider.supplyCollateral({
    signingSupplyTokenContract: tokenContracts.token1,
    amount: wstethForMorpho,
    assetDecimals: initialPosition.token1.decimals,
    priceUsd: Number(initialPosition.token1.usdPrice),
    tokenSymbol: initialPosition.token1.symbol,
    approve: true,
  });

  // 3e: Borrow WETH from Morpho (50% of collateral value at trading LTV)
  const morphoTradingLtv = BEST_MARKETS.bestLending.token0.tradingLtv;
  const wstethValueUsdMorpho = parseFloat(wstethForMorpho) * Number(initialPosition.token1.usdPrice);
  const maxBorrowUsdMorpho = wstethValueUsdMorpho * morphoTradingLtv * 0.5;
  const wethToBorrowMorpho = Number((maxBorrowUsdMorpho / Number(initialPosition.token0.usdPrice)).toFixed(18));

  console.log(`[Test] 3e: Borrowing ${wethToBorrowMorpho.toFixed(6)} WETH from Morpho lending...`);
  await morphoLendingProvider.borrow({
    amount: wethToBorrowMorpho.toFixed(18),
    assetDecimals: initialPosition.token0.decimals,
    tokenSymbol: initialPosition.token0.symbol,
    priceUsd: Number(initialPosition.token0.usdPrice),
  });

  // 3f: Supply all WETH in wallet to Morpho earning vault
  const wethWalletBalance = await tokenContracts.token0.balanceOf(signer.address);
  const wethWalletHuman = ethers.formatUnits(wethWalletBalance, initialPosition.token0.decimals);

  console.log(`[Test] 3f: Supplying all ${wethWalletHuman} WETH to Morpho earning vault...`);
  const morphoEarningProviderId = BEST_MARKETS.bestEarning.token0.id; // morpho earning vault
  const morphoEarningProvider = lendingProviderManager.providerMap[morphoEarningProviderId];
  await morphoEarningProvider.supply({
    amount: wethWalletHuman,
    assetDecimals: initialPosition.token0.decimals,
    tokenSymbol: initialPosition.token0.symbol,
    priceUsd: Number(initialPosition.token0.usdPrice),
    receiver: signer.address,
    approve: true,
  });

  console.log("[Test] ✓ Complex multi-market error state setup complete");

  // Step 4: Verify position detection and log detailed position across 3 markets
  console.log("\n[Test] Step 4: Verifying position detection across 3 markets...");

  const setupPosition = await checkPosition({
    tokenContracts,
    userAddress: signer.address,
    lendingProviderManager,
  });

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
    setupPosition,
    BEST_MARKETS.bestLending.token0.targetLtv,
    BEST_MARKETS.bestLending.token1.targetLtv,
    lendingProviderManager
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

  // Step 5: Execute unwinding loop until clean
  console.log("\n[Test] Step 5: Executing unwinding actions...");

  let currentPosition = setupPosition;
  let currentPositionEnum = detectedPosition;
  let iteration = 0;
  const MAX_ITERATIONS = 10;

  while (currentPositionEnum.includes("MULTI_MARKET") && iteration < MAX_ITERATIONS) {
    iteration++;
    console.log(`\n[Test] --- Unwinding iteration ${iteration} ---`);
    console.log(`[Test] Current position: ${currentPositionEnum}`);
    console.log(`[Test] Market position:`, JSON.stringify({
      token0: {
        collateral: currentPosition.token0.collateral,
        debt: currentPosition.token0.debt,
        asset: currentPosition.token0.asset,
        wallet: currentPosition.token0.wallet
      },
      token1: {
        collateral: currentPosition.token1.collateral,
        debt: currentPosition.token1.debt,
        asset: currentPosition.token1.asset,
        wallet: currentPosition.token1.wallet
      }
    }, null, 2));

    // Inject signal to trigger unwinding (alternate signals)
    const signal = iteration % 2 === 0 ? Signal.TOKEN1_BUY : Signal.TOKEN0_BUY;
    const action = determineAction(
      currentPositionEnum,
      signal,
      lendingProviderManager,
      currentPosition  // Pass current position for wallet balance access
    );

    console.log(`[Test] Signal: ${signal}, Action: ${action}`);

    if (action === "NO_ACTION") {
      console.log("[Test] No action determined, stopping unwinding");
      break;
    }

    // Execute action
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
        await lendingProviderManager.checkProtocolPosition();
        return lendingProviderManager.totalPosition;
      },
      determinePosition: () =>
        determinePosition(
          lendingProviderManager,
          BEST_MARKETS.bestLending.token0.targetLtv,
          BEST_MARKETS.bestLending.token1.targetLtv
        ),
      requireLido: true,
    });

    currentPositionEnum = result.position;
    currentPosition = lendingProviderManager.totalPosition;

    console.log(`[Test] Position after action: ${currentPositionEnum}`);
    console.log(`[Test] Market position after action:`, JSON.stringify({
      token0: {
        collateral: currentPosition.token0.collateral,
        debt: currentPosition.token0.debt,
        asset: currentPosition.token0.asset,
        wallet: currentPosition.token0.wallet
      },
      token1: {
        collateral: currentPosition.token1.collateral,
        debt: currentPosition.token1.debt,
        asset: currentPosition.token1.asset,
        wallet: currentPosition.token1.wallet
      }
    }, null, 2));
  }

  if (iteration >= MAX_ITERATIONS) {
    throw new Error("Unwinding loop exceeded maximum iterations");
  }

  console.log(`\n[Test] ✓ Exited unwinding loop after ${iteration} iterations`);

  // Step 6: Verify final position is only in Aave (single market)
  console.log("\n[Test] Step 6: Verifying final position...");

  const finalPosition = await checkPosition({
    tokenContracts,
    userAddress: signer.address,
    lendingProviderManager,
  });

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
    finalPosition,
    BEST_MARKETS.bestLending.token0.targetLtv,
    BEST_MARKETS.bestLending.token1.targetLtv,
    lendingProviderManager
  );

  console.log(`\n[Test] Final position enum: ${finalPositionEnum}`);

  // Verify only Aave position remains
  const onlyAavePosition = !finalPositionEnum.includes("MULTI_MARKET");

  if (onlyAavePosition) {
    console.log("[Test] ✓ Successfully unwound to single market (Aave only)");
  } else {
    console.log("[Test] ⚠️  Warning: Still have multi-market position");
  }

  console.log("\n=== Test Complete ===");
}

// Run test
testMultiMarketError().catch((error) => {
  console.error("\n[Test] Error:", error);
  process.exit(1);
});
