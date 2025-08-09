import jStat from 'jstat';
import { ethers } from 'ethers';
import fs from 'fs';
import { fetchParams } from '../config/signalConfig.js';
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
let entryRatio = null; // ratio at entry

let RATIO_FILE = process.env.RATIO_FILE || 'ratioHistory.ndjson';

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
 * Compute high/low thresholds and mean from historical ratio distribution.
 * @param {Array} cleanData   - minute-aligned merged data
 * @param {Number} windowDays - lookback window in days
 * @param {Number} highPct    - upper percentile (e.g. 95)
 * @param {Number} lowPct     - lower percentile (e.g. 5)
 * @returns {{mu: Number, thresholdHigh: Number, thresholdLow: Number, ratios: Number[]}}
 */
export function computeThresholds(cleanData, windowDays, highPct, lowPct) {
  const now = cleanData[cleanData.length - 1].timestamp;
  const cutoff = now - windowDays * 24 * 3600; // seconds

  const ratios = cleanData
    .filter(r => r.timestamp > cutoff && r.lidoPrice !== 0 && r.lastMidPrice !== 0) // filtered to 10080 records if window is 7 days
    // Denominator (lastMidPrice) and numerator (lidoPrice) should both be non-zero. Zero happens if the first few minutes in the window happen to have zero trading volume
    .map(r => r.lidoPrice / r.lastMidPrice);
  if (ratios.length < 2) {
    console.log('[Signal] Insufficient history for threshold window');
    return { mu: null, thresholdHigh: null, thresholdLow: null, ratios: null };
  }

  // write sorted ratios to file for debugging
  const sortedRatios = ratios.slice().sort((a, b) => a - b);
  const stream = fs.createWriteStream(RATIO_FILE, { flags: 'w', encoding: 'utf8' });
  sortedRatios.forEach(ratio => stream.write(ratio.toFixed(10) + '\n'));
  console.log(`[Signal] Sorted ratios written to ${RATIO_FILE}`);

  const mu = jStat.mean(ratios);
  const sigma = jStat.stdev(ratios, true);
  const thresholdHigh = jStat.normal.inv(highPct / 100, mu, sigma);
  const thresholdLow  = jStat.normal.inv(lowPct  / 100, mu, sigma);

  console.log(
    `[Signal] ${ratios.length} ratios in signal window of ${windowDays} days, µ=${mu.toFixed(10)}, ` +
    `low(${lowPct}%)=${thresholdLow.toFixed(10)}, high(${highPct}%)=${thresholdHigh.toFixed(10)}`
  );
  return { mu, thresholdHigh, thresholdLow, ratios };
}

/**
 * Main signal: calculates thresholds and evaluates trade entry/exit.
 * @param {Array} cleanData   - minute-aligned merged data
 * @param {Number} windowDays - lookback window in days
 * @param {Number} highPct    - entry upper percentile
 * @param {Number} lowPct     - entry lower percentile
 */
