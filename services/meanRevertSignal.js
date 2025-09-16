import jStat from 'jstat';
import { ethers } from 'ethers';
import fs from 'fs';
import { PK } from '../config/walletConfig.js';
import { executeSwap } from '../aggregator/swapUtils.js';
import { leverage, deleverage } from '../leverage/aave.js';

// Placeholder: configure provider, signer, and contract instances
// const provider = new ethers.providers.JsonRpcProvider(RPC_URL_BASE);
// const signer   = provider.getSigner(ADDRESS);
// const uniswapContract = new ethers.Contract(UNI_POOL_ADDRESS, UNI_POOL_ABI, signer);
// const lidoContract    = new ethers.Contract(LIDO_ADDRESS, LIDO_ABI, signer);

let position = null;   // 'token1', 'token2', or null
let entryRatio = null; // ratio at entry (for Lido mode) or price at entry (for non-Lido mode)

/**
 * Determine position based on net token balances (wallet + aToken - debt) in USD value
 * @param {Object} positionData - Object containing token balances, Aave data, and oracle prices
 * @param {number} token1TargetLTV - Target LTV for token1 position (default: 0.8)
 * @param {number} token2TargetLTV - Target LTV for token2 position (default: 0.8)
 * @returns {string} - Position: 'token1', 'token1FullyLeveraged', 'token2', 'token2FullyLeveraged', 'neutral', or 'error'
 */
function determinePosition(positionData, token1TargetLTV = 0.8, token2TargetLTV = 0.8) {
  try {
    // Calculate net balances: wallet + aToken - debt
    const token1NetBalance = parseFloat(positionData.token1Balance) + 
                            parseFloat(positionData.token1ATokenBalance) - 
                            parseFloat(positionData.token1VariableDebt);
    
    const token2NetBalance = parseFloat(positionData.token2Balance) + 
                            parseFloat(positionData.token2ATokenBalance) - 
                            parseFloat(positionData.token2VariableDebt);
    
    // Convert to USD values
    const token1UsdValue = token1NetBalance * parseFloat(positionData.token1UsdPrice);
    const token2UsdValue = token2NetBalance * parseFloat(positionData.token2UsdPrice);
    
    console.log(`[Position Check] ${positionData.token1Symbol} net balance: ${token1NetBalance.toFixed(6)} (~$${token1UsdValue.toFixed(2)})`);
    console.log(`[Position Check] ${positionData.token2Symbol} net balance: ${token2NetBalance.toFixed(6)} (~$${token2UsdValue.toFixed(2)})`);
    
    // Determine position based on which token has positive balance and the other negative
    // token1 position: token1 balance is positive and token2 balance is negative
    if (token1UsdValue > 0 && token2UsdValue < 0) {
      // Check if position is fully leveraged
      const leverageRatio = Math.abs(token1UsdValue) * token1TargetLTV;
      if (leverageRatio <= Math.abs(token2UsdValue)) {
        console.log(`[Position Check] ${positionData.token1Symbol} Fully Leveraged (leverage ratio: ${leverageRatio.toFixed(2)} <= debt: ${Math.abs(token2UsdValue).toFixed(2)})`);
        return 'token1FullyLeveraged';
      } else {
        console.log(`[Position Check] ${positionData.token1Symbol} (can leverage more: ${leverageRatio.toFixed(2)} > debt: ${Math.abs(token2UsdValue).toFixed(2)})`);
        return 'token1';
      }
    }
    
    // token2 position: token2 balance is positive and token1 balance is negative  
    if (token2UsdValue > 0 && token1UsdValue < 0) {
      // Check if position is fully leveraged
      const leverageRatio = Math.abs(token2UsdValue) * token2TargetLTV;
      if (leverageRatio <= Math.abs(token1UsdValue)) {
        console.log(`[Position Check] ${positionData.token2Symbol} Fully Leveraged (leverage ratio: ${leverageRatio.toFixed(2)} <= debt: ${Math.abs(token1UsdValue).toFixed(2)})`);
        return 'token2FullyLeveraged';
      } else {
        console.log(`[Position Check] ${positionData.token2Symbol} (can leverage more: ${leverageRatio.toFixed(2)} > debt: ${Math.abs(token1UsdValue).toFixed(2)})`);
        return 'token2';
      }
    }
    
    // Otherwise, position is neutral
    console.log('[Position Check] Neutral');
    return 'neutral';
    
  } catch (error) {
    console.error('[Position Check] Error determining position:', error);
    return 'error';
  }
}

/**
 * Compute high/low thresholds and mean from historical data distribution.
 * @param {Array} cleanData   - minute-aligned merged data
 * @param {Number} windowDays - lookback window in days
 * @param {Number} highPct    - upper percentile (e.g. 95)
 * @param {Number} lowPct     - lower percentile (e.g. 5)
 * @param {Boolean} requireLido - whether to use Lido ratio or just mid price
 * @returns {{mu: Number, thresholdHigh: Number, thresholdLow: Number, ratios: Number[]}}
 */
export function computeThresholds(cleanData, windowDays, highPct, lowPct, requireLido = false, ratioFilePath = null) {
  const now = cleanData[cleanData.length - 1].timestamp;
  const cutoff = now - windowDays * 24 * 3600; // seconds
  
  let values;
  if (requireLido) {
    // Lido mode: use ratio of lidoPrice / lastMidPrice
    values = cleanData
      .filter(r => r.timestamp > cutoff && r.lidoPrice !== 0 && r.lastMidPrice !== 0)
      .map(r => r.lidoPrice / r.lastMidPrice);
  } else {
    // Non-Lido mode: use just the lastMidPrice
    values = cleanData
      .filter(r => r.timestamp > cutoff && r.lastMidPrice !== 0)
      .map(r => r.lastMidPrice);
  }

  if (values.length < 2) {
    console.log(`[Signal] Insufficient history for threshold window. Found ${values.length} valid records.`);
    return { mu: null, thresholdHigh: null, thresholdLow: null, ratios: null };
  }

  // write sorted values to file for debugging
  const sortedValues = values.slice().sort((a, b) => a - b);
  const stream = fs.createWriteStream(ratioFilePath, { flags: 'w', encoding: 'utf8' });
  sortedValues.forEach(value => stream.write(value.toFixed(10) + '\n'));
  console.log(`[Signal] Sorted ${requireLido ? 'ratios' : 'prices'} written to ${ratioFilePath}`);

  const mu = jStat.mean(values);
  const sigma = jStat.stdev(values, true);
  const thresholdHigh = jStat.normal.inv(highPct / 100, mu, sigma);
  const thresholdLow  = jStat.normal.inv(lowPct  / 100, mu, sigma);

  const dataType = requireLido ? 'ratios' : 'prices';
  console.log(
    `[Signal] ${values.length} ${dataType} in signal window of ${windowDays} days, µ=${mu.toFixed(10)}, ` +
    `low(${lowPct}%)=${thresholdLow.toFixed(10)}, high(${highPct}%)=${thresholdHigh.toFixed(10)}`
  );
  return { mu, thresholdHigh, thresholdLow, ratios: values };
}

/**
 * Check current position by querying token balances including Aave positions and oracle prices
 * @param {Object} tokenContracts - Object containing token contracts and metadata
 * @param {string} userAddress - User address to check
 * @param {Object} aaveContracts - Pre-initialized Aave contracts (optional)
 * @returns {Object} Position data with balances, Aave data, and oracle prices
 */
export async function checkPosition(tokenContracts, userAddress, aaveContracts = null) {
  try {
    // Get wallet balances
    const [balance1, balance2] = await Promise.all([
      tokenContracts.token1.balanceOf(userAddress),
      tokenContracts.token2.balanceOf(userAddress)
    ]);

    // Use cached metadata from tokenContracts
    const symbol1 = tokenContracts.token1Symbol;
    const symbol2 = tokenContracts.token2Symbol;
    const decimals1 = tokenContracts.token1Decimals;
    const decimals2 = tokenContracts.token2Decimals;

    // Convert basic balances to human readable format
    const token1WalletBalance = ethers.formatUnits(balance1, decimals1);
    const token2WalletBalance = ethers.formatUnits(balance2, decimals2);
    
    // Get token addresses
    const token1Address = tokenContracts.token1.target;
    const token2Address = tokenContracts.token2.target;

    // Initialize default values for Aave data
    let token1ATokenBalance = '0';
    let token2ATokenBalance = '0';
    let token1VariableDebt = '0';
    let token2VariableDebt = '0';
    let token1UsdPrice = '0';
    let token2UsdPrice = '0';

    // If Aave contracts are provided, get Aave position data and oracle prices
    if (aaveContracts) {
      try {
        const [
          token1ReserveData,
          token2ReserveData,
          token1Price,
          token2Price
        ] = await Promise.all([
          aaveContracts.dataProvider.getUserReserveData(token1Address, userAddress),
          aaveContracts.dataProvider.getUserReserveData(token2Address, userAddress),
          aaveContracts.oracle.getAssetPrice(token1Address),
          aaveContracts.oracle.getAssetPrice(token2Address)
        ]);

        // Convert Aave data to human readable format
        token1ATokenBalance = ethers.formatUnits(token1ReserveData.currentATokenBalance, decimals1);
        token2ATokenBalance = ethers.formatUnits(token2ReserveData.currentATokenBalance, decimals2);
        
        token1VariableDebt = ethers.formatUnits(token1ReserveData.currentVariableDebt, decimals1);
        token2VariableDebt = ethers.formatUnits(token2ReserveData.currentVariableDebt, decimals2);

        // Oracle prices are typically in USD with 8 decimals
        token1UsdPrice = ethers.formatUnits(token1Price, 8);
        token2UsdPrice = ethers.formatUnits(token2Price, 8);

        console.log(`[Position Check] ${symbol1} wallet: ${token1WalletBalance}, aToken: ${token1ATokenBalance}, debt: ${token1VariableDebt}, price: $${token1UsdPrice}`);
        console.log(`[Position Check] ${symbol2} wallet: ${token2WalletBalance}, aToken: ${token2ATokenBalance}, debt: ${token2VariableDebt}, price: $${token2UsdPrice}`);
      } catch (aaveError) {
        console.error('[Position Check] Error fetching Aave data, continuing with wallet balances only:', aaveError);
      }
    } else {
      console.log(`[Position Check] No Aave contracts provided, using wallet balances only`);
      console.log(`[Position Check] ${symbol1} wallet: ${token1WalletBalance}`);
      console.log(`[Position Check] ${symbol2} wallet: ${token2WalletBalance}`);
    }

    return {
      // Basic token info
      token1Symbol: symbol1,
      token2Symbol: symbol2,
      token1Decimals: Number(decimals1),
      token2Decimals: Number(decimals2),
      
      // Wallet balances
      token1Balance: token1WalletBalance,
      token2Balance: token2WalletBalance,
      
      // Aave positions
      token1ATokenBalance: token1ATokenBalance,
      token2ATokenBalance: token2ATokenBalance,
      token1VariableDebt: token1VariableDebt,
      token2VariableDebt: token2VariableDebt,
      
      // Oracle prices (USD)
      token1UsdPrice: token1UsdPrice,
      token2UsdPrice: token2UsdPrice,
      
      // Contract addresses for reference
      token1Address: token1Address,
      token2Address: token2Address
    };
  } catch (error) {
    console.error('[Position Check] Error checking position:', error);
    return {
      token1Balance: '0',
      token2Balance: '0',
      token1Symbol: 'UNKNOWN',
      token2Symbol: 'UNKNOWN',
      token1Decimals: 18,
      token2Decimals: 18,
      token1ATokenBalance: '0',
      token2ATokenBalance: '0',
      token1VariableDebt: '0',
      token2VariableDebt: '0',
      token1UsdPrice: '0',
      token2UsdPrice: '0',
      token1Address: '',
      token2Address: ''
    };
  }
}

// determine position (assume we only have one pair of collateral / debt):
// 1. token balance = (balance of token in wallet + getUserReserveData(user, token).currentAtokenBalance - getUserReserveData(user, token).currentVariableDebt) * token oracle USD price
// 2. position = token 1 if balance of token 1 is positive and balance of token 2 is negative, vice versa for token 2; if neither (both positive or both negative), then position is null
// 3. borrow ratio = liquidationThreshold - a margin (note that the result must be lowerthan ltv)
// 4. if in position token 1, token 1 is the collateral, and we reach fully leveraged position if abs(balance of token2) / balance of token 1 > borrow ratio; vice versa for token 2

// buy/sell signals
// 1. there are 5 signals: 
// token 1 is cheap (buy token 1 sell token 2 if not leveraged enough), token 2 is cheap (buy token 2 sell token 1 if not leveraged enough), 
// token 1 mean revert (if we in token 1 position, we can undo it up till null position), token 2 mean revert (if we in token 2 position, we can undo it up till null position),
// none of the above (do nothing)

// place trades
// 1. if signal shows that token 1 is cheap and we haven't reached fully leveraged position on token 1, then buy token 1 and sell token 2; vice versa for token 2
// 2. signal = token 2 is cheap; position = token 2 but not fully leveraged OR null -> LEVERAGE MORE
// a. if token 2 collateral is positive, borrow token 1 up to ltv (TODO: default for now but might need a lower one). sell all token 1 in wallet for token 2. place all token 2 in wallet as collateral
// b. (left over check) check if we have token 1 in wallet. if yes, sell all token 1 for token 2 and place all token 2 in wallet as collateral
// c. (left over check) check if we have token 2 in wallet (might be from failed collateral placement in prior trade). if yes, place all token 2 in wallet as collateral
// 3. signal = token 2 is cheap; position = token 1 (regardless of leverage) -> DELEVERAGE
// a. if token 1 collateral is positive, withdraw token 1 collateral up till we reach ltv. sell all token 1 for token 2. use all token 2 in wallet to repay or repay max
// b. (left over check) check if we have token 1 in wallet. if yes, sell all token 1 for token 2 and use all token 2 in wallet to repay or repay max
// c. (left over check) check if we have token 2 in wallet (might be from failed debt repay in prior trade). use all token 2 in wallet to repay or repay max
// 4. signal = token 2 is cheap; position = token 2 but fully leveraged -> DO NOTHING
// 5. #2 #3 #4 are vice versa for when signal = token 1 is cheap
// 6. signal = token 1 mean revert; position = token 1 (regardless of leverage) -> DELEVERAGE (action similar to #3)
// 7. signal = token 2 mean revert; position = token 2 (regardless of leverage) -> DELEVERAGE (action similar to #3)


/**
 * Main signal: calculates thresholds and evaluates trade entry/exit.
 * @param {Array} cleanData   - minute-aligned merged data
 * @param {Number} timeWindowDays - lookback window in days
 * @param {Number} highPercentile    - entry upper percentile
 * @param {Number} lowPercentile     - entry lower percentile
 * @param {Boolean} requireLido - whether to use Lido ratio or just mid price
 * @param {Object} config     - configuration object with token contracts
 */
export async function executeMeanRevertSignal(cleanData, requireLido = false, config = null) {

  // derive thresholds + mean
  const { mu, thresholdHigh, thresholdLow, ratios } = computeThresholds(
    cleanData, config.timeWindowDays, config.highPercentile, config.lowPercentile, requireLido, config.ratioFilePath
  );
  if (mu === null) return;

  // compute current value & percentile
  const currentValue = ratios[ratios.length - 1];
  const rank = ratios.sort((a, b) => a - b).findIndex(v => v >= currentValue);
  const pct = (rank / ratios.length) * 100;
  
  const dataType = requireLido ? 'price ratio' : 'mid price';
  console.log(`[Signal] current ${dataType}=${currentValue.toFixed(10)}, percentile=${pct.toFixed(2)}%`);

  // Check position using token contracts from config
  if (!config || !config.tokenContracts) {
    console.error('[Signal] No token contracts provided in config');
    return;
  }

  const { tokenContracts, aaveContracts, token1TargetLTV, token2TargetLTV } = config;
  const positionData = await checkPosition(tokenContracts, PK, aaveContracts);
  const newPosition = determinePosition(positionData, token1TargetLTV, token2TargetLTV);
  
  // Only update position if we got valid data (not error)
  if (newPosition !== 'error') {
    position = newPosition;
  }
  
  console.log(`[Signal] position=${position} (${positionData.token1Symbol}: ${positionData.token1Balance}, ${positionData.token2Symbol}: ${positionData.token2Balance})`);

  // entry / exit logic
  if (!position) {
    if (currentValue > thresholdHigh) {
      const action = requireLido ? 'LONG wstETH (ratio above threshold)' : 'LONG token1 (price above threshold)';
      console.log(`➡️ Open ${action}`);
      
      // Swap all token2 for token1 using proper decimals
      try {
        const swapAmount = ethers.parseUnits(positionData.token2Balance, positionData.token2Decimals);
        await executeSwap('base', tokenContracts.token2.target, tokenContracts.token1.target, swapAmount.toString(), PK, 'kyberswap', '0.3', false, true);
        
        // Check position again after swap
        const updatedPositionData = await checkPosition(tokenContracts, PK, aaveContracts);
        const newPosition = determinePosition(updatedPositionData, token1TargetLTV, token2TargetLTV);
        position = newPosition;
        
        // Log whether the resulting position is desired
        if (newPosition === 'token1') {
          console.log(`✅ Correct position 'token1' after swap`);
        } else {
          console.log(`❌ Incorrect position '${newPosition}' after swap - expected 'token1'`);
        }
        console.log(`[Signal] Position after swap: ${position}`);
      } catch (error) {
        console.error('[Signal] Failed to execute entry swap:', error);
      }
    } else if (currentValue < thresholdLow) {
      const action = requireLido ? 'LONG ETH (ratio below threshold)' : 'LONG token2 (price below threshold)';
      console.log(`➡️ Open ${action}`);
      
      // Swap all token1 for token2 using proper decimals
      try {
        const swapAmount = ethers.parseUnits(positionData.token1Balance, positionData.token1Decimals);
        await executeSwap('base', tokenContracts.token1.target, tokenContracts.token2.target, swapAmount.toString(), PK, 'kyberswap', '0.3', false, true);
        
        // Check position again after swap
        const updatedPositionData = await checkPosition(tokenContracts, PK, aaveContracts);
        const newPosition = determinePosition(updatedPositionData, token1TargetLTV, token2TargetLTV);
        position = newPosition;
        
        // Log whether the resulting position is desired
        if (newPosition === 'token2') {
          console.log(`✅ Correct position 'token2' after swap`);
        } else {
          console.log(`❌ Incorrect position '${newPosition}' after swap - expected 'token2'`);
        }
        console.log(`[Signal] Position after swap: ${position}`);
      } catch (error) {
        console.error('[Signal] Failed to execute entry swap:', error);
      }
    }
  } else {
    // exit on mean reversion
    if ((position === 'token1' || position === 'token1FullyLeveraged') && currentValue <= mu) {
      const action = requireLido ? 'Close LONG wstETH; ratio reverted to µ' : 'Close LONG token1; price reverted to µ';
      console.log(`🛑 ${action}`);
      
      // Swap half of token1 for token2 to return to neutral using proper decimals
      try {
        const halfAmount = ethers.parseUnits(positionData.token1Balance, positionData.token1Decimals) / 2n;
        await executeSwap('base', tokenContracts.token1.target, tokenContracts.token2.target, halfAmount.toString(), PK, 'kyberswap', '1.0', false, true);
        
        // Check position again after swap
        const updatedPositionData = await checkPosition(tokenContracts, PK, aaveContracts);
        const newPosition = determinePosition(updatedPositionData, token1TargetLTV, token2TargetLTV);
        position = newPosition;
        
        console.log(`[Signal] Position after exit swap: ${position}`);
      } catch (error) {
        console.error('[Signal] Failed to execute exit swap:', error);
      }
    } else if ((position === 'token2' || position === 'token2FullyLeveraged') && currentValue >= mu) {
      const action = requireLido ? 'Close LONG ETH; ratio reverted to µ' : 'Close LONG token2; price reverted to µ';
      console.log(`🛑 ${action}`);
      
      // Swap half of token2 for token1 to return to neutral using proper decimals
      try {
        const halfAmount = ethers.parseUnits(positionData.token2Balance, positionData.token2Decimals) / 2n;
        await executeSwap('base', tokenContracts.token2.target, tokenContracts.token1.target, halfAmount.toString(), PK, 'kyberswap', '1.0', false, true);
        
        // Check position again after swap
        const updatedPositionData = await checkPosition(tokenContracts, PK, aaveContracts);
        const newPosition = determinePosition(updatedPositionData, token1TargetLTV, token2TargetLTV);
        position = newPosition;
        
        console.log(`[Signal] Position after exit swap: ${position}`);
      } catch (error) {
        console.error('[Signal] Failed to execute exit swap:', error);
      }
    }
  }
}