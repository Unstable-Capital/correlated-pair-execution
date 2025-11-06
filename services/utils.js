import { WalletBalanceError, AaveQueryError } from '../errors.js';
import { ethers } from 'ethers';
import { tradingLog } from './logger.js';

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
      const balance1 = await tokenContracts.token1.balanceOf(userAddress);
      const balance2 = await tokenContracts.token2.balanceOf(userAddress);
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
      const token1ReserveData = await aaveContracts.contracts.dataProvider.getUserReserveData(result.token1Address, userAddress);
      const token2ReserveData = await aaveContracts.contracts.dataProvider.getUserReserveData(result.token2Address, userAddress);
      const token1Price = await aaveContracts.contracts.oracle.getAssetPrice(result.token1Address);
      const token2Price = await aaveContracts.contracts.oracle.getAssetPrice(result.token2Address);

      result.token1ATokenBalance = ethers.formatUnits(token1ReserveData.currentATokenBalance, result.token1Decimals);
      result.token2ATokenBalance = ethers.formatUnits(token2ReserveData.currentATokenBalance, result.token2Decimals);
      result.token1VariableDebt = ethers.formatUnits(token1ReserveData.currentVariableDebt, result.token1Decimals);
      result.token2VariableDebt = ethers.formatUnits(token2ReserveData.currentVariableDebt, result.token2Decimals);
      result.token1UsdPrice = ethers.formatUnits(token1Price, 8);
      result.token2UsdPrice = ethers.formatUnits(token2Price, 8);

      // Compute USD breakdowns and net for pretty logging (use numbers for math, keep strings for display)
      const p1 = Number(result.token1UsdPrice);
      const w1 = Number(result.token1Balance);
      const a1 = Number(result.token1ATokenBalance);
      const d1 = Number(result.token1VariableDebt);
      const net1 = w1 + a1 - d1;
      const w1Usd = (w1 * p1).toFixed(2);
      const a1Usd = (a1 * p1).toFixed(2);
      const d1Usd = (d1 * p1).toFixed(2);
      const net1Usd = (net1 * p1).toFixed(2);
      const price1Usd = p1.toFixed(2);

      const msg1 = `[Position Check] ${result.token1Symbol} NET: ${net1.toFixed(6)} ($${net1Usd}) | wallet: ${result.token1Balance} ($${w1Usd}), aToken: ${result.token1ATokenBalance} ($${a1Usd}), debt: ${result.token1VariableDebt} ($${d1Usd}), price: $${price1Usd}`;
      tradingLog(msg1);
      console.log(msg1);

      const p2 = Number(result.token2UsdPrice);
      const w2 = Number(result.token2Balance);
      const a2 = Number(result.token2ATokenBalance);
      const d2 = Number(result.token2VariableDebt);
      const net2 = w2 + a2 - d2;
      const w2Usd = (w2 * p2).toFixed(2);
      const a2Usd = (a2 * p2).toFixed(2);
      const d2Usd = (d2 * p2).toFixed(2);
      const net2Usd = (net2 * p2).toFixed(2);
      const price2Usd = p2.toFixed(2);

      const msg2 = `[Position Check] ${result.token2Symbol} NET: ${net2.toFixed(6)} ($${net2Usd}) | wallet: ${result.token2Balance} ($${w2Usd}), aToken: ${result.token2ATokenBalance} ($${a2Usd}), debt: ${result.token2VariableDebt} ($${d2Usd}), price: $${price2Usd}`;
      tradingLog(msg2);
      console.log(msg2);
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
