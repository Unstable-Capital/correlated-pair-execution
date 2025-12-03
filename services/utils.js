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

    // Do not use `protocolData.token[01].usdPrice` for calculating protocol balances, 
    // because it's obtained from the first active provider's price, 
    // which is only used at program start to estimate user total USD net balance, 
    // and isn't suitable for our purpose of calculating protocol balance in `checkPosition`, when the program is already running.
    const protocolData = await lendingProviderManager.checkProtocolPosition({
      tokenContracts,
      userAddress,
    });
    result.protocolPositionById = protocolData.positionsByProviderId;

    const token0Totals = {
      wallet: Number(result.token0WalletBalance),
      collateral: Number(protocolData.total.token0.collateral),
      debt: Number(protocolData.total.token0.debt),
      asset: Number(protocolData.total.token0.asset),
      net: 0,
      usdNet: 0,
    };
    const token1Totals = {
      wallet: Number(result.token1WalletBalance),
      collateral: Number(protocolData.total.token1.collateral),
      debt: Number(protocolData.total.token1.debt),
      asset: Number(protocolData.total.token1.asset),
      net: 0,
      usdNet: 0,
    };

    token0Totals.net = token0Totals.wallet + token0Totals.collateral + token0Totals.asset - token0Totals.debt;
    token1Totals.net = token1Totals.wallet + token1Totals.collateral + token1Totals.asset - token1Totals.debt;

    // `netUsd` contains:
    // 1. protocol balance aggregated using different oracle prices of each provider
    // 2. wallet balance converted to USD using the first active provider's oracle price (not ideal but acceptable for wallet balance)
    token0Totals.usdNet = Number(protocolData.total.token0.usdNet) + token0Totals.wallet * Number(protocolData.total.token0.usdPrice);
    token1Totals.usdNet = Number(protocolData.total.token1.usdNet) + token1Totals.wallet * Number(protocolData.total.token1.usdPrice);
    
    const msg1 = `[Position Check] ${result.token0Symbol} NET: ${token0Totals.net.toFixed(6)} ($${token0Totals.usdNet.toFixed(
      2
    )}) | wallet: ${token0Totals.wallet} | collateral: ${token0Totals.collateral} | asset: ${token0Totals.asset} | debt: ${token0Totals.debt}`;
    logTrade(msg1);
    console.log(msg1);

    const msg2 = `[Position Check] ${result.token1Symbol} NET: ${token1Totals.net.toFixed(6)} ($${token1Totals.usdNet.toFixed(
      2
    )}) | wallet: ${token1Totals.wallet} | collateral: ${token1Totals.collateral} | asset: ${token1Totals.asset} | debt: ${token1Totals.debt}`;
    logTrade(msg2);
    console.log(msg2);

    result.token0Totals = token0Totals;
    result.token1Totals = token1Totals;

    // Result layout:
    // {
    //   token0Symbol,
    //   token1Symbol,
    //   token0Decimals,
    //   token1Decimals,
    //   token0WalletBalance,
    //   token1WalletBalance,
    //   token0Address,
    //   token1Address,
    //   protocolPositionById: {
    //     [activeProviderId]: {
    //       token0: { usdPrice, collateral, debt, asset, net, usdNet },
    //       token1: { usdPrice, collateral, debt, asset, net, usdNet },
    //     },
    //     ...
    //   },
    //   token0Totals: { wallet, collateral, debt, asset, net, usdNet },
    //   token1Totals: { wallet, collateral, debt, asset, net, usdNet },
    // }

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
