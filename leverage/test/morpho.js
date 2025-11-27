import { address as addressConfig } from "../../config/addressConfig.js";
import { loadMorphoPools } from "../morpho.js";

const collateral =
  process.env.MORPHO_TEST_COLLATERAL ?? addressConfig.base.wsteth;
const loan = process.env.MORPHO_TEST_LOAN ?? addressConfig.base.weth;

loadMorphoPools(collateral, loan, "base")
  .then((markets) => {
    if (!markets.length) {
      console.log(
        `No Morpho Blue markets found for collateral ${collateral} and loan ${loan}`
      );
      return;
    }

    console.log(
      `Found ${markets.length} market(s) for collateral ${collateral} and loan ${loan}`
    );
    for (const market of markets) {
      console.log(JSON.stringify(market, null, 2));
    }
  })
  .catch((error) => {
    console.error("[Morpho Test] Failed to load markets:", error);
    process.exitCode = 1;
  });
