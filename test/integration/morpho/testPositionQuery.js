import { fetchMorphoPoolUserPosition } from "../../../leverage/morpho.js";
import { parseWalletsFromEnv } from "../../../services/wallets.js";
import { chainId } from "../../../config/chains.js";

const USER_ADDRESS = parseWalletsFromEnv(2)[1].pk; // Example: using the second wallet's address
const MARKET_UNIQUE_KEY = "0xe3c4d4d0e214fdc52635d7f9b2f7b3b0081771ae2efeb3cb5aae26009f34f7a7";
const CHAIN_ID = chainId["base"]; // Example: using Base chain

async function main() {
  try {
    const position = await fetchMorphoPoolUserPosition(
      USER_ADDRESS,
      MARKET_UNIQUE_KEY,
      CHAIN_ID,
    );

    console.log(JSON.stringify(position, null, 2));
  } catch (error) {
    console.error("Query failed:", error);
    process.exit(1);
  }
}

main();
