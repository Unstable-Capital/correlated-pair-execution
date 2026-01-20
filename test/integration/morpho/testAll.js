import {
  morphoSupplyCollateral,
  morphoBorrow,
  morphoRepay,
  morphoWithdrawCollateral,
} from "../../../leverage/morpho.js";
import {
  setupMorphoTestContext,
  getAmountFromEnv,
  getCollateralPriceUsd,
  getLoanPriceUsd,
} from "./common.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runFullMorphoFlow() {
  console.log("=== Morpho Blue: Comprehensive Flow Test ===\n");
  const context = await setupMorphoTestContext();

  const supplyAmount = getAmountFromEnv("MORPHO_TEST_SUPPLY_AMOUNT", "0.0003");
  const borrowAmount = getAmountFromEnv("MORPHO_TEST_BORROW_AMOUNT", "0.0002");
  const repayPartialAmount = getAmountFromEnv(
    "MORPHO_TEST_REPAY_PARTIAL_AMOUNT",
    "0.0001"
  );
  const withdrawPartialAmount = getAmountFromEnv(
    "MORPHO_TEST_WITHDRAW_AMOUNT",
    "0.0001"
  );

  try {
    console.log("--- Step 1: Supply collateral ---");
    await morphoSupplyCollateral({
      signingMorphoBlue: context.morphoContract,
      signingSupplyTokenContract: context.collateralContract,
      marketParams: context.marketParams,
      amount: supplyAmount,
      assetDecimals: context.collateralDecimals,
      priceUsd: getCollateralPriceUsd(),
      tokenSymbol: context.collateralSymbol,
    });

    await sleep(5000);

    console.log("\n--- Step 2: Borrow ---");
    await morphoBorrow({
      signingMorphoBlue: context.morphoContract,
      marketParams: context.marketParams,
      amount: borrowAmount,
      assetDecimals: context.loanDecimals,
      priceUsd: getLoanPriceUsd(),
      tokenSymbol: context.loanSymbol,
    });

    await sleep(5000);

    console.log("\n--- Step 3: Repay (partial) ---");
    await morphoRepay({
      signingMorphoBlue: context.morphoContract,
      signingRepayTokenContract: context.loanContract,
      marketParams: context.marketParams,
      amount: repayPartialAmount,
      assetDecimals: context.loanDecimals,
      priceUsd: getLoanPriceUsd(),
      tokenSymbol: context.loanSymbol,
    });

    await sleep(5000);

    console.log("\n--- Step 4: Repay (final, max shares) ---");
    await morphoRepay({
      signingMorphoBlue: context.morphoContract,
      signingRepayTokenContract: context.loanContract,
      marketParams: context.marketParams,
      amount: "max",
      assetDecimals: context.loanDecimals,
      priceUsd: getLoanPriceUsd(),
      tokenSymbol: context.loanSymbol,
    });

    await sleep(5000);

    console.log("\n--- Step 5: Withdraw collateral (partial) ---");
    await morphoWithdrawCollateral({
      signingMorphoBlue: context.morphoContract,
      marketParams: context.marketParams,
      amount: withdrawPartialAmount,
      assetDecimals: context.collateralDecimals,
      priceUsd: getCollateralPriceUsd(),
      tokenSymbol: context.collateralSymbol,
    });

    await sleep(5000);

    console.log("\n--- Step 6: Withdraw collateral (final, max) ---");
    await morphoWithdrawCollateral({
      signingMorphoBlue: context.morphoContract,
      marketParams: context.marketParams,
      amount: "max",
      assetDecimals: context.collateralDecimals,
      priceUsd: getCollateralPriceUsd(),
      tokenSymbol: context.collateralSymbol,
    });

    console.log("\n=== ✅ Morpho Blue flow completed ===");
  } catch (error) {
    console.error("=== ❌ Morpho Blue flow failed ===");
    console.error(error);
    process.exitCode = 1;
  }
}

runFullMorphoFlow();
