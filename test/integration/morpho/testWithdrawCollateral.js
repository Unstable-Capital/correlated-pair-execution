import { morphoWithdrawCollateral } from "../../../leverage/morpho.js";
import {
  setupMorphoTestContext,
  getAmountFromEnv,
  getCollateralPriceUsd,
} from "./common.js";

async function testWithdrawCollateral() {
  try {
    console.log("=== Morpho Blue: Withdraw Collateral Test ===");
    const context = await setupMorphoTestContext();
    const amount = getAmountFromEnv("MORPHO_TEST_WITHDRAW_AMOUNT", "0.0005");

    const txHash = await morphoWithdrawCollateral({
      signingMorphoBlue: context.morphoContract,
      marketParams: context.marketParams,
      amount,
      assetDecimals: context.collateralDecimals,
      priceUsd: getCollateralPriceUsd(),
      tokenSymbol: context.collateralSymbol,
    });

    console.log("[Morpho Withdraw Collateral Test] Transaction hash:", txHash);
  } catch (error) {
    console.error("[Morpho Withdraw Collateral Test] Failed:", error);
    process.exitCode = 1;
  }
}

testWithdrawCollateral();
