import "dotenv/config";
import { ethers } from "ethers";
import { ChainId, Market, MarketParams } from "@morpho-org/blue-sdk";
import "@morpho-org/blue-sdk-viem/lib/augment/index.js";
import { blueAbi } from "@morpho-org/blue-sdk-viem";
import { apiSdk } from "@morpho-org/liquidation-sdk-viem";
import { createPublicClient, formatEther, http } from "viem";
import { base, mainnet as mainnetChain, arbitrum as arbitrumChain } from "viem/chains";
import { logTrade, logStructured } from "../services/logger.js";
import { getChainAddresses } from "@morpho-org/blue-sdk";
import { chainId } from "../config/chains.js";
import { getGasLimit } from "../config/gas.js";
import { BLUE_API_URL } from "../config/urls.js";
import { MORPHO_VAULT_BLACKLIST } from "../config/blacklist.js";
import { buildGasFeeOverrides } from "../services/utils.js";
import { request, gql } from "graphql-request";

// Viem chain objects by chain name (for createPublicClient)
const viemChains = { base, mainnet: mainnetChain, ethereum: mainnetChain, arbitrum: arbitrumChain };

// RPC env var names by chain name
const rpcEnvKeys = { base: 'RPC_URL_BASE', mainnet: 'RPC_URL_MAINNET', ethereum: 'RPC_URL_MAINNET', arbitrum: 'RPC_URL_ARBITRUM' };

// Morpho SDK ChainId by chain name
const morphoChainIds = { base: ChainId.BaseMainnet, mainnet: ChainId.EthMainnet, ethereum: ChainId.EthMainnet, arbitrum: ChainId.ArbitrumMainnet };

// Lazy initialization of viem clients per chain
const _viemClients = new Map();
function getViemClient(chain) {
  if (_viemClients.has(chain)) return _viemClients.get(chain);
  const envKey = rpcEnvKeys[chain];
  if (!envKey) throw new Error(`[Morpho] Unsupported chain for viem client: ${chain}`);
  const rpcUrl = process.env[envKey];
  if (!rpcUrl) throw new Error(`Missing ${envKey} in environment; required to fetch on-chain Morpho market data.`);
  const client = createPublicClient({ chain: viemChains[chain], transport: http(rpcUrl) });
  _viemClients.set(chain, client);
  return client;
}

const REQUIRED_MARKET_PARAM_KEYS = [
  "loanToken",
  "collateralToken",
  "oracle",
  "irm",
  "lltv",
];
const ZERO_BYTES = "0x"; // Use this for empty callback payloads.
const ZERO_SHARES = 0n; // Morpho Blue lets callers specify either assets or shares; we default to assets.
const ZERO_ASSETS = 0n;

export function createMorphoBlueContract(chain, provider) {
  const address = getChainAddresses(chainId[chain]).morpho;
  return new ethers.Contract(address, blueAbi, provider);
}

function validateMarketParams(marketParams, context) {
  if (!marketParams || typeof marketParams !== "object") {
    throw new Error(`[${context}] marketParams must be provided.`);
  }

  for (const key of REQUIRED_MARKET_PARAM_KEYS) {
    if (marketParams[key] == null) {
      throw new Error(`[${context}] marketParams.${key} is required.`);
    }
  }

  return marketParams;
}

function ensureSignerAddress(contract, context) {
  const signerAddress = contract?.runner?.address;
  if (!signerAddress) {
    throw new Error(
      `[${context}] Unable to determine signer address. Make sure the contract is connected to a signer.`
    );
  }
  return signerAddress;
}

export async function morphoSupplyCollateral({
  signingMorphoBlue,
  signingSupplyTokenContract,
  marketParams,
  amount,
  assetDecimals,
  priceUsd,
  tokenSymbol,
  approve = true,
  onBehalfOf = null,
  estimateGas = false,
}) {
  const context = "Morpho SupplyCollateral";
  const params = validateMarketParams(marketParams, context);
  const signerAddress = ensureSignerAddress(signingMorphoBlue, context);
  const onBehalf = onBehalfOf || signerAddress;
  const weiAmount = ethers.parseUnits(amount.toString(), assetDecimals);
  const payload = ZERO_BYTES; // no callback payload for now

  console.log(`[${context}] Token decimals: ${assetDecimals}`);
  console.log(`[${context}] Input amount: ${amount}`);
  console.log(`[${context}] Amount in wei: ${weiAmount.toString()}`);
  console.log(`[${context}] On behalf of: ${onBehalf}`);

  let lastHash = "";

  try {
    if (approve) {
      console.log(`[${context}] Approving collateral transfer...`);
      const approveTx = await signingSupplyTokenContract.approve(
        signingMorphoBlue.target,
        weiAmount
      );
      console.log(`[${context}] Approval transaction sent: ${approveTx.hash}`);
      const approveReceipt = await approveTx.wait();
      console.log(
        `[${context}] Approval confirmed in block: ${approveReceipt.blockNumber}`
      );
      lastHash = approveReceipt.hash;
    }

    console.log(`[${context}] Supplying collateral to Morpho Blue...`);

    // Determine gas limit: use fixed limit or let ethers estimate
    const gasLimit = getGasLimit('morphoSupplyCollateral', estimateGas);
    const txOptions = gasLimit ? { gasLimit } : {};
    if (gasLimit) {
      console.log(`[${context}] Using fixed gas limit: ${gasLimit}`);
    }

    const supplyTx = await signingMorphoBlue.supplyCollateral(
      params,
      weiAmount,
      onBehalf,
      payload,
      txOptions
    );
    console.log(`[${context}] Supply transaction sent: ${supplyTx.hash}`);
    const supplyReceipt = await supplyTx.wait();
    console.log(
      `[${context}] Supply confirmed in block: ${supplyReceipt.blockNumber}`
    );
    lastHash = supplyReceipt.hash;

    const usdValue = (Number(amount) * Number(priceUsd)).toFixed(2);
    const msg = `[${context}] ${amount} ${tokenSymbol} ($${usdValue}) supplied as collateral`;
    console.log(msg);
    logTrade(msg);
    return supplyReceipt.hash;
  } catch (error) {
    console.error(
      `[${context}] Error with last successful transaction hash:`,
      lastHash || "None"
    );
    throw error;
  }
}

export async function morphoWithdrawCollateral({
  signingMorphoBlue,
  marketParams,
  amount = "max",
  assetDecimals,
  priceUsd,
  tokenSymbol,
  onBehalfOf = null,
  receiver = null,
  estimateGas = false,
}) {
  const context = "Morpho WithdrawCollateral";
  const params = validateMarketParams(marketParams, context);
  const signerAddress = ensureSignerAddress(signingMorphoBlue, context);
  const withdrawOnBehalf = onBehalfOf || signerAddress;
  const withdrawReceiver = receiver || signerAddress;
  let weiAmount;

  if (amount === "max" || amount == null) {
    const marketId = new MarketParams(params).id;
    const position = await signingMorphoBlue.position(marketId, withdrawOnBehalf);
    const onChainCollateral = position.collateral;
    weiAmount = BigInt(onChainCollateral);
    if (weiAmount === 0n) {
      throw new Error(
        `[${context}] No collateral available to withdraw for ${withdrawOnBehalf}`
      );
    }
  } else {
    weiAmount = ethers.parseUnits(amount.toString(), assetDecimals);
  }

  console.log(`[${context}] Token decimals: ${assetDecimals}`);
  console.log(`[${context}] Input amount: ${amount}`);
  console.log(`[${context}] Amount in wei: ${weiAmount.toString()}`);
  console.log(`[${context}] On behalf of: ${withdrawOnBehalf}`);
  console.log(`[${context}] Receiver: ${withdrawReceiver}`);

  let lastHash = "";

  try {
    console.log(`[${context}] Withdrawing collateral from Morpho Blue...`);

    // Determine gas limit: use fixed limit or let ethers estimate
    const gasLimit = getGasLimit('morphoWithdrawCollateral', estimateGas);
    const txOptions = gasLimit ? { gasLimit } : {};
    if (gasLimit) {
      console.log(`[${context}] Using fixed gas limit: ${gasLimit}`);
    }

    const withdrawTx = await signingMorphoBlue.withdrawCollateral(
      params,
      weiAmount,
      withdrawOnBehalf,
      withdrawReceiver,
      txOptions
    );
    console.log(`[${context}] Withdraw transaction sent: ${withdrawTx.hash}`);
    const withdrawReceipt = await withdrawTx.wait();
    console.log(
      `[${context}] Withdraw confirmed in block: ${withdrawReceipt.blockNumber}`
    );
    lastHash = withdrawReceipt.hash;

    // usdValue can be NaN if amount == "max" but we good with this to keep the code clean
    const usdValue = (Number(amount) * Number(priceUsd)).toFixed(2);
    const msg = `[${context}] ${amount} ${tokenSymbol} ($${usdValue}) withdrawn as collateral`;
    console.log(msg);
    logTrade(msg);
    return withdrawReceipt.hash;
  } catch (error) {
    console.error(
      `[${context}] Error with last successful transaction hash:`,
      lastHash || "None"
    );
    throw error;
  }
}

export async function morphoBorrow({
  signingMorphoBlue,
  marketParams,
  amount,
  assetDecimals,
  priceUsd,
  tokenSymbol,
  onBehalfOf = null,
  receiver = null,
  estimateGas = false,
}) {
  const context = "Morpho Borrow";
  const params = validateMarketParams(marketParams, context);
  const signerAddress = ensureSignerAddress(signingMorphoBlue, context);
  const borrowOnBehalf = onBehalfOf || signerAddress;
  const borrowReceiver = receiver || signerAddress;
  const weiAmount = ethers.parseUnits(amount.toString(), assetDecimals);

  console.log(`[${context}] Token decimals: ${assetDecimals}`);
  console.log(`[${context}] Input amount: ${amount}`);
  console.log(`[${context}] Amount in wei: ${weiAmount.toString()}`);
  console.log(`[${context}] On behalf of: ${borrowOnBehalf}`);
  console.log(`[${context}] Receiver: ${borrowReceiver}`);

  let lastHash = "";

  try {
    console.log(`[${context}] Borrowing from Morpho Blue...`);

    // Determine gas limit: use fixed limit or let ethers estimate
    const gasLimit = getGasLimit('morphoBorrow', estimateGas);
    const txOptions = gasLimit ? { gasLimit } : {};
    if (gasLimit) {
      console.log(`[${context}] Using fixed gas limit: ${gasLimit}`);
    }

    const borrowTx = await signingMorphoBlue.borrow(
      params,
      weiAmount,
      ZERO_SHARES,
      borrowOnBehalf,
      borrowReceiver,
      txOptions
    );
    console.log(`[${context}] Borrow transaction sent: ${borrowTx.hash}`);
    const borrowReceipt = await borrowTx.wait();
    console.log(
      `[${context}] Borrow confirmed in block: ${borrowReceipt.blockNumber}`
    );
    lastHash = borrowReceipt.hash;

    const usdValue = (Number(amount) * Number(priceUsd)).toFixed(2);
    const msg = `[${context}] ${amount} ${tokenSymbol} ($${usdValue}) borrowed`;
    console.log(msg);
    logTrade(msg);
    return borrowReceipt.hash;
  } catch (error) {
    console.error(
      `[${context}] Error with last successful transaction hash:`,
      lastHash || "None"
    );
    throw error;
  }
}

export async function morphoRepay({
  signingMorphoBlue,
  signingRepayTokenContract,
  marketParams,
  amount = "max",
  assetDecimals,
  priceUsd,
  tokenSymbol,
  approve = true,
  onBehalfOf = null,
  estimateGas = false,
  chain = 'base',
}) {
  const context = "Morpho Repay";
  const params = validateMarketParams(marketParams, context);
  const signerAddress = ensureSignerAddress(signingMorphoBlue, context);
  const repayOnBehalf = onBehalfOf || signerAddress;
  let assetsAmount = ZERO_ASSETS;
  let sharesAmount = ZERO_SHARES;
  let approvalAmount = ZERO_ASSETS;
  let inputLabel = "";

  if (amount === "max" || amount == null) {
    const marketId = new MarketParams(params).id;
    const position = await signingMorphoBlue.position(marketId, repayOnBehalf);
    const borrowShares = position.borrowShares;
    sharesAmount = BigInt(borrowShares);
    if (sharesAmount === 0n) {
      throw new Error(
        `[${context}] No borrow shares to repay for ${repayOnBehalf}`
      );
    }

    // Estimate assets needed to repay all shares for approval purposes.
    try {
      const market = await Market.fetch(marketId, getViemClient(chain), { chainId: morphoChainIds[chain] });
      const estimatedAssets = market.toBorrowAssets(sharesAmount);
      // Add 1% buffer for accrued interest, between this check and repayment
      approvalAmount = (estimatedAssets * 101n) / 100n;
      inputLabel = `max (shares=${sharesAmount.toString()}, assets≈${approvalAmount.toString()})`;
    } catch (err) {
      throw new Error(
        `[${context}] Unable to estimate assets needed for repay max: ${err}`
      );
    }
  } else {
    assetsAmount = ethers.parseUnits(amount.toString(), assetDecimals);
    // Don't need to add buffer for approval amount if we are repaying exact assets instead of shares.
    approvalAmount = assetsAmount;
    inputLabel = `assets ${amount}`;
  }

  const payload = ZERO_BYTES; // no callback payload for now

  console.log(`[${context}] Token decimals: ${assetDecimals}`);
  console.log(`[${context}] Input: ${inputLabel}`);
  console.log(
    `[${context}] Repay assets: ${assetsAmount.toString()} | shares: ${sharesAmount.toString()}`
  );
  console.log(`[${context}] On behalf of: ${repayOnBehalf}`);

  let lastHash = "";

  try {
    if (approve && approvalAmount > 0n) {
      console.log(`[${context}] Approving repay token transfer...`);
      const approveTx = await signingRepayTokenContract.approve(
        signingMorphoBlue.target,
        approvalAmount
      );
      console.log(`[${context}] Approval transaction sent: ${approveTx.hash}`);
      const approveReceipt = await approveTx.wait();
      console.log(
        `[${context}] Approval confirmed in block: ${approveReceipt.blockNumber}`
      );
      lastHash = approveReceipt.hash;
    }

    console.log(`[${context}] Repaying on Morpho Blue...`);

    // Determine gas limit: use fixed limit or let ethers estimate
    const gasLimit = getGasLimit('morphoRepay', estimateGas);
    const txOptions = gasLimit ? { gasLimit } : {};
    if (gasLimit) {
      console.log(`[${context}] Using fixed gas limit: ${gasLimit}`);
    }

    const repayTx = await signingMorphoBlue.repay(
      params,
      assetsAmount,
      sharesAmount,
      repayOnBehalf,
      payload,
      txOptions
    );
    console.log(`[${context}] Repay transaction sent: ${repayTx.hash}`);
    const repayReceipt = await repayTx.wait();
    console.log(
      `[${context}] Repay confirmed in block: ${repayReceipt.blockNumber}`
    );
    lastHash = repayReceipt.hash;

    const usdValue = (Number(amount) * Number(priceUsd)).toFixed(2);
    // Can log $NaN if amount === "max", but we are good with that to keep the code clean.
    const msg = `[${context}] ${amount} ${tokenSymbol} ($${usdValue}) repaid`;
    console.log(msg);
    logTrade(msg);
    return repayReceipt.hash;
  } catch (error) {
    console.error(
      `[${context}] Error with last successful transaction hash:`,
      lastHash || "None"
    );
    throw error;
  }
}

