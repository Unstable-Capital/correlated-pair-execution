import {
  morphoSupplyCollateral,
} from "../../../leverage/morpho.js";
import {
  setupMorphoTestContext,
  getAmountFromEnv,
  getCollateralPriceUsd,
} from "./common.js";

async function testSupplyCollateral() {
  try {
    console.log("=== Morpho Blue: Supply Collateral Test ===");
    const context = await setupMorphoTestContext();
    const amount = getAmountFromEnv("MORPHO_TEST_SUPPLY_AMOUNT", "0.0005");

    const txHash = await morphoSupplyCollateral({
      signingMorphoBlue: context.morphoContract,
      signingCollateralTokenContract: context.collateralContract,
      marketParams: context.marketParams,
      amount,
      assetDecimals: context.collateralDecimals,
      priceUsd: getCollateralPriceUsd(),
      tokenSymbol: context.collateralSymbol,
    });

    console.log("[Morpho Supply Test] Transaction hash:", txHash);
  } catch (error) {
    console.error("[Morpho Supply Test] Failed:", error);
    process.exitCode = 1;
  }
}

testSupplyCollateral();
