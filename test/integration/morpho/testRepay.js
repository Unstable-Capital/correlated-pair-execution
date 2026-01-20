import { morphoRepay } from "../../../leverage/morpho.js";
import {
  setupMorphoTestContext,
  getAmountFromEnv,
  getLoanPriceUsd,
} from "./common.js";

async function testRepay() {
  try {
    console.log("=== Morpho Blue: Repay Test ===");
    const context = await setupMorphoTestContext();
    const amount = getAmountFromEnv(
      "MORPHO_TEST_REPAY_AMOUNT",
      getAmountFromEnv("MORPHO_TEST_BORROW_AMOUNT", "0.0005")
    );

    const txHash = await morphoRepay({
      signingMorphoBlue: context.morphoContract,
      signingRepayTokenContract: context.loanContract,
      marketParams: context.marketParams,
      amount,
      assetDecimals: context.loanDecimals,
      priceUsd: getLoanPriceUsd(),
      tokenSymbol: context.loanSymbol,
    });

    console.log("[Morpho Repay Test] Transaction hash:", txHash);
  } catch (error) {
    console.error("[Morpho Repay Test] Failed:", error);
    process.exitCode = 1;
  }
}

testRepay();
