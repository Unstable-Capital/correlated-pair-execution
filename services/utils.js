import { WalletBalanceError, AaveQueryError } from '../errors.js';
import { ethers, JsonRpcProvider, Wallet } from 'ethers';
import { rpcUrl } from '../config/rpcConfig.js';
import { logTrade } from './logger.js';
import { parseWalletsFromEnv } from './wallets.js';

/**
 * Check current position by querying token balances including Aave positions and oracle prices
 * @param {Object} tokenContracts - Object containing token contracts and metadata
 * @param {string} userAddress - User address to check
 * @param {Object} aaveContracts - Pre-initialized Aave contracts
 * @returns {Object} Position data with balances, Aave data, and oracle prices
 */
export async function checkPosition(tokenContracts, userAddress, aaveContracts) {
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
      token0ATokenBalance: '0',
      token1ATokenBalance: '0',
      token0VariableDebt: '0',
      token1VariableDebt: '0',

      // Oracle prices (USD, as strings)
      token0UsdPrice: '0',
      token1UsdPrice: '0',

      // Contract addresses for reference
      token0Address: tokenContracts.token0.target,
      token1Address: tokenContracts.token1.target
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

    // 2) Aave data
    try {
      const token0ReserveData = await aaveContracts.contracts.dataProvider.getUserReserveData(result.token0Address, userAddress);
      const token1ReserveData = await aaveContracts.contracts.dataProvider.getUserReserveData(result.token1Address, userAddress);
      const token0Price = await aaveContracts.contracts.oracle.getAssetPrice(result.token0Address);
      const token1Price = await aaveContracts.contracts.oracle.getAssetPrice(result.token1Address);

      result.token0ATokenBalance = ethers.formatUnits(token0ReserveData.currentATokenBalance, result.token0Decimals);
      result.token1ATokenBalance = ethers.formatUnits(token1ReserveData.currentATokenBalance, result.token1Decimals);
      result.token0VariableDebt = ethers.formatUnits(token0ReserveData.currentVariableDebt, result.token0Decimals);
      result.token1VariableDebt = ethers.formatUnits(token1ReserveData.currentVariableDebt, result.token1Decimals);
      result.token0UsdPrice = ethers.formatUnits(token0Price, 8);
      result.token1UsdPrice = ethers.formatUnits(token1Price, 8);

      // Compute USD breakdowns and net for pretty logging (use numbers for math, keep strings for display)
      const p1 = Number(result.token0UsdPrice);
      const w1 = Number(result.token0Balance);
      const a1 = Number(result.token0ATokenBalance);
      const d1 = Number(result.token0VariableDebt);
      const net1 = w1 + a1 - d1;
      const w1Usd = (w1 * p1).toFixed(2);
      const a1Usd = (a1 * p1).toFixed(2);
      const d1Usd = (d1 * p1).toFixed(2);
      const net1Usd = (net1 * p1).toFixed(2);
      const price1Usd = p1.toFixed(2);

      const msg1 = `[Position Check] ${result.token0Symbol} NET: ${net1.toFixed(6)} ($${net1Usd}) | wallet: ${result.token0Balance} ($${w1Usd}), aToken: ${result.token0ATokenBalance} ($${a1Usd}), debt: ${result.token0VariableDebt} ($${d1Usd}), price: $${price1Usd}`;
      logTrade(msg1);
      console.log(msg1);

      const p2 = Number(result.token1UsdPrice);
      const w2 = Number(result.token1Balance);
      const a2 = Number(result.token1ATokenBalance);
      const d2 = Number(result.token1VariableDebt);
      const net2 = w2 + a2 - d2;
      const w2Usd = (w2 * p2).toFixed(2);
      const a2Usd = (a2 * p2).toFixed(2);
      const d2Usd = (d2 * p2).toFixed(2);
      const net2Usd = (net2 * p2).toFixed(2);
      const price2Usd = p2.toFixed(2);

      const msg2 = `[Position Check] ${result.token1Symbol} NET: ${net2.toFixed(6)} ($${net2Usd}) | wallet: ${result.token1Balance} ($${w2Usd}), aToken: ${result.token1ATokenBalance} ($${a2Usd}), debt: ${result.token1VariableDebt} ($${d2Usd}), price: $${price2Usd}`;
      logTrade(msg2);
      console.log(msg2);
    } catch (err) {
      throw new AaveQueryError('[Position Check] Failed to fetch Aave data', {
        cause: err,
        details: { userAddress, token0Address: result.token0Address, token1Address: result.token1Address }
      });
    }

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
