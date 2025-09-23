import jStat from 'jstat';
import { ethers } from 'ethers';
import fs from 'fs';
import { PK } from '../config/walletConfig.js';
import { executeSwap } from '../aggregator/swapUtils.js';
import { leverage, deleverage } from '../leverage/aave.js';

// Enums for type safety and consistency
export const Position = {
  TOKEN1: 'TOKEN1',
  TOKEN1_FULLY_LEVERAGED: 'TOKEN1_FULLY_LEVERAGED',
  TOKEN2: 'TOKEN2', 
  TOKEN2_FULLY_LEVERAGED: 'TOKEN2_FULLY_LEVERAGED',
  NEUTRAL: 'NEUTRAL'
};

export const Signal = {
  TOKEN1_BUY: 'TOKEN1_BUY',
  TOKEN2_MEAN_REVERT: 'TOKEN2_MEAN_REVERT',
  TOKEN1_MEAN_REVERT: 'TOKEN1_MEAN_REVERT',
  TOKEN2_BUY: 'TOKEN2_BUY'
};

export const Action = {
  TOKEN1_LEVERAGE: 'TOKEN1_LEVERAGE',
  TOKEN2_LEVERAGE: 'TOKEN2_LEVERAGE',
  TOKEN1_DELEVERAGE: 'TOKEN1_DELEVERAGE',
  TOKEN2_DELEVERAGE: 'TOKEN2_DELEVERAGE',
  NO_ACTION: 'NO_ACTION'
};

// Placeholder: configure provider, signer, and contract instances
// const provider = new ethers.providers.JsonRpcProvider(RPC_URL_BASE);
// const signer   = provider.getSigner(ADDRESS);
// const uniswapContract = new ethers.Contract(UNI_POOL_ADDRESS, UNI_POOL_ABI, signer);
// const lidoContract    = new ethers.Contract(LIDO_ADDRESS, LIDO_ABI, signer);

let position = null;   // Position enum value or null
let entryRatio = null; // ratio at entry (for Lido mode) or price at entry (for non-Lido mode)

/**
 * Determine position based on net token balances (wallet + aToken - debt) in USD value
 * @param {Object} positionData - Object containing token balances, Aave data, and oracle prices
 * @param {number} token1TargetLTV - Target LTV for token1 position (default: 0.5)
 * @param {number} token2TargetLTV - Target LTV for token2 position (default: 0.5)
 * @returns {string} - Position enum value
 * @throws {Error} - If unable to determine position due to invalid data
 */
function determinePosition(positionData, token1TargetLTV = 0.5, token2TargetLTV = 0.5) {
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
        return Position.TOKEN1_FULLY_LEVERAGED;
      } else {
        console.log(`[Position Check] ${positionData.token1Symbol} (can leverage more: ${leverageRatio.toFixed(2)} > debt: ${Math.abs(token2UsdValue).toFixed(2)})`);
        return Position.TOKEN1;
      }
    }
    
    // token2 position: token2 balance is positive and token1 balance is negative  
    if (token2UsdValue > 0 && token1UsdValue < 0) {
      // Check if position is fully leveraged
      const leverageRatio = Math.abs(token2UsdValue) * token2TargetLTV;
      if (leverageRatio <= Math.abs(token1UsdValue)) {
        console.log(`[Position Check] ${positionData.token2Symbol} Fully Leveraged (leverage ratio: ${leverageRatio.toFixed(2)} <= debt: ${Math.abs(token1UsdValue).toFixed(2)})`);
        return Position.TOKEN2_FULLY_LEVERAGED;
      } else {
        console.log(`[Position Check] ${positionData.token2Symbol} (can leverage more: ${leverageRatio.toFixed(2)} > debt: ${Math.abs(token1UsdValue).toFixed(2)})`);
        return Position.TOKEN2;
      }
    }
    
    // Otherwise, position is neutral
    console.log('[Position Check] Neutral');
    return Position.NEUTRAL;
    
  } catch (error) {
    const errorMsg = `Error determining position: ${error.message}`;
    console.error(`[Position Check] ${errorMsg}`);
    throw new Error(errorMsg);
  }
}

/**
 * Determine trading signal based on current value relative to thresholds and mean
 * @param {number} thresholdHigh - Upper threshold value
 * @param {number} thresholdLow - Lower threshold value  
 * @param {number} mu - Mean value
 * @param {number} currentValue - Current market value
 * @returns {string} - Signal enum value
 * @throws {Error} - If unable to determine signal due to invalid parameters
 */
function determineSignal(thresholdHigh, thresholdLow, mu, currentValue) {
  try {
    // Validate inputs
    if (typeof thresholdHigh !== 'number' || typeof thresholdLow !== 'number' || 
        typeof mu !== 'number' || typeof currentValue !== 'number') {
      throw new Error('All parameters must be numbers');
    }
    
    if (thresholdHigh <= thresholdLow) {
      throw new Error('thresholdHigh must be greater than thresholdLow');
    }
    
    if (mu < thresholdLow || mu > thresholdHigh) {
      throw new Error('mu must be between thresholdLow and thresholdHigh');
    }
    
    // Determine signal based on current value
    if (currentValue >= thresholdHigh) {
      console.log(`[Signal] token1BuySignal: currentValue (${currentValue.toFixed(10)}) >= thresholdHigh (${thresholdHigh.toFixed(10)})`);
      return Signal.TOKEN1_BUY;
    } else if (currentValue >= mu && currentValue < thresholdHigh) {
      console.log(`[Signal] token2MeanRevertSignal: thresholdHigh (${thresholdHigh.toFixed(10)}) > currentValue (${currentValue.toFixed(10)}) >= mu (${mu.toFixed(10)})`);
      return Signal.TOKEN2_MEAN_REVERT;
    } else if (currentValue > thresholdLow && currentValue < mu) {
      console.log(`[Signal] token1MeanRevertSignal: mu (${mu.toFixed(10)}) > currentValue (${currentValue.toFixed(10)}) > thresholdLow (${thresholdLow.toFixed(10)})`);
      return Signal.TOKEN1_MEAN_REVERT;
    } else if (currentValue <= thresholdLow) {
      console.log(`[Signal] token2BuySignal: currentValue (${currentValue.toFixed(10)}) <= thresholdLow (${thresholdLow.toFixed(10)})`);
      return Signal.TOKEN2_BUY;
    }
    
    // This should never be reached given the logic above, but adding for safety
    throw new Error(`Unable to categorize currentValue (${currentValue}) with thresholds`);
    
  } catch (error) {
    const errorMsg = `Error determining signal: ${error.message}`;
    console.error(`[Signal] ${errorMsg}`);
    throw new Error(errorMsg);
  }
}

/**
 * Determine trading action based on current position and signal
 * @param {string} newPosition - Current position enum value
 * @param {string} newSignal - Trading signal enum value
 * @returns {string} - Action enum value
 */
function determineAction(newPosition, newSignal) {
  console.log(`[Action] Evaluating signal=${newSignal}, position=${newPosition}`);
  
  // token1BuySignal actions
  if (newSignal === Signal.TOKEN1_BUY) {
    if (newPosition === Position.TOKEN1 || newPosition === Position.NEUTRAL) {
      console.log('[Action] token1Leverage: signal=token1BuySignal, position=token1 OR neutral');
      return Action.TOKEN1_LEVERAGE;
    } else if (newPosition === Position.TOKEN2 || newPosition === Position.TOKEN2_FULLY_LEVERAGED) {
      console.log('[Action] token2Deleverage: signal=token1BuySignal, position=token2 OR token2FullyLeveraged');
      return Action.TOKEN2_DELEVERAGE;
    }
  }
  
  // token1MeanRevertSignal actions
  else if (newSignal === Signal.TOKEN1_MEAN_REVERT) {
    if (newPosition === Position.TOKEN1_FULLY_LEVERAGED || newPosition === Position.TOKEN1) {
      console.log('[Action] token1Deleverage: signal=token1MeanRevertSignal, position=token1FullyLeveraged OR token1');
      return Action.TOKEN1_DELEVERAGE;
    }
  }
  
  // token2BuySignal actions
  else if (newSignal === Signal.TOKEN2_BUY) {
    if (newPosition === Position.TOKEN2 || newPosition === Position.NEUTRAL) {
      console.log('[Action] token2Leverage: signal=token2BuySignal, position=token2 OR neutral');
      return Action.TOKEN2_LEVERAGE;
    } else if (newPosition === Position.TOKEN1 || newPosition === Position.TOKEN1_FULLY_LEVERAGED) {
      console.log('[Action] token1Deleverage: signal=token2BuySignal, position=token1 OR token1FullyLeveraged');
      return Action.TOKEN1_DELEVERAGE;
    }
  }
  
  // token2MeanRevertSignal actions
  else if (newSignal === Signal.TOKEN2_MEAN_REVERT) {
    if (newPosition === Position.TOKEN2_FULLY_LEVERAGED || newPosition === Position.TOKEN2) {
      console.log('[Action] token2Deleverage: signal=token2MeanRevertSignal, position=token2FullyLeveraged OR token2');
      return Action.TOKEN2_DELEVERAGE;
    }
  }
  
  // All other combinations result in no action
  console.log(`[Action] noAction: signal=${newSignal}, position=${newPosition} combination requires no action`);
  return Action.NO_ACTION;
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
          aaveContracts.contracts.dataProvider.getUserReserveData(token1Address, userAddress),
          aaveContracts.contracts.dataProvider.getUserReserveData(token2Address, userAddress),
          aaveContracts.contracts.oracle.getAssetPrice(token1Address),
          aaveContracts.contracts.oracle.getAssetPrice(token2Address)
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

  const { tokenContracts, aaveContracts, token1TargetLTV, token2TargetLTV, token1TradingLTV, token2TradingLTV } = config;
  
  try {
    // Get current position and signal
    const positionData = await checkPosition(tokenContracts, PK, aaveContracts);
    const newPosition = determinePosition(positionData, token1TargetLTV, token2TargetLTV);
    const newSignal = determineSignal(thresholdHigh, thresholdLow, mu, currentValue);
    const action = determineAction(newPosition, newSignal);
    
    // Update global position
    position = newPosition;
    
    console.log(`[Signal] position=${position} (${positionData.token1Symbol}: ${positionData.token1Balance}, ${positionData.token2Symbol}: ${positionData.token2Balance})`);
    console.log(`[Signal] signal=${newSignal}, action=${action}`);

    // Execute the determined action
    if (action === Action.TOKEN1_LEVERAGE) {
      const actionDesc = requireLido ? 'LONG wstETH (leverage token1)' : 'LONG token1 (leverage token1)';
      console.log(`➡️ ${actionDesc}`);
      
      try {
        // Use Aave leverage function
        await leverage({
          targetToken: 'token1',
          positionData: positionData,
          userAddress: PK,
          tokenContracts: tokenContracts,
          tradingLtv: token1TradingLTV,
          chain: 'base',
          aggregator: 'kyberswap',
          slippage: '0.5',
          approveToken: config.approveToken === true
        });
        
        // Check position again after leverage
        const updatedPositionData = await checkPosition(tokenContracts, PK, aaveContracts);
        const updatedPosition = determinePosition(updatedPositionData, token1TargetLTV, token2TargetLTV);
        position = updatedPosition;
        
        console.log(`[Signal] Position after token1 leverage: ${position}`);
      } catch (error) {
        console.error('[Signal] Failed to execute token1 leverage:', error);
      }
    } else if (action === Action.TOKEN2_LEVERAGE) {
      const actionDesc = requireLido ? 'LONG ETH (leverage token2)' : 'LONG token2 (leverage token2)';
      console.log(`➡️ ${actionDesc}`);
      
      try {
        // Use Aave leverage function
        await leverage({
          targetToken: 'token2',
          positionData: positionData,
          userAddress: PK,
          tokenContracts: tokenContracts,
          tradingLtv: token2TradingLTV,
          chain: 'base',
          aggregator: 'kyberswap',
          slippage: '0.5',
          approveToken: config.approveToken === true
        });
        
        // Check position again after leverage
        const updatedPositionData = await checkPosition(tokenContracts, PK, aaveContracts);
        const updatedPosition = determinePosition(updatedPositionData, token1TargetLTV, token2TargetLTV);
        position = updatedPosition;
        
        console.log(`[Signal] Position after token2 leverage: ${position}`);
      } catch (error) {
        console.error('[Signal] Failed to execute token2 leverage:', error);
      }
    } else if (action === Action.TOKEN1_DELEVERAGE) {
      const actionDesc = requireLido ? 'Deleverage token1 (close/reduce wstETH position)' : 'Deleverage token1 (close/reduce token1 position)';
      console.log(`🛑 ${actionDesc}`);
      
      try {
        // Use Aave deleverage function
        await deleverage({
          collateralToken: 'token1',
          positionData: positionData,
          userAddress: PK,
          tokenContracts: tokenContracts,
          tradingLtv: token1TradingLTV,
          chain: 'base',
          aggregator: 'kyberswap',
          slippage: '1.0',
          approveToken: config.approveToken === true
        });
        
        // Check position again after deleverage
        const updatedPositionData = await checkPosition(tokenContracts, PK, aaveContracts);
        const updatedPosition = determinePosition(updatedPositionData, token1TargetLTV, token2TargetLTV);
        position = updatedPosition;
        
        console.log(`[Signal] Position after token1 deleverage: ${position}`);
      } catch (error) {
        console.error('[Signal] Failed to execute token1 deleverage:', error);
      }
    } else if (action === Action.TOKEN2_DELEVERAGE) {
      const actionDesc = requireLido ? 'Deleverage token2 (close/reduce ETH position)' : 'Deleverage token2 (close/reduce token2 position)';
      console.log(`🛑 ${actionDesc}`);
      
      try {
        // Use Aave deleverage function
        await deleverage({
          collateralToken: 'token2',
          positionData: positionData,
          userAddress: PK,
          tokenContracts: tokenContracts,
          tradingLtv: token2TradingLTV,
          chain: 'base',
          aggregator: 'kyberswap',
          slippage: '1.0',
          approveToken: config.approveToken === true
        });
        
        // Check position again after deleverage
        const updatedPositionData = await checkPosition(tokenContracts, PK, aaveContracts);
        const updatedPosition = determinePosition(updatedPositionData, token1TargetLTV, token2TargetLTV);
        position = updatedPosition;
        
        console.log(`[Signal] Position after token2 deleverage: ${position}`);
      } catch (error) {
        console.error('[Signal] Failed to execute token2 deleverage:', error);
      }
    } else if (action === Action.NO_ACTION) {
      console.log('⏸️ No action required based on current signal and position');
    }
  } catch (error) {
    console.error('[Signal] Error in signal execution:', error);
    return;
  }
}