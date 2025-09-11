import jStat from 'jstat';
import { ethers } from 'ethers';
import fs from 'fs';
import { rpcUrl } from '../config/rpcConfig.js';
import { address } from '../config/addressConfig.js';
import { PK } from '../config/walletConfig.js';
import { executeSwap } from '../aggregator/swapUtils.js';

// Placeholder: configure provider, signer, and contract instances
// const provider = new ethers.providers.JsonRpcProvider(RPC_URL_BASE);
// const signer   = provider.getSigner(ADDRESS);
// const uniswapContract = new ethers.Contract(UNI_POOL_ADDRESS, UNI_POOL_ABI, signer);
// const lidoContract    = new ethers.Contract(LIDO_ADDRESS, LIDO_ABI, signer);

let position = null;   // 'token1', 'token2', or null
let entryRatio = null; // ratio at entry (for Lido mode) or price at entry (for non-Lido mode)

/**
 * Determine position based on token balances with 10x threshold
 * @param {Object} positionData - Object containing token balances and symbols
 * @returns {string|null|'error'} - Position: 'token1', 'token2', null (neutral), or 'error'
 */
function determinePosition(positionData) {
  const balance1 = parseFloat(positionData.token1Balance);
  const balance2 = parseFloat(positionData.token2Balance);
  
  // Check if both balances are zero (error case)
  if (balance1 === 0 && balance2 === 0) {
    console.log("[Position Check] There's an error with position checking or there's no balance for the token pair for the address and chain checked");
    return 'error'; // Special indicator for error case
  }
  
  // Check if token1 is more than 10x token2
  if (balance1 > balance2 * 10) {
    return 'token1';
  }
  
  // Check if token2 is more than 10x token1
  if (balance2 > balance1 * 10) {
    return 'token2';
  }
  
  // Neither case - neutral position
  return null;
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
 * Check current position by querying token balances
 * @param {Object} token1Contract - First token contract instance
 * @param {Object} token2Contract - Second token contract instance
 * @param {string} userAddress - User address to check
 * @returns {Object} Position data with balances and symbols
 */
export async function checkPosition(token1Contract, token2Contract, userAddress) {
  try {
    const [balance1, balance2, symbol1, symbol2, decimals1, decimals2] = await Promise.all([
      token1Contract.balanceOf(userAddress),
      token2Contract.balanceOf(userAddress),
      token1Contract.symbol(),
      token2Contract.symbol(),
      token1Contract.decimals(),
      token2Contract.decimals()
    ]);

    return {
      token1Balance: ethers.formatUnits(balance1, decimals1),
      token2Balance: ethers.formatUnits(balance2, decimals2),
      token1Symbol: symbol1,
      token2Symbol: symbol2,
      token1Decimals: Number(decimals1),
      token2Decimals: Number(decimals2)
    };
  } catch (error) {
    console.error('[Position Check] Error checking position:', error);
    return {
      token1Balance: '0',
      token2Balance: '0',
      token1Symbol: 'UNKNOWN',
      token2Symbol: 'UNKNOWN',
      token1Decimals: 18,
      token2Decimals: 18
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

  const { tokenContracts } = config;
  const positionData = await checkPosition(tokenContracts.token1, tokenContracts.token2, PK);
  const newPosition = determinePosition(positionData);
  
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
        const updatedPositionData = await checkPosition(tokenContracts.token1, tokenContracts.token2, PK);
        const newPosition = determinePosition(updatedPositionData);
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
        const updatedPositionData = await checkPosition(tokenContracts.token1, tokenContracts.token2, PK);
        const newPosition = determinePosition(updatedPositionData);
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
    if (position === 'token1' && currentValue <= mu) {
      const action = requireLido ? 'Close LONG wstETH; ratio reverted to µ' : 'Close LONG token1; price reverted to µ';
      console.log(`🛑 ${action}`);
      
      // Swap half of token1 for token2 to return to neutral using proper decimals
      try {
        const halfAmount = ethers.parseUnits(positionData.token1Balance, positionData.token1Decimals) / 2n;
        await executeSwap('base', tokenContracts.token1.target, tokenContracts.token2.target, halfAmount.toString(), PK, 'kyberswap', '1.0', false, true);
        
        // Check position again after swap
        const updatedPositionData = await checkPosition(tokenContracts.token1, tokenContracts.token2, PK);
        const newPosition = determinePosition(updatedPositionData);
        position = newPosition;
        
        console.log(`[Signal] Position after exit swap: ${position}`);
      } catch (error) {
        console.error('[Signal] Failed to execute exit swap:', error);
      }
    } else if (position === 'token2' && currentValue >= mu) {
      const action = requireLido ? 'Close LONG ETH; ratio reverted to µ' : 'Close LONG token2; price reverted to µ';
      console.log(`🛑 ${action}`);
      
      // Swap half of token2 for token1 to return to neutral using proper decimals
      try {
        const halfAmount = ethers.parseUnits(positionData.token2Balance, positionData.token2Decimals) / 2n;
        await executeSwap('base', tokenContracts.token2.target, tokenContracts.token1.target, halfAmount.toString(), PK, 'kyberswap', '1.0', false, true);
        
        // Check position again after swap
        const updatedPositionData = await checkPosition(tokenContracts.token1, tokenContracts.token2, PK);
        const newPosition = determinePosition(updatedPositionData);
        position = newPosition;
        
        console.log(`[Signal] Position after exit swap: ${position}`);
      } catch (error) {
        console.error('[Signal] Failed to execute exit swap:', error);
      }
    }
  }
}