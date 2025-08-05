import jStat from 'jstat';
import { ethers } from 'ethers';
import fs from 'fs';
import { fetchParams } from '../config/signalConfig.js';
import { rpcUrl } from '../config/rpcConfig.js';
import { address } from '../config/addressConfig.js';
import { PK } from '../config/walletConfig.js';

// Placeholder: configure provider, signer, and contract instances
// const provider = new ethers.providers.JsonRpcProvider(RPC_URL_BASE);
// const signer   = provider.getSigner(ADDRESS);
// const uniswapContract = new ethers.Contract(UNI_POOL_ADDRESS, UNI_POOL_ABI, signer);
// const lidoContract    = new ethers.Contract(LIDO_ADDRESS, LIDO_ABI, signer);

let position = null;   // 'long_wsteth' or 'long_eth' or null
let entryRatio = null; // ratio at entry

let RATIO_FILE = process.env.RATIO_FILE || 'ratioHistory.ndjson';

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
    .filter(r => r.timestamp > cutoff) // filtered to 10080 records if window is 7 days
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

  // One sided strategy: long wsteth only
  // TODO: for a two sided strategy, we need to enable shorting via borrowing

  // Check wether we have a wsteth position
  position = await checkPosition('base', address.base.wsteth, address.base.weth, PK);
  console.log(`[Signal] position=${position}`);

  // If we don't have a wsteth long position and the ratio is above threshold, open a long position
  if (!position && ratio > thresholdHigh) {
    console.log('➡️ Open LONG wstETH');
    position = 'long_wsteth';
    entryRatio = ratio;
    // TODO: await uniswapContract.swapExactTokensForTokens(...);
  } else if (position && ratio <= mu) {
    // If we have a wsteth long position and the ratio is below mean, close the position
    console.log('➡️ Close LONG wstETH');
    position = null;
    // TODO: await uniswapContract.swapExactTokensForTokens(...);
  }

  // // entry / exit logic
  // if (!position) {
  //   if (ratio > thresholdHigh) {
  //     console.log('➡️ Open LONG wstETH');
  //     position = 'long_wsteth';
  //     entryRatio = ratio;
  //     // TODO: await uniswapContract.swapExactTokensForTokens(...);
  //   } else if (ratio < thresholdLow) {
  //     console.log('➡️ Open LONG ETH');
  //     position = 'long_eth';
  //     entryRatio = ratio;
  //     // TODO: await lidoContract.deposit(...);
  //   }
  // } else {
  //   // exit on mean reversion
  //   if (position === 'long_wsteth' && ratio <= mu) {
  //     console.log('🛑 Close LONG wstETH; ratio reverted to µ');
  //     // TODO: await uniswapContract.swapTokensForExactTokens(...);
  //     position = null;
  //   } else if (position === 'long_eth' && ratio >= mu) {
  //     console.log('🛑 Close LONG ETH; ratio reverted to µ');
  //     // TODO: await lidoContract.withdraw(...);
  //     position = null;
  //   }
  // }
}

/**
 * Check user's token balances and compare them.
 * @param {string} chain - The blockchain network (e.g., 'mainnet', 'base')
 * @param {string} token1Address - Address of first token
 * @param {string} token2Address - Address of second token  
 * @param {string} userAddress - User's wallet address
 * @returns {Promise<boolean>} - True if token1 balance > token2 balance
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

    // Compare balances
    const isToken1Greater = balance1 > balance2;
    console.log(`[Position Check] ${symbol1} > ${symbol2}: ${isToken1Greater}`);

    return isToken1Greater;

  } catch (error) {
    console.error('[Position Check] Error checking balances:', error);
    return false;
  }
}