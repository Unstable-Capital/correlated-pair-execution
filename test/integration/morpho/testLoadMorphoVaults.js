import { address as addressConfig } from "../../../config/addresses.js";
import { loadMorphoVaults } from "../../../leverage/morpho.js";

const DEFAULT_CHAIN = "base";
const DEFAULT_ASSET = addressConfig.base.usdc;

async function testLoadMorphoVaults() {
  console.log("=== Morpho MetaMorpho: Load Vaults Test ===");
  const chain = process.env.MORPHO_TEST_VAULT_CHAIN ?? DEFAULT_CHAIN;
  const assetAddress = process.env.MORPHO_TEST_VAULT_ASSET ?? DEFAULT_ASSET;

  try {
    const vaults = await loadMorphoVaults(assetAddress, chain);
    if (!vaults.length) {
      console.log(
        `[Morpho LoadVaults Test] No MetaMorpho vaults found for asset ${assetAddress} on ${chain}`
      );
      return;
    }

    console.log(
      `[Morpho LoadVaults Test] Found ${vaults.length} vault(s) for asset ${assetAddress} on ${chain}`
    );
    for (const vault of vaults) {
      console.log(JSON.stringify(vault, null, 2));
    }
  } catch (error) {
    console.error("[Morpho LoadVaults Test] Failed:", error);
    process.exitCode = 1;
  }
}

testLoadMorphoVaults();
