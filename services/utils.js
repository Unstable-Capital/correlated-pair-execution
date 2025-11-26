import { WalletBalanceError } from '../errors.js';
import { ethers, JsonRpcProvider, Wallet } from 'ethers';
import { rpcUrl } from '../config/rpcConfig.js';
import { logTrade } from './logger.js';
import { parseWalletsFromEnv } from './wallets.js';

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
    // Initialize result object upfront to allow incremental population
    const result = {
      // Basic token info (from cached metadata)
      token0Symbol: tokenContracts.token0Symbol,
      token1Symbol: tokenContracts.token1Symbol,
      token0Decimals: Number(tokenContracts.token0Decimals),
      token1Decimals: Number(tokenContracts.token1Decimals),

      // Wallet balances (human-readable strings)
      token0Balance: '0',
      token1Balance: '0',

      // Aave positions (defaults)
      token0CollateralBalance: '0',
      token1CollateralBalance: '0',
      token0DebtBalance: '0',
      token1DebtBalance: '0',

      // Net balances
      token0NetBalance: '0',
      token1NetBalance: '0',

      // Oracle prices (USD, as strings)
      token0UsdPrice: '0',
      token1UsdPrice: '0',

      // Usd net balances
      token0UsdNetBalance: '0',
      token1UsdNetBalance: '0',

      // Contract addresses for reference
      token0Address: tokenContracts.token0.target,
      token1Address: tokenContracts.token1.target,

      // Provider info
      activeLendingProviderId: lendingProviderManager.activeMarketId,
    };

    // 1) Wallet balances
    try {
      const balance1 = await tokenContracts.token0.balanceOf(userAddress);
      const balance2 = await tokenContracts.token1.balanceOf(userAddress);
      result.token0Balance = ethers.formatUnits(balance1, result.token0Decimals);
      result.token1Balance = ethers.formatUnits(balance2, result.token1Decimals);
    } catch (err) {
      throw new WalletBalanceError('[Position Check] Failed to fetch wallet balances', {
        cause: err,
        details: { userAddress, token0Address: result.token0Address, token1Address: result.token1Address }
      });
    }

    // 2) Lending provider data
    const providerResult = await lendingProviderManager.checkProtocolPosition({
      tokenContracts,
      userAddress,
    });
    const providerPosition = providerResult.position;

    result.token0CollateralBalance = providerPosition.token0.collateralBalance;
    result.token1CollateralBalance = providerPosition.token1.collateralBalance;
    result.token0DebtBalance = providerPosition.token0.debtBalance;
    result.token1DebtBalance = providerPosition.token1.debtBalance;
    result.token0UsdPrice = providerPosition.token0.usdPrice;
    result.token1UsdPrice = providerPosition.token1.usdPrice;

    // Compute USD breakdowns and net for pretty logging (use numbers for math, keep strings for display)
    const p1 = Number(result.token0UsdPrice);
    const w1 = Number(result.token0Balance);
    const a1 = Number(result.token0CollateralBalance);
    const d1 = Number(result.token0DebtBalance);
    const net1 = w1 + a1 - d1;
    const w1Usd = (w1 * p1).toFixed(2);
    const a1Usd = (a1 * p1).toFixed(2);
    const d1Usd = (d1 * p1).toFixed(2);
    const net1Usd = net1 * p1;
    const price1Usd = p1.toFixed(2);

    const msg1 = `[Position Check] ${result.token0Symbol} NET: ${net1.toFixed(6)} ($${net1Usd.toFixed(2)}) | wallet: ${result.token0Balance} ($${w1Usd}), collateral: ${result.token0CollateralBalance} ($${a1Usd}), debt: ${result.token0DebtBalance} ($${d1Usd}), price: $${price1Usd}`;
    logTrade(msg1);
    console.log(msg1);

    const p2 = Number(result.token1UsdPrice);
    const w2 = Number(result.token1Balance);
    const a2 = Number(result.token1CollateralBalance);
    const d2 = Number(result.token1DebtBalance);
    const net2 = w2 + a2 - d2;
    const w2Usd = (w2 * p2).toFixed(2);
    const a2Usd = (a2 * p2).toFixed(2);
    const d2Usd = (d2 * p2).toFixed(2);
    const net2Usd = net2 * p2;
    const price2Usd = p2.toFixed(2);

    const msg2 = `[Position Check] ${result.token1Symbol} NET: ${net2.toFixed(6)} ($${net2Usd.toFixed(2)}) | wallet: ${result.token1Balance} ($${w2Usd}), collateral: ${result.token1CollateralBalance} ($${a2Usd}), debt: ${result.token1DebtBalance} ($${d2Usd}), price: $${price2Usd}`;
    logTrade(msg2);
    console.log(msg2);

    result.token0NetBalance = net1;
    result.token1NetBalance = net2;
    result.token0UsdNetBalance = net1Usd;
    result.token1UsdNetBalance = net2Usd;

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
