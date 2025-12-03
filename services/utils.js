import { WalletBalanceError } from '../errors.js';
import { ethers, JsonRpcProvider, Wallet } from 'ethers';
import { rpcUrl } from '../config/rpcConfig.js';
import { logTrade } from './logger.js';
import { parseWalletsFromEnv } from './wallets.js';

export async function checkWalletPosition({ tokenContracts, userAddress }) {
  const result = {
    token0: {
      symbol: tokenContracts.token0Symbol,
      decimals: Number(tokenContracts.token0Decimals),
      address: tokenContracts.token0.target,
      wallet: "0",
    }, 
    token1: {
      symbol: tokenContracts.token1Symbol,
      decimals: Number(tokenContracts.token1Decimals),
      address: tokenContracts.token1.target,
      wallet: "0",
    },
  };

  try {
    const balance1 = await tokenContracts.token0.balanceOf(userAddress);
    const balance2 = await tokenContracts.token1.balanceOf(userAddress);
    result.token0.wallet = Number(ethers.formatUnits(balance1, result.token0.decimals));
    result.token1.wallet = Number(ethers.formatUnits(balance2, result.token1.decimals));
    return result;
  } catch (err) {
    throw new WalletBalanceError("[Position Check] Failed to fetch wallet balances", {
      cause: err,
      details: {
        userAddress,
        token0Address: result.token0.address,
        token1Address: result.token1.address,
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
    const position = await checkWalletPosition({ tokenContracts, userAddress });

    // Do not use `protocolData.token[01].usdPrice` for calculating protocol balances, 
    // because it's obtained from the first active provider's price, 
    // which is only used at program start to estimate user total USD net balance, 
    // and isn't suitable for our purpose of calculating protocol balance in `checkPosition`, when the program is already running.
    const protocolData = await lendingProviderManager.checkProtocolPosition({
      tokenContracts,
      userAddress,
    });
    position.protocolPositionById = protocolData.positionsByProviderId;

    position.token0.collateral = Number(protocolData.total.token0.collateral);
    position.token0.debt = Number(protocolData.total.token0.debt);
    position.token0.asset = Number(protocolData.total.token0.asset);
    position.token0.net = position.token0.wallet + position.token0.collateral + position.token0.asset - position.token0.debt;
    // `usdNet` contains:
    // 1. protocol balance aggregated using different oracle prices of each provider
    // 2. wallet balance converted to USD using the first active provider's oracle price (not ideal but acceptable for wallet balance)
    position.token0.usdNet = Number(protocolData.total.token0.usdNet) + position.token0.wallet * Number(protocolData.total.token0.usdPrice);

    position.token1.collateral = Number(protocolData.total.token1.collateral);
    position.token1.debt = Number(protocolData.total.token1.debt);
    position.token1.asset = Number(protocolData.total.token1.asset);
    position.token1.net = position.token1.wallet + position.token1.collateral + position.token1.asset - position.token1.debt;
    position.token1.usdNet = Number(protocolData.total.token1.usdNet) + position.token1.wallet * Number(protocolData.total.token1.usdPrice);
    
    const msg1 = `[Position Check] ${position.token0.symbol} NET: ${position.token0.net.toFixed(6)} ($${position.token0.usdNet.toFixed(
      2
    )}) | wallet: ${position.token0.wallet} | collateral: ${position.token0.collateral} | asset: ${position.token0.asset} | debt: ${position.token0.debt}`;
    logTrade(msg1);
    console.log(msg1);

    const msg2 = `[Position Check] ${position.token1.symbol} NET: ${position.token1.net.toFixed(6)} ($${position.token1.usdNet.toFixed(
      2
    )}) | wallet: ${position.token1.wallet} | collateral: ${position.token1.collateral} | asset: ${position.token1.asset} | debt: ${position.token1.debt}`;
    logTrade(msg2);
    console.log(msg2);

    // position layout:
    // {
    //   token0: {
    //     symbol,
    //     decimals,
    //     address,
    //     wallet,
    //     collateral,
    //     debt,
    //     asset,
    //     net,
    //     usdNet
    //   },
    //   token1: {
    //     symbol,
    //     decimals,
    //     address,
    //     wallet,
    //     collateral,
    //     debt,
    //     asset,
    //     net,
    //     usdNet
    //   },
    //   protocolPositionById: {
    //     [activeProviderId]: {
    //       token0: { usdPrice, collateral, debt, asset, net, usdNet },
    //       token1: { usdPrice, collateral, debt, asset, net, usdNet },
    //     },
    //     ...
    //   }
    // }

    return position;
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
