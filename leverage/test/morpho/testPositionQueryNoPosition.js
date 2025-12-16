import { createFixtureAddress } from '../../../test/fixtures/disposable.js';
import { fetchMorphoPoolUserPosition } from "../../morpho.js";
import { chainId } from "../../../config/chainIdConfig.js";

// Use an address that definitely has no position (a fresh address)
const NO_POSITION_ADDRESS = createFixtureAddress();
const MARKET_UNIQUE_KEY = "0x6aa81f51dfc955df598e18006deae56ce907ac02b0b5358705f1a28fcea23cc0"; // wstETH/WETH on Base
const CHAIN_ID = chainId["base"];

async function main() {
  try {
    console.log("Testing fetchMorphoPoolUserPosition with address that has NO position...");
    console.log(`Address: ${NO_POSITION_ADDRESS}`);
    console.log(`Market: ${MARKET_UNIQUE_KEY}`);
    console.log(`Chain ID: ${CHAIN_ID}`);
    console.log("");

    const position = await fetchMorphoPoolUserPosition(
      NO_POSITION_ADDRESS,
      MARKET_UNIQUE_KEY,
      CHAIN_ID,
    );

    console.log("Result:");
    console.log(JSON.stringify(position, null, 2));
    console.log("");
    console.log("Type of result:", typeof position);
    console.log("Is null?", position === null);

    if (position && position.market) {
      console.log("Market data exists!");
      console.log("Collateral oracle price:", position.market.collateralAsset.oraclePriceUsd);
      console.log("Loan oracle price:", position.market.loanAsset.oraclePriceUsd);
    } else {
      console.log("No market data available (position is null or has no market data)");
    }
  } catch (error) {
    console.error("Query failed:", error);
    process.exit(1);
  }
}

main();
