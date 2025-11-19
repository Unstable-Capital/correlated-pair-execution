import "dotenv/config";
import { ethers } from "ethers";
import { address } from "../../config/addressConfig.js";
import { chainId } from "../../config/chainIdConfig.js";
import { initializeTokenContracts } from "../../config/tokenConfig.js";
import { initializeAaveContracts } from "../../leverage/aave.js";
import { buildLendingProviders } from "../../leverage/providers.js";
import { checkPosition } from "../utils.js";
import { buildSigningWallet, buildProvider } from "../utils.js";
import { parseWalletsFromEnv } from "../wallets.js";

const CHAIN = "base";

async function main() {
  const userAddress = parseWalletsFromEnv()[1].pk;
  const provider = buildProvider(CHAIN);

  console.log("[Test] Initializing token contracts...");
  const tokenContracts = await initializeTokenContracts(
    address[CHAIN].wsteth,
    address[CHAIN].weth,
    provider
  );
  console.log(`[Test] Token contracts ready: ${tokenContracts.token0Symbol}/${tokenContracts.token1Symbol}`);

  let aaveContracts = null;
  if (address[CHAIN]?.aave?.poolProxy) {
    console.log("[Test] Initializing Aave contracts...");
    aaveContracts = await initializeAaveContracts(
      address[CHAIN].aave.poolProxy,
      provider,
      tokenContracts.addresses.token0,
      tokenContracts.addresses.token1
    );
    console.log("[Test] Aave contracts initialized");
  } else {
    console.log("[Test] No Aave pool proxy configured for chain", CHAIN);
  }

  console.log("[Test] Building lending providers...");
  const lendingProviders = await buildLendingProviders({
    chain: CHAIN,
    tokenContracts,
    aaveContracts,
  });
  const providerLabels = lendingProviders.providers.map((p) => p.id);
  console.log(`[Test] Providers detected: ${providerLabels.join(", ") || "none"}`);
  if (!lendingProviders.providers.length) {
    throw new Error("No lending providers available for testing.");
  }

  for (const lendingProvider of lendingProviders.providers) {
    try {
      console.log(`\n[Test] Checking position via provider ${lendingProvider.id} (${lendingProvider.protocol})...`);
      const positionData = await checkPosition({
        tokenContracts,
        userAddress,
        lendingProvider,
      });
      console.log(`[Test] Position for ${lendingProvider.id}:`, positionData);
    } catch (err) {
      console.error(`[Test] Failed to check position for provider ${lendingProvider.id}`, err);
    }
  }
}

main().catch((err) => {
  console.error("[Test] Unexpected error while checking positions:", err);
  process.exit(1);
});