export async function morphoSupplyVault({
  signingVaultContract,
  signingAssetContract,
  amount,
  assetDecimals,
  tokenSymbol,
  priceUsd,
  receiver = null,
  approve = true,
  estimateGas = false,
  gasFetchPromise = null,
}) {
  const context = "Morpho SupplyVault";
  const signerAddress = ensureSignerAddress(signingVaultContract, context);
  const depositReceiver = receiver || signerAddress;
  const weiAmount = ethers.parseUnits(amount.toString(), assetDecimals);

  console.log(`[${context}] Token decimals: ${assetDecimals}`);
  console.log(`[${context}] Input amount: ${amount}`);
  console.log(`[${context}] Amount in wei: ${weiAmount.toString()}`);
  console.log(`[${context}] Receiver: ${depositReceiver}`);

  let lastHash = "";

  // Build common tx options (fee data) to use for all transactions
  const baseTxOptions = await buildGasFeeOverrides(gasFetchPromise);

  try {
    if (approve) {
      console.log(`[${context}] Approving vault to spend assets...`);
      const approveGasLimit = getGasLimit('approve', estimateGas);
      const approveTxOptions = approveGasLimit ? { ...baseTxOptions, gasLimit: approveGasLimit } : { ...baseTxOptions };
      const approveTx = await signingAssetContract.approve(
        signingVaultContract.target,
        weiAmount,
        approveTxOptions
      );
      console.log(`[${context}] Approval transaction sent: ${approveTx.hash}`);
      const approveReceipt = await approveTx.wait();
      console.log(
        `[${context}] Approval confirmed in block: ${approveReceipt.blockNumber}`
      );
      lastHash = approveReceipt.hash;
    }

    console.log(`[${context}] Supplying to Morpho vault...`);

    // Determine gas limit: use fixed limit or let ethers estimate
    const gasLimit = getGasLimit('morphoSupplyVault', estimateGas);
    const txOptions = gasLimit ? { ...baseTxOptions, gasLimit } : { ...baseTxOptions };
    if (gasLimit) {
      console.log(`[${context}] Using fixed gas limit: ${gasLimit}`);
    }

    const depositTx = await signingVaultContract.deposit(
      weiAmount,
      depositReceiver,
      txOptions
    );
    console.log(`[${context}] Deposit transaction sent: ${depositTx.hash}`);
    const depositReceipt = await depositTx.wait();
    console.log(
      `[${context}] Deposit confirmed in block: ${depositReceipt.blockNumber}`
    );
    lastHash = depositReceipt.hash;
    logStructured('TX_CONFIRMED', {
      txHash: depositTx.hash,
      confirmedBlock: depositReceipt.blockNumber,
      gasUsed: depositReceipt.gasUsed?.toString(),
      effectiveGasPrice: depositReceipt.effectiveGasPrice?.toString(),
      status: depositReceipt.status,
      operation: 'morphoSupplyVault',
      tokenSymbol,
      amount: String(amount),
    });

    if (tokenSymbol && priceUsd != null) {
      const usdValue = (Number(amount) * Number(priceUsd)).toFixed(2);
      const msg = `[${context}] ${amount} ${tokenSymbol} ($${usdValue}) supplied to vault`;
      console.log(msg);
      logTrade(msg);
    } else {
      console.log(`[${context}] ${amount} supplied to vault`);
    }

    return depositReceipt.hash;
  } catch (error) {
    console.error(
      `[${context}] Error with last successful transaction hash:`,
      lastHash || "None"
    );
    throw error;
  }
}

// No approving shares token needed, because owner of ERC-4626 shares can always redeem
// Use `redeem` instead of `withdraw` to specify shares for maximum redeemable amount
export async function morphoRedeemVault({
  signingVaultContract,
  receiver = null,
  owner = null,
  sharesAmount = "pl",
  assetDecimals = null,
  tokenSymbol,
  priceUsd,
  estimateGas = false,
  shareDecimals = null,  // Pass from provider to avoid RPC call
  gasFetchPromise = null,
}) {
  const context = "Morpho RedeemVault";
  const signerAddress = ensureSignerAddress(signingVaultContract, context);
  const redeemOwner = owner || signerAddress;
  const redeemReceiver = receiver || signerAddress;

  console.log(`[${context}] Owner: ${redeemOwner}`);
  console.log(`[${context}] Receiver: ${redeemReceiver}`);

  let lastHash = "";

  try {
    let shares;
    if (sharesAmount === "max" || sharesAmount == null) {
      const shareBalance = await signingVaultContract.balanceOf(redeemOwner);
      shares = BigInt(shareBalance);
    } else if (typeof sharesAmount === "bigint") {
      shares = sharesAmount;
    } else if (typeof sharesAmount === "number") {
      shares = BigInt(sharesAmount);
    } else {
      shares = BigInt(sharesAmount);
    }

    if (shares === 0n) {
      throw new Error(
        `[${context}] No vault shares to redeem for ${redeemOwner}`
      );
    }

    // Use provided shareDecimals (from provider, fetched at startup) or fetch via RPC as fallback
    let resolvedShareDecimals = shareDecimals;
    if (resolvedShareDecimals == null) {
      const decimalsValue = await signingVaultContract.decimals();
      resolvedShareDecimals = Number(decimalsValue);
    }

    const formattedShares = ethers.formatUnits(shares, resolvedShareDecimals);
    const shareSource =
      sharesAmount === "max" || sharesAmount == null
        ? "full balance"
        : "custom amount";
    console.log(
      `[${context}] Redeeming ${formattedShares} shares (raw: ${shares.toString()}) using ${shareSource}`
    );

    let formattedAssets = null;
    if (assetDecimals != null) {
      try {
        const previewAssets = await signingVaultContract.previewRedeem(shares);
        formattedAssets = ethers.formatUnits(previewAssets, assetDecimals);
      console.log(
        `[${context}] previewRedeem estimates ${formattedAssets} assets returned`
      );
      } catch (err) {
        console.log(
          `[${context}] previewRedeem failed, continuing without estimate: ${err}`
        );
      }
    }

    // Determine gas limit: use fixed limit or let ethers estimate
    const gasLimit = getGasLimit('morphoRedeemVault', estimateGas);
    if (gasLimit) {
      console.log(`[${context}] Using fixed gas limit: ${gasLimit}`);
    }

    // Build transaction options with pre-fetched gas data (avoids redundant RPC calls)
    const gasFeeOverrides = await buildGasFeeOverrides(gasFetchPromise);
    const txOptions = { ...gasFeeOverrides, ...(gasLimit ? { gasLimit } : {}) };

    const redeemTx = await signingVaultContract.redeem(
      shares,
      redeemReceiver,
      redeemOwner,
      txOptions
    );
    console.log(`[${context}] Redeem transaction sent: ${redeemTx.hash}`);
    const redeemReceipt = await redeemTx.wait();
    console.log(
      `[${context}] Redeem confirmed in block: ${redeemReceipt.blockNumber}`
    );
    lastHash = redeemReceipt.hash;
    logStructured('TX_CONFIRMED', {
      txHash: redeemTx.hash,
      confirmedBlock: redeemReceipt.blockNumber,
      gasUsed: redeemReceipt.gasUsed?.toString(),
      effectiveGasPrice: redeemReceipt.effectiveGasPrice?.toString(),
      status: redeemReceipt.status,
      operation: 'morphoRedeemVault',
      tokenSymbol,
      amount: formattedAssets ?? null,
    });

    if (formattedAssets != null && tokenSymbol && priceUsd != null) {
      const usdValue = (Number(formattedAssets) * Number(priceUsd)).toFixed(2);
      const msg = `[${context}] Redeemed ${formattedAssets} ${tokenSymbol} ($${usdValue})`;
      console.log(msg);
      logTrade(msg);
    } else {
      console.log(`[${context}] Redeem complete`);
    }

    return redeemReceipt.hash;
  } catch (error) {
    console.error(
      `[${context}] Error with last successful transaction hash:`,
      lastHash || "None"
    );
    throw error;
  }
}

const normalizeAddress = (value) => value?.toLowerCase();
const formatBig = (value) => (value == null ? null : value.toString());
const toBigInt = (value) =>
  typeof value === "bigint" ? value : value == null ? null : BigInt(value);
const formatPercent = (value) =>
  value == null ? null : `${(value * 100).toFixed(2)}%`;
const formatWadPercent = (value) =>
  value == null
    ? null
    : `${(Number(formatEther(toBigInt(value))) * 100).toFixed(2)}%`;

export async function loadMorphoVaults(assetAddress, chain) {
  const context = "Morpho LoadVaults";
  const numericChainId = chainId[chain];
  if (!numericChainId) {
    throw new Error(`[${context}] Unsupported chain: ${chain}`);
  }

  const normalizedAsset = normalizeAddress(assetAddress);
  if (!normalizedAsset) {
    throw new Error(`[${context}] assetAddress must be provided`);
  }

  // Filter by asset, chainId, and totalSupply share >= 1 to avoid empty vaults
  const vaultsByAssetQuery = gql`
    query VaultsByAsset($asset: [String!], $chainIds: [Int!]) {
      vaults(
        where: { 
          assetAddress_in: $asset, 
          chainId_in: $chainIds,
          totalSupply_gte: "1",
        }
      ) {
        items {
          id
          address
          name
          symbol
          chain {
            id
            network
          }
          asset {
            address
            symbol
            decimals
            priceUsd
            oraclePriceUsd
          }
          state {
            apy
            netApy
            dailyNetApy
            weeklyNetApy
            biweeklyNetApy
            totalAssets
            totalSupply
          }
          liquidity {
            underlying
            usd
          }
        }
      }
    }
  `;

  try {
    const variables = { asset: [normalizedAsset], chainIds: [numericChainId] };
    const resp = await request(BLUE_API_URL, vaultsByAssetQuery, variables);

    if (!resp || !resp.vaults) {
      console.log(`[${context}] No vault data returned from API for asset ${assetAddress} on ${chain}`);
      return [];
    }
    const vaults = resp.vaults.items || [];

    if (!vaults.length) {
      console.log(
        `[${context}] No Morpho vaults found for asset ${assetAddress} on ${chain}`
      );
      return [];
    }

    // Filter vault to at least $200k TVL
    const MIN_TVL_USD = 200_000;
    const filteredVaults = [];

    for (const vault of vaults) {
      const vaultAddrLower = (vault.address || '').toLowerCase();
      if (MORPHO_VAULT_BLACKLIST.has(vaultAddrLower)) {
        console.log(`[${context}] Skipping blacklisted vault ${vault.symbol || vault.address}`);
        continue;
      }
      const symbol = vault.symbol || vault.address;
      const decimals = Number(vault.asset?.decimals ?? 18);
      const rawTotalAssets = vault.state?.totalAssets ?? "0";
      const priceUsd = Number(
        vault.asset?.oraclePriceUsd ??
          vault.asset?.priceUsd ??
          0
      );

      let totalAssets = null;
      try {
        totalAssets = Number(
          ethers.formatUnits(BigInt(rawTotalAssets), decimals)
        );
      } catch {
        totalAssets = null;
      }

      const totalAssetsUsd =
        Number.isFinite(totalAssets) && Number.isFinite(priceUsd)
          ? totalAssets * priceUsd
          : null;

      if (!Number.isFinite(totalAssetsUsd) || totalAssetsUsd <= MIN_TVL_USD) {
        console.log(
          `[${context}] Filtering out vault ${symbol} with total assets USD: ${
            Number.isFinite(totalAssetsUsd)
              ? totalAssetsUsd.toFixed(2)
              : "unknown"
          }`
        );
        continue;
      }

      const liquidityUsd = Number(vault.liquidity?.usd ?? 0);
      console.log(
        `[${context}] Keeping vault ${symbol} with total assets USD: ${totalAssetsUsd.toFixed(
          2
        )}, liquidity USD: ${Number.isFinite(liquidityUsd) ? liquidityUsd.toFixed(2) : 'N/A'}`
      );

      filteredVaults.push({
        id: vault.id,
        address: vault.address,
        name: vault.name,
        symbol: vault.symbol,
        chainId: vault.chain.id,
        chain: vault.chain.network,
        asset: {
          address: vault.asset.address,
          symbol: vault.asset.symbol,
          decimals: vault.asset.decimals,
          priceUsd: vault.asset.priceUsd,
          oraclePriceUsd: vault.asset.oraclePriceUsd,
        },
        state: {
          apy: vault.state.apy,
          netApy: vault.state.netApy,
          dailyNetApy: vault.state.dailyNetApy,
          weeklyNetApy: vault.state.weeklyNetApy,
          biweeklyNetApy: vault.state.biweeklyNetApy,
          totalAssets: formatBig(vault.state.totalAssets),
          totalSupply: formatBig(vault.state.totalSupply),
        },
        liquidity: vault.liquidity ?? null,
      });
    }

    return filteredVaults;
  } catch (err) {
    console.error(`[${context}] Failed to load Morpho vaults`, err);
    throw err;
  }
}

/**
 * Load Morpho Blue markets for a given collateral/loan pair
 * @param {string} collateralAddress - Collateral token address
 * @param {string} loanAddress - Loan token address
 * @param {string} chain - Chain name (e.g., 'base', 'arbitrum')
 * @returns {Promise<Array<Object>>} Array of market objects with:
 *   - id: Market unique key (hex string)
 *   - totalSupplyAssets: Total supplied assets in wei (string) - use BigInt() to convert
 *   - totalBorrowAssets: Total borrowed assets in wei (string) - use BigInt() to convert
 *   - totalSupplyShares: Total supply shares in wei (string)
 *   - totalBorrowShares: Total borrow shares in wei (string)
 *   - lltv: Liquidation LTV as percentage string (e.g., "86.0")
 *   - marketParams: Object with loanToken, collateralToken, oracle, irm, lltv
 *   - Plus price and APY fields
 *
 * @example
 * const markets = await loadMorphoPools(wstETH, WETH, 'base');
 * const market = markets[0];
 * const availableLiquidity = BigInt(market.totalSupplyAssets) - BigInt(market.totalBorrowAssets);
 */
