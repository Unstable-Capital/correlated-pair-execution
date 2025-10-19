import { WalletBalanceError, AaveQueryError } from '../errors.js';
import { ethers } from 'ethers';
import { scheduleRpc } from './rateLimiter.js';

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
      token1Symbol: tokenContracts.token1Symbol,
      token2Symbol: tokenContracts.token2Symbol,
      token1Decimals: Number(tokenContracts.token1Decimals),
      token2Decimals: Number(tokenContracts.token2Decimals),

      // Wallet balances (human-readable strings)
      token1Balance: '0',
      token2Balance: '0',

      // Aave positions (defaults)
      token1ATokenBalance: '0',
      token2ATokenBalance: '0',
      token1VariableDebt: '0',
      token2VariableDebt: '0',

      // Oracle prices (USD, as strings)
      token1UsdPrice: '0',
      token2UsdPrice: '0',

      // Contract addresses for reference
      token1Address: tokenContracts.token1.target,
      token2Address: tokenContracts.token2.target
    };

    // 1) Wallet balances
    try {
      const [balance1, balance2] = await Promise.all([
        scheduleRpc(() => tokenContracts.token1.balanceOf(userAddress)),
        scheduleRpc(() => tokenContracts.token2.balanceOf(userAddress))
      ]);
      result.token1Balance = ethers.formatUnits(balance1, result.token1Decimals);
      result.token2Balance = ethers.formatUnits(balance2, result.token2Decimals);
    } catch (err) {
      throw new WalletBalanceError('[Position Check] Failed to fetch wallet balances', {
        cause: err,
        details: { userAddress, token1Address: result.token1Address, token2Address: result.token2Address }
      });
    }

    // 2) Aave data
    try {
      const [token1ReserveData, token2ReserveData, token1Price, token2Price] = await Promise.all([
        scheduleRpc(() => aaveContracts.contracts.dataProvider.getUserReserveData(result.token1Address, userAddress)),
        scheduleRpc(() => aaveContracts.contracts.dataProvider.getUserReserveData(result.token2Address, userAddress)),
        scheduleRpc(() => aaveContracts.contracts.oracle.getAssetPrice(result.token1Address)),
        scheduleRpc(() => aaveContracts.contracts.oracle.getAssetPrice(result.token2Address))
      ]);

      result.token1ATokenBalance = ethers.formatUnits(token1ReserveData.currentATokenBalance, result.token1Decimals);
      result.token2ATokenBalance = ethers.formatUnits(token2ReserveData.currentATokenBalance, result.token2Decimals);
      result.token1VariableDebt = ethers.formatUnits(token1ReserveData.currentVariableDebt, result.token1Decimals);
      result.token2VariableDebt = ethers.formatUnits(token2ReserveData.currentVariableDebt, result.token2Decimals);
      result.token1UsdPrice = ethers.formatUnits(token1Price, 8);
      result.token2UsdPrice = ethers.formatUnits(token2Price, 8);

      console.log(`[Position Check] ${result.token1Symbol} wallet: ${result.token1Balance}, aToken: ${result.token1ATokenBalance}, debt: ${result.token1VariableDebt}, price: $${result.token1UsdPrice}`);
      console.log(`[Position Check] ${result.token2Symbol} wallet: ${result.token2Balance}, aToken: ${result.token2ATokenBalance}, debt: ${result.token2VariableDebt}, price: $${result.token2UsdPrice}`);
    } catch (err) {
      throw new AaveQueryError('[Position Check] Failed to fetch Aave data', {
        cause: err,
        details: { userAddress, token1Address: result.token1Address, token2Address: result.token2Address }
      });
    }

    return result;
  } catch (error) {
    console.error('[Position Check] Error checking position');
    throw error;
  }
}