export async function executeMeanRevertSignal(cleanData) {
  // fetch parameters
  let { highPct, lowPct, windowDays } = fetchParams;

  // derive thresholds + mean
  const { mu, thresholdHigh, thresholdLow, ratios } = computeThresholds(
    cleanData, windowDays, highPct, lowPct
  );
  if (mu === null) return;

  // compute current ratio & percentile
  const ratio = ratios[ratios.length - 1];
  const rank = ratios.sort((a, b) => a - b).findIndex(v => v >= ratio);
  const pct = (rank / ratios.length) * 100;
  console.log(`[Signal] current price ratio=${ratio.toFixed(10)}, percentile=${pct.toFixed(2)}%`);

  // Check wether we have a wsteth position
  const positionData = await checkPosition('base', address.base.wsteth, address.base.weth, PK);
  const newPosition = determinePosition(positionData);
  
  // Only update position if we got valid data (not error)
  if (newPosition !== 'error') {
    position = newPosition;
  }
  
  console.log(`[Signal] position=${position} (${positionData.token1Symbol}: ${positionData.token1Balance}, ${positionData.token2Symbol}: ${positionData.token2Balance})`);

  // entry / exit logic
  if (!position) {
    if (ratio > thresholdHigh) {
      console.log('➡️ Open LONG wstETH (ratio above threshold)');
      // Swap all token2 (WETH) for token1 (wstETH)
      try {
        const swapAmount = ethers.parseUnits(positionData.token2Balance, 18); // Assuming 18 decimals for WETH
        await executeSwap('base', address.base.weth, address.base.wsteth, swapAmount.toString(), PK, 'kyberswap', '0.3', false, true);
        
        // Check position again after swap
        const updatedPositionData = await checkPosition('base', address.base.wsteth, address.base.weth, PK);
        const newPosition = determinePosition(updatedPositionData);
        position = newPosition;
        
        // Log whether the resulting position is desired
        if (newPosition === 'token1') {
          console.log(`✅ Correct position 'token1' (wstETH) after swap`);
        } else {
          console.log(`❌ Incorrect position '${newPosition}' after swap - expected 'token1'`);
        }
        console.log(`[Signal] Position after swap: ${position}`);
      } catch (error) {
        console.error('[Signal] Failed to execute entry swap:', error);
      }
    } else if (ratio < thresholdLow) {
      console.log('➡️ Open LONG ETH (ratio below threshold)');
      // Swap all token1 (wstETH) for token2 (WETH)
      try {
        const swapAmount = ethers.parseUnits(positionData.token1Balance, 18); // Assuming 18 decimals for wstETH
        await executeSwap('base', address.base.wsteth, address.base.weth, swapAmount.toString(), PK, 'kyberswap', '0.3', false, true);
        
        // Check position again after swap
        const updatedPositionData = await checkPosition('base', address.base.wsteth, address.base.weth, PK);
        const newPosition = determinePosition(updatedPositionData);
        position = newPosition;
        
        // Log whether the resulting position is desired
        if (newPosition === 'token2') {
          console.log(`✅ Correct position 'token2' (WETH) after swap`);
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
    if (position === 'token1' && ratio <= mu) {
      console.log('🛑 Close LONG wstETH; ratio reverted to µ');
      // Swap half of wstETH for WETH to return to neutral
      try {
        const halfAmount = ethers.parseUnits(positionData.token1Balance, 18) / 2n;
        await executeSwap('base', address.base.wsteth, address.base.weth, halfAmount.toString(), PK, 'kyberswap', '1.0', false, true);
        
        // Check position again after swap
        const updatedPositionData = await checkPosition('base', address.base.wsteth, address.base.weth, PK);
        const newPosition = determinePosition(updatedPositionData);
        position = newPosition;
        
        // Log whether the resulting position is desired
        if (newPosition === null) {
          console.log(`✅ Correct position 'null' (neutral) after swap`);
        } else {
          console.log(`❌ Incorrect position '${newPosition}' after swap - expected 'null' (neutral)`);
        }
        console.log(`[Signal] Position after exit swap: ${position}`);
      } catch (error) {
        console.error('[Signal] Failed to execute exit swap:', error);
      }
    } else if (position === 'token2' && ratio >= mu) {
      console.log('🛑 Close LONG ETH; ratio reverted to µ');
      // Swap half of WETH for wstETH to return to neutral
      try {
        const halfAmount = ethers.parseUnits(positionData.token2Balance, 18) / 2n;
        await executeSwap('base', address.base.weth, address.base.wsteth, halfAmount.toString(), PK, 'kyberswap', '1.0', false, true);
        
        // Check position again after swap
        const updatedPositionData = await checkPosition('base', address.base.wsteth, address.base.weth, PK);
        const newPosition = determinePosition(updatedPositionData);
        position = newPosition;
        
        // Log whether the resulting position is desired
        if (newPosition === null) {
          console.log(`✅ Correct position 'null' (neutral) after swap`);
        } else {
          console.log(`❌ Incorrect position '${newPosition}' after swap - expected 'null' (neutral)`);
        }
        console.log(`[Signal] Position after exit swap: ${position}`);
      } catch (error) {
        console.error('[Signal] Failed to execute exit swap:', error);
      }
    }
  }
}

/**
 * Check user's token balances and return both balances.
 * @param {string} chain - The blockchain network (e.g., 'mainnet', 'base')
 * @param {string} token1Address - Address of first token
 * @param {string} token2Address - Address of second token  
 * @param {string} userAddress - User's wallet address
 * @returns {Promise<{token1Balance: string, token2Balance: string, token1Symbol: string, token2Symbol: string}>} - Object with both token balances and symbols
 */
export async function checkPosition(chain, token1Address, token2Address, userAddress) {
  try {
    // ERC20 ABI for balanceOf function
    const erc20Abi = [
      "function balanceOf(address owner) view returns (uint256)",
      "function decimals() view returns (uint8)",
      "function symbol() view returns (string)"
    ];

    // Get provider based on chain
    const chainRpcUrl = rpcUrl[chain];
    if (!chainRpcUrl) {
      throw new Error(`No RPC URL configured for chain: ${chain}. Available chains: ${Object.keys(rpcUrl).join(', ')}`);
    }
    const provider = new ethers.JsonRpcProvider(chainRpcUrl);
    
    // Create contract instances
    const token1Contract = new ethers.Contract(token1Address, erc20Abi, provider);
    const token2Contract = new ethers.Contract(token2Address, erc20Abi, provider);

    // Get balances and token info
    const [balance1, balance2, decimals1, decimals2, symbol1, symbol2] = await Promise.all([
      token1Contract.balanceOf(userAddress),
      token2Contract.balanceOf(userAddress),
      token1Contract.decimals(),
      token2Contract.decimals(),
      token1Contract.symbol(),
      token2Contract.symbol()
    ]);

    // Convert to human readable format
    const balance1Formatted = ethers.formatUnits(balance1, decimals1);
    const balance2Formatted = ethers.formatUnits(balance2, decimals2);

    // Log balances
    console.log(`[Position Check] ${symbol1} balance: ${balance1Formatted}`);
    console.log(`[Position Check] ${symbol2} balance: ${balance2Formatted}`);

    // Return both balances and symbols
    return {
      token1Balance: balance1Formatted,
      token2Balance: balance2Formatted,
      token1Symbol: symbol1,
      token2Symbol: symbol2
    };

  } catch (error) {
    console.error('[Position Check] Error checking balances:', error);
    return {
      token1Balance: '0',
      token2Balance: '0',
      token1Symbol: 'UNKNOWN',
      token2Symbol: 'UNKNOWN'
    };
  }
}