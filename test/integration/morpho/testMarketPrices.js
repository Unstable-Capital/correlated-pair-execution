import { fetchMorphoMarketPrices } from "../../../leverage/morpho.js";
import { chainId } from "../../../config/chains.js";

const MARKET_UNIQUE_KEY = "0x6aa81f51dfc955df598e18006deae56ce907ac02b0b5358705f1a28fcea23cc0"; // wstETH/WETH on Base
const CHAIN_ID = chainId["base"];

async function main() {
  try {
    console.log("Testing fetchMorphoMarketPrices...");
    console.log(`Market: ${MARKET_UNIQUE_KEY}`);
    console.log(`Chain ID: ${CHAIN_ID}`);
    console.log("");

    const marketData = await fetchMorphoMarketPrices(
      MARKET_UNIQUE_KEY,
      CHAIN_ID,
    );

    console.log("Result:");
    console.log(JSON.stringify(marketData, null, 2));
    console.log("");
    console.log("Collateral oracle price:", marketData.collateralAsset.oraclePriceUsd);
    console.log("Loan oracle price:", marketData.loanAsset.oraclePriceUsd);
  } catch (error) {
    console.error("Query failed:", error);
    process.exit(1);
  }
}

main();