export async function loadMorphoPools(collateralAddress, loanAddress, chain) {
  // 1) grab every whitelisted market id on this chain
  const numericChainId = chainId[chain];
  const { markets } = await apiSdk.getWhitelistedMarketIds({
    chainId: numericChainId,
  });

  if (!markets || !markets.items) {
    console.log(`[Morpho] No whitelisted markets returned from API`);
    return [];
  }
  const marketIds = markets.items.map((m) => m.uniqueKey);

  // 2) fetch metadata (symbols, decimals, prices) for a subset
  const { markets: meta } = await apiSdk.getMarketsAssets({
    chainId: numericChainId,
    marketIds,
  });

  if (!meta || !meta.items) {
    console.log(`[Morpho] No market metadata returned from API`);
    return [];
  }

  const normalizedCollateral = normalizeAddress(collateralAddress);
  const normalizedLoan = normalizeAddress(loanAddress);
  const filteredMarkets = meta.items.filter((market) => {
    // Skip markets with missing collateral asset data
    if (!market.collateralAsset || !market.collateralAsset.address) {
      return false;
    }
    if (!market.loanAsset || !market.loanAsset.address) {
      return false;
    }
    const collateral = normalizeAddress(market.collateralAsset.address);
    const loan = normalizeAddress(market.loanAsset.address);
    return collateral === normalizedCollateral && loan === normalizedLoan;
  });

  if (filteredMarkets.length === 0) {
    console.log(
      `No Morpho Blue markets found for collateral ${collateralAddress} and loan ${loanAddress}`
    );
    return [];
  }

  const marketDetailsQuery = gql`
    query MarketDetails($chainId: Int!, $marketUniqueKey: String!) {
      marketByUniqueKey(chainId: $chainId, uniqueKey: $marketUniqueKey) {
        state {
          dailyNetBorrowApy
          weeklyNetBorrowApy
          biweeklyNetBorrowApy
        }
      }
    }
  `;

  const marketsWithState = await Promise.all(
    filteredMarkets.map(async (market) => {
      const onChainMarket = await Market.fetch(
        market.uniqueKey,
        getViemClient(chain),
        {
          chainId: morphoChainIds[chain],
        }
      );

      let graphDetails = null;
      try {
        const resp = await request(BLUE_API_URL, marketDetailsQuery, {
          chainId: numericChainId,
          marketUniqueKey: market.uniqueKey,
        });
        graphDetails = resp.marketByUniqueKey;
      } catch (err) {
        console.log(
          `[Morpho] Failed to fetch GraphQL market details for ${market.uniqueKey}`
        );
      }

      const graphState = graphDetails?.state || {};

      return {
        id: market.uniqueKey,
        collateralSymbol: market.collateralAsset?.symbol,
        loanSymbol: market.loanAsset.symbol,
        collateralAddress: market.collateralAsset?.address,
        loanAddress: market.loanAsset.address,
        collateralDecimals: market.collateralAsset?.decimals,
        loanDecimals: market.loanAsset?.decimals,
        collateralPriceUsd: market.collateralAsset?.priceUsd,
        loanPriceUsd: market.loanAsset?.priceUsd,
        collateralOraclePriceUsd: market.collateralAsset?.oraclePriceUsd,
        loanOraclePriceUsd: market.loanAsset?.oraclePriceUsd,
        totalSupplyAssets: formatBig(onChainMarket.totalSupplyAssets),
        totalBorrowAssets: formatBig(onChainMarket.totalBorrowAssets),
        totalSupplyShares: formatBig(onChainMarket.totalSupplyShares),
        totalBorrowShares: formatBig(onChainMarket.totalBorrowShares),
        supplyApy: formatPercent(onChainMarket.supplyApy),
        borrowApy: formatPercent(onChainMarket.borrowApy),
        lltv: formatWadPercent(onChainMarket.params.lltv),
        dailyNetBorrowApy: graphState.dailyNetBorrowApy,
        weeklyNetBorrowApy: graphState.weeklyNetBorrowApy,
        biweeklyNetBorrowApy: graphState.biweeklyNetBorrowApy,
        marketParams: {
          loanToken: onChainMarket.params.loanToken,
          collateralToken: onChainMarket.params.collateralToken,
          oracle: onChainMarket.params.oracle,
          irm: onChainMarket.params.irm,
          lltv: formatBig(onChainMarket.params.lltv),
        },
      };
    })
  );

  return marketsWithState;
}

