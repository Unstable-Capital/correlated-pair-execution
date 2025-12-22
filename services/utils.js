import { WalletBalanceError } from '../errors.js';
import { ethers, JsonRpcProvider, Wallet } from 'ethers';
import { rpcUrl } from '../config/rpcConfig.js';
import { logTrade } from './logger.js';
import { parseWalletsFromEnv } from './wallets.js';
import { LendingProviderManager } from '../leverage/providers.js';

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
 * @param {LendingProviderManager} params.lendingProviderManager - Lending provider instance and metadata
 * @returns {Promise<{
 *   token0: {
 *     symbol: string,
 *     decimals: number,
 *     address: string,
 *     wallet: number,
 *     collateral: number,
 *     debt: number,
 *     asset: number,
 *     net: number,
 *     usdNet: number,
 *     earningPosition: {
 *       token0: { usdPrice: string, collateral: string, debt: string, asset: string, net: string, usdNet: string },
 *     },
 *     lendingPosition: {
 *       token0: { usdPrice: string, collateral: string, debt: string, asset: string, net: string, usdNet: string },
 *       token1: { usdPrice: string, collateral: string, debt: string, asset: string, net: string, usdNet: string }
 *     },
 *   },
 *   token1: {
 *     symbol: string,
 *     decimals: number,
 *     address: string,
 *     wallet: number,
 *     collateral: number,
 *     debt: number,
 *     asset: number,
 *     net: number,
 *     usdNet: number,
 *     earningPosition: {
 *       token1: { usdPrice: string, collateral: string, debt: string, asset: string, net: string, usdNet: string }
 *     },
 *     lendingPosition: {
 *       token0: { usdPrice: string, collateral: string, debt: string, asset: string, net: string, usdNet: string },
 *       token1: { usdPrice: string, collateral: string, debt: string, asset: string, net: string, usdNet: string }
 *     },
 *   },
 * }>} Position data with balances, provider snapshots, and USD valuations.
 */
export async function checkPosition({ tokenContracts, userAddress, lendingProviderManager }) {
  try {
    // LendingProviderManager should already selected the best markets at this point,
    // so this function should be called with 4 and only 4 active providers.
    if (!lendingProviderManager.bestMarkets?.bestLending?.token0?.id ||
        !lendingProviderManager.bestMarkets?.bestLending?.token1?.id ||
        !lendingProviderManager.bestMarkets?.bestEarning?.token0?.id ||
        !lendingProviderManager.bestMarkets?.bestEarning?.token1?.id
    ) {
      throw new Error('[Position Check] missing at least one of four active markets in LendingProviderManager');
    }

    const position = await checkWalletPosition({ tokenContracts, userAddress });

    // Use checkProtocolPositionOnchain for execution-time position checks.
    // This uses direct contract calls instead of the Morpho indexer (which has delay).
    // Aave prices are fetched first from on-chain oracle, then passed to Morpho providers.
    await lendingProviderManager.checkProtocolPositionOnchain({
      tokenContracts,
      userAddress,
    });

    // Aggregate provider and wallet positions
    // Position by provider is stored in the `lendingProviderManager.providerMap`
    const total = lendingProviderManager.totalPosition;

    // Validate totalPosition has required structure
    if (!total || !total.token0 || !total.token1) {
      throw new Error('[Position Check] Invalid totalPosition structure from LendingProviderManager');
    }

    position.token0.collateral = Number(total.token0.collateral);
    position.token0.debt = Number(total.token0.debt);
    position.token0.asset = Number(total.token0.asset);
    position.token0.net = position.token0.wallet + position.token0.collateral + position.token0.asset - position.token0.debt;
    position.token0.usdPrice = Number(total.token0.usdPrice);
    // `usdNet` contains:
    // 1. protocol balance aggregated using different oracle prices of each provider
    // 2. wallet balance converted to USD using the first active provider's oracle price (not ideal but acceptable for wallet balance)
    position.token0.usdNet = Number(total.token0.usdNet) + position.token0.wallet * Number(total.token0.usdPrice);

    position.token1.collateral = Number(total.token1.collateral);
    position.token1.debt = Number(total.token1.debt);
    position.token1.asset = Number(total.token1.asset);
    position.token1.net = position.token1.wallet + position.token1.collateral + position.token1.asset - position.token1.debt;
    position.token1.usdPrice = Number(total.token1.usdPrice);
    position.token1.usdNet = Number(total.token1.usdNet) + position.token1.wallet * Number(total.token1.usdPrice);
    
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
