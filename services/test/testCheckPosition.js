import "dotenv/config";
import { ethers } from "ethers";
import { address } from "../../config/addresses.js";
import { chainId } from "../../config/chains.js";
import { TokenService } from "../../services/TokenService.js";
import { LendingProviderManager } from "../../leverage/providers/index.js";
import { buildSigningWallet, buildProvider } from "../utils.js";
import { parseWalletsFromEnv } from "../wallets.js";

const CHAIN = "base";

async function main() {
  const userAddress = parseWalletsFromEnv()[1].pk;
  const provider = buildProvider(CHAIN);

  console.log("[Test] Initializing token service...");
  const tokenService = await TokenService.create(
    address[CHAIN].wsteth,
    address[CHAIN].weth,
    provider
  );
  console.log(`[Test] Token service ready: ${tokenService.getSymbol('token0')}/${tokenService.getSymbol('token1')}`);

  console.log("[Test] Building lending providers...");
  const lendingProviderManager = await LendingProviderManager.build({
    chain: CHAIN,
    tokenService,
    signingWallet: provider,
  });
  const providerLabels = lendingProviderManager.availableMarkets.map((p) => p.id);
  console.log(`[Test] Providers detected: ${providerLabels.join(", ") || "none"}`);
  if (!lendingProviderManager.availableMarkets.length) {
    throw new Error("No lending providers available for testing.");
  }

  for (const lendingProvider of lendingProviderManager.availableMarkets) {
    try {
      console.log(`\n[Test] Checking position via provider ${lendingProvider.id} (${lendingProvider.protocol})...`);
      const positionData = await lendingProviderManager.checkProtocolPosition({ tokenService, userAddress, lendingProvider });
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
