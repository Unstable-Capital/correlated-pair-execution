import { morphoBorrow } from "../../../leverage/morpho.js";
import {
  setupMorphoTestContext,
  getAmountFromEnv,
  getLoanPriceUsd,
} from "./common.js";

async function testBorrow() {
  try {
    console.log("=== Morpho Blue: Borrow Test ===");
    const context = await setupMorphoTestContext();
    const amount = getAmountFromEnv("MORPHO_TEST_BORROW_AMOUNT", "0.0005");

    const txHash = await morphoBorrow({
      signingMorphoBlue: context.morphoContract,
      marketParams: context.marketParams,
      amount,
      assetDecimals: context.loanDecimals,
      priceUsd: getLoanPriceUsd(),
      tokenSymbol: context.loanSymbol,
    });

    console.log("[Morpho Borrow Test] Transaction hash:", txHash);
  } catch (error) {
    console.error("[Morpho Borrow Test] Failed:", error);
    process.exitCode = 1;
  }
}

testBorrow();
