import { ethers } from "ethers";
import { metaMorphoAbi } from "@morpho-org/blue-sdk-viem";
import { morphoSupplyVault, morphoRedeemVault, loadMorphoVaults } from "../../../leverage/morpho.js";
import { erc20Abi } from "../../../config/abis/index.js";
import { address as addressConfig } from "../../../config/addresses.js";
import { buildSigningWallet } from "../../../services/utils.js";

const DEFAULT_CHAIN = "base";
const DEFAULT_ASSET = addressConfig.base.weth;
const DEFAULT_SUPPLY_AMOUNT = "0.0001";
const DEFAULT_WALLET_INDEX = 1;
const DEFAULT_VAULT_ADDRESS = "0xbEEf050a7485865A7a8d8Ca0CC5f7536b7a3443e"; // SteakhouseEth

async function testMorphoSupplyVault() {
  console.log("=== Morpho: Supply Vault Test ===");
  const chain = process.env.MORPHO_TEST_VAULT_CHAIN ?? DEFAULT_CHAIN;
  const assetAddress = process.env.MORPHO_TEST_VAULT_ASSET ?? DEFAULT_ASSET;
  const amount = process.env.MORPHO_TEST_VAULT_SUPPLY_AMOUNT ?? DEFAULT_SUPPLY_AMOUNT;
  const walletIndex = Number(process.env.MORPHO_TEST_VAULT_WALLET_INDEX ?? DEFAULT_WALLET_INDEX);
  const requestedVault = process.env.MORPHO_TEST_VAULT_ADDRESS ?? DEFAULT_VAULT_ADDRESS;

  try {
    const wallet = buildSigningWallet(chain, walletIndex);
    const ownerAddress = wallet.address;
    const vaults = await loadMorphoVaults(assetAddress, chain);
    if (!vaults.length) {
      throw new Error(
        `[Morpho SupplyVault Test] No MetaMorpho vaults found for asset ${assetAddress} on ${chain}`
      );
    }

    const selectedVault =
      (requestedVault &&
        vaults.find(
          (v) => v.address.toLowerCase() === requestedVault.toLowerCase()
        )) ||
      vaults[0];

    if (!selectedVault.asset) {
      throw new Error("[Morpho SupplyVault Test] Selected vault is missing asset metadata");
    }

    const underlyingAddress = selectedVault.asset.address;
    const vaultAddress = selectedVault.address;
    const assetDecimals = Number(selectedVault.asset.decimals);
    const assetSymbol =
      selectedVault.asset.symbol ||
      (await new ethers.Contract(underlyingAddress, erc20Abi, wallet).symbol());
    const assetPriceUsd =
      selectedVault.asset.priceUsd ?? selectedVault.asset.oraclePriceUsd ?? "0";

    console.log(
      `[Morpho SupplyVault Test] Using vault ${vaultAddress} (${selectedVault.symbol}) on ${chain}`
    );

    const signingVaultContract = new ethers.Contract(
      vaultAddress,
      metaMorphoAbi,
      wallet
    );
    const signingAssetContract = new ethers.Contract(
      underlyingAddress,
      erc20Abi,
      wallet
    );

    const txHash = await morphoSupplyVault({
      signingVaultContract,
      signingAssetContract,
      amount,
      assetDecimals,
      tokenSymbol: assetSymbol,
      priceUsd: assetPriceUsd,
    });

    console.log("[Morpho SupplyVault Test] Transaction hash:", txHash);

    const redeemTxHash = await morphoRedeemVault({
      signingVaultContract,
      receiver: ownerAddress,
      owner: ownerAddress,
      sharesAmount: "max",
      assetDecimals,
      tokenSymbol: assetSymbol,
      priceUsd: assetPriceUsd,
    });

    console.log("[Morpho SupplyVault Test] Redeem transaction hash:", redeemTxHash);
  } catch (error) {
    console.error("[Morpho SupplyVault Test] Failed:", error);
    process.exitCode = 1;
  }
}

testMorphoSupplyVault();
