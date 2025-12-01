import { WalletBalanceError } from '../errors.js';
import { ethers, JsonRpcProvider, Wallet } from 'ethers';
import { rpcUrl } from '../config/rpcConfig.js';
import { logTrade } from './logger.js';
import { parseWalletsFromEnv } from './wallets.js';

export async function checkWalletPosition({ tokenContracts, userAddress }) {
  const result = {
    // Basic token info (from cached metadata)
    token0Symbol: tokenContracts.token0Symbol,
    token1Symbol: tokenContracts.token1Symbol,
    token0Decimals: Number(tokenContracts.token0Decimals),
    token1Decimals: Number(tokenContracts.token1Decimals),

    // Wallet balances (human-readable strings)
    token0WalletBalance: "0",
    token1WalletBalance: "0",

    // Contract addresses for reference
    token0Address: tokenContracts.token0.target,
    token1Address: tokenContracts.token1.target,
  };

  try {
    const balance1 = await tokenContracts.token0.balanceOf(userAddress);
    const balance2 = await tokenContracts.token1.balanceOf(userAddress);
    result.token0WalletBalance = ethers.formatUnits(balance1, result.token0Decimals);
    result.token1WalletBalance = ethers.formatUnits(balance2, result.token1Decimals);
    return result;
  } catch (err) {
    throw new WalletBalanceError("[Position Check] Failed to fetch wallet balances", {
      cause: err,
      details: {
        userAddress,
        token0Address: result.token0Address,
        token1Address: result.token1Address,
      },
    });
  }
}

/**
 * Check current position by querying token balances including lending positions and oracle prices
 * @param {Object} params
 * @param {Object} params.tokenContracts - Object containing token contracts and metadata
 * @param {string} params.userAddress - User address to check
 * @param {Object} params.lendingProviderManager - Lending provider instance and metadata
 * @returns {Promise<Object>} Position data with balances, Aave data, and oracle prices
 */
export async function checkPosition({ tokenContracts, userAddress, lendingProviderManager }) {
  try {
    const result = await checkWalletPosition({ tokenContracts, userAddress });

    const protocolData = await lendingProviderManager.checkProtocolPosition({
      tokenContracts,
      userAddress,
    });
    result.protocolPositionById = protocolData.positionsByProviderId;

    const token0Totals = {
      wallet: Number(result.token0WalletBalance),
      collateral: Number(protocolData.token0.totalCollateral ?? 0),
      debt: Number(protocolData.token0.totalDebt ?? 0),
      asset: Number(protocolData.token0.totalAsset ?? 0),
    };
    const token1Totals = {
      wallet: Number(result.token1WalletBalance),
      collateral: Number(protocolData.token1.totalCollateral ?? 0),
      debt: Number(protocolData.token1.totalDebt ?? 0),
      asset: Number(protocolData.token1.totalAsset ?? 0),
    };

    result.token0CollateralBalance = (protocolData.token0.totalCollateral ?? 0).toString();
    result.token1CollateralBalance = (protocolData.token1.totalCollateral ?? 0).toString();
    result.token0DebtBalance = (protocolData.token0.totalDebt ?? 0).toString();
    result.token1DebtBalance = (protocolData.token1.totalDebt ?? 0).toString();
    result.token0AssetBalance = (protocolData.token0.totalAsset ?? 0).toString();
    result.token1AssetBalance = (protocolData.token1.totalAsset ?? 0).toString();
    result.token0UsdPrice = protocolData.token0.usdPrice?.toString() || "0";
    result.token1UsdPrice = protocolData.token1.usdPrice?.toString() || "0";

    const net0 = token0Totals.wallet + token0Totals.collateral + token0Totals.asset - token0Totals.debt;
    const net1 = token1Totals.wallet + token1Totals.collateral + token1Totals.asset - token1Totals.debt;
    result.token0NetBalance = net0;
    result.token1NetBalance = net1;
    const p0 = Number(result.token0UsdPrice) || 0;
    const p1 = Number(result.token1UsdPrice) || 0;
    result.token0UsdNetBalance = net0 * p0;
    result.token1UsdNetBalance = net1 * p1;
    
    const msg1 = `[Position Check] ${result.token0Symbol} NET: ${net0.toFixed(6)} ($${result.token0UsdNetBalance.toFixed(
      2
    )}) | wallet: ${result.token0WalletBalance} | collateral: ${result.token0CollateralBalance} | asset: ${result.token0AssetBalance} | debt: ${result.token0DebtBalance}`;
    logTrade(msg1);
    console.log(msg1);

    const msg2 = `[Position Check] ${result.token1Symbol} NET: ${net1.toFixed(6)} ($${result.token1UsdNetBalance.toFixed(
      2
    )}) | wallet: ${result.token1WalletBalance} | collateral: ${result.token1CollateralBalance} | asset: ${result.token1AssetBalance} | debt: ${result.token1DebtBalance}`;
    logTrade(msg2);
    console.log(msg2);
    result.tokenTotalUsdNetBalance = {
      token0: result.token0UsdNetBalance,
      token1: result.token1UsdNetBalance,
    };

    return result;
  } catch (error) {
    console.error('[Position Check] Error checking position');
    throw error;
  }
}

export function buildSigningWallet(chain, walletIndex) {
  const rpc = rpcUrl[chain];
  if (!rpc) {
    throw new Error(`[Swap] Missing RPC URL for chain ${chain}`);
  }
  const wallets = parseWalletsFromEnv(walletIndex + 1);
  const provider = new JsonRpcProvider(rpc);
  return new Wallet(wallets[walletIndex].sk, provider);
}

export function buildProvider(chain) {
  const rpc = rpcUrl[chain];
  if (!rpc) {
    throw new Error(`[Swap] Missing RPC URL for chain ${chain}`);
  }
  return new JsonRpcProvider(rpc);
}