/**
 * Load a single Morpho market by its unique key (faster than loadMorphoPools which fetches all)
 * @param {string} marketUniqueKey - The market's unique key (hex string)
 * @param {string} chain - Chain name (e.g., 'base', 'arbitrum')
 * @returns {Promise<Object>} Market data with same structure as loadMorphoPools items:
 *   - totalSupplyAssets/totalBorrowAssets: in wei (string) - use BigInt() to convert
 *   - See loadMorphoPools for full field list
 */
export async function loadMorphoMarketById(marketUniqueKey, chain) {
  const numericChainId = chainId[chain];
  if (!numericChainId) {
    throw new Error(`[Morpho] Unsupported chain: ${chain}`);
  }

  // Fetch metadata via API SDK (single market)
  const { markets: meta } = await apiSdk.getMarketsAssets({
    chainId: numericChainId,
    marketIds: [marketUniqueKey],
  });

  const market = meta.items?.[0];
  if (!market) {
    throw new Error(`[Morpho] Market not found: ${marketUniqueKey}`);
  }

  // Fetch on-chain data
  const onChainMarket = await Market.fetch(
    marketUniqueKey,
    getViemClient(chain),
    { chainId: morphoChainIds[chain] }
  );

  // Fetch APY details via GraphQL
  const marketDetailsQuery = gql`
    query MarketDetails($chainId: Int!, $marketUniqueKey: String!) {
      marketByUniqueKey(chainId: $chainId, uniqueKey: $marketUniqueKey) {
        state {
          dailyNetBorrowApy
          weeklyNetBorrowApy
          biweeklyNetBorrowApy
        }
      }
    }
  `;

  let graphState = {};
  try {
    const resp = await request(BLUE_API_URL, marketDetailsQuery, {
      chainId: numericChainId,
      marketUniqueKey,
    });
    graphState = resp.marketByUniqueKey?.state || {};
  } catch (err) {
    console.log(`[Morpho] Failed to fetch GraphQL market details for ${marketUniqueKey}`);
  }

  return {
    id: market.uniqueKey,
    collateralSymbol: market.collateralAsset?.symbol,
    loanSymbol: market.loanAsset.symbol,
    collateralAddress: market.collateralAsset?.address,
    loanAddress: market.loanAsset.address,
    collateralDecimals: market.collateralAsset?.decimals,
    loanDecimals: market.loanAsset?.decimals,
    collateralPriceUsd: market.collateralAsset?.priceUsd,
    loanPriceUsd: market.loanAsset?.priceUsd,
    collateralOraclePriceUsd: market.collateralAsset?.oraclePriceUsd,
    loanOraclePriceUsd: market.loanAsset?.oraclePriceUsd,
    totalSupplyAssets: formatBig(onChainMarket.totalSupplyAssets),
    totalBorrowAssets: formatBig(onChainMarket.totalBorrowAssets),
    totalSupplyShares: formatBig(onChainMarket.totalSupplyShares),
    totalBorrowShares: formatBig(onChainMarket.totalBorrowShares),
    supplyApy: formatPercent(onChainMarket.supplyApy),
    borrowApy: formatPercent(onChainMarket.borrowApy),
    lltv: formatWadPercent(onChainMarket.params.lltv),
    dailyNetBorrowApy: graphState.dailyNetBorrowApy,
    weeklyNetBorrowApy: graphState.weeklyNetBorrowApy,
    biweeklyNetBorrowApy: graphState.biweeklyNetBorrowApy,
    marketParams: {
      loanToken: onChainMarket.params.loanToken,
      collateralToken: onChainMarket.params.collateralToken,
      oracle: onChainMarket.params.oracle,
      irm: onChainMarket.params.irm,
      lltv: formatBig(onChainMarket.params.lltv),
    },
  };
}

/**
 * Load a single Morpho vault by its address (faster than loadMorphoVaults which fetches all)
 * @param {string} vaultAddress - The vault's address
 * @param {string} chain - Chain name
 * @returns {Promise<Object>} Vault data needed for provider creation
 */
export async function loadMorphoVaultById(vaultAddress, chain) {
  const numericChainId = chainId[chain];
  if (!numericChainId) {
    throw new Error(`[Morpho] Unsupported chain: ${chain}`);
  }

  const normalizedAddress = normalizeAddress(vaultAddress);

  const vaultQuery = gql`
    query VaultById($address: String!, $chainId: Int!) {
      vaultByAddress(address: $address, chainId: $chainId) {
        id
        address
        name
        symbol
        chain {
          id
          network
        }
        asset {
          id
          address
          symbol
          decimals
          priceUsd
        }
        state {
          id
          totalAssets
          totalSupply
          apy
          fee
          curator
          owner
          guardian
          pendingOwner
          pendingGuardian
          pendingTimelock
          timelock
          skimRecipient
        }
        liquidity {
          underlying
          usd
        }
      }
    }
  `;

  const resp = await request(BLUE_API_URL, vaultQuery, {
    address: normalizedAddress,
    chainId: numericChainId,
  });

  const vault = resp.vaultByAddress;
  if (!vault) {
    throw new Error(`[Morpho] Vault not found: ${vaultAddress}`);
  }

  return vault;
}

