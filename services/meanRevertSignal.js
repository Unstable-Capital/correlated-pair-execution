import jStat from 'jstat';
import { ethers } from 'ethers';
import { fetchParams } from '../config/signalConfig.js';

// Placeholder: configure provider, signer, and contract instances
// const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
// const signer   = provider.getSigner(ADDRESS);
// const uniswapContract = new ethers.Contract(UNI_POOL_ADDRESS, UNI_POOL_ABI, signer);
// const lidoContract    = new ethers.Contract(LIDO_ADDRESS, LIDO_ABI, signer);

let position = null;   // 'long_wsteth' or 'long_eth' or null
let entryRatio = null; // ratio at entry

/**
 * Compute high/low thresholds and mean from historical ratio distribution.
 * @param {Array} cleanData   - minute-aligned merged data
 * @param {Number} windowDays - lookback window in days
 * @param {Number} highPct    - upper percentile (e.g. 95)
 * @param {Number} lowPct     - lower percentile (e.g. 5)
 * @returns {{mu: Number, thresholdHigh: Number, thresholdLow: Number, sortedRatios: Number[]}}
 */
export function computeThresholds(cleanData, windowDays, highPct, lowPct) {
  const now = cleanData[cleanData.length - 1].timestamp;
  const cutoff = now - windowDays * 24 * 60; // minutes

  const sortedRatios = cleanData
    .filter(r => r.timestamp >= cutoff)
    .map(r => r.lidoPrice / r.price)
    .sort((a,b) => a - b);
  if (sortedRatios.length < 2) {
    console.log('[Signal] Insufficient history for threshold window');
    return { mu: null, thresholdHigh: null, thresholdLow: null, sortedRatios: null };
  }

  const mu = jStat.mean(sortedRatios);
  const sigma = jStat.stdev(sortedRatios, true);
  const thresholdHigh = jStat.normal.inv(highPct / 100, mu, sigma);
  const thresholdLow  = jStat.normal.inv(lowPct  / 100, mu, sigma);

  console.log(
    `[Signal] ${sortedRatios.length} ratios in signal window of ${windowDays} days, µ=${mu.toFixed(4)}, ` +
    `low(${lowPct}%)=${thresholdLow.toFixed(4)}, high(${highPct}%)=${thresholdHigh.toFixed(4)}`
  );
  return { mu, thresholdHigh, thresholdLow, sortedRatios };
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
  const { mu, thresholdHigh, thresholdLow, sortedRatios } = computeThresholds(
    cleanData, windowDays, highPct, lowPct
  );
  if (mu === null) return;

  // compute current ratio & percentile
  const ratio = sortedRatios[sortedRatios.length - 1];
  const rank = sortedRatios.findIndex(v => v >= ratio);
  const pct = (rank / sortedRatios.length) * 100;
  console.log(`[Signal] current price ratio=${ratio.toFixed(4)}, percentile=${pct.toFixed(1)}%`);

  // entry / exit logic
  if (!position) {
    if (ratio > thresholdHigh) {
      console.log('➡️ Open LONG wstETH');
      position = 'long_wsteth';
      entryRatio = ratio;
      // TODO: await uniswapContract.swapExactTokensForTokens(...);
    } else if (ratio < thresholdLow) {
      console.log('➡️ Open LONG ETH');
      position = 'long_eth';
      entryRatio = ratio;
      // TODO: await lidoContract.deposit(...);
    }
  } else {
    // exit on mean reversion
    if (position === 'long_wsteth' && ratio <= mu) {
      console.log('🛑 Close LONG wstETH; ratio reverted to µ');
      // TODO: await uniswapContract.swapTokensForExactTokens(...);
      position = null;
    } else if (position === 'long_eth' && ratio >= mu) {
      console.log('🛑 Close LONG ETH; ratio reverted to µ');
      // TODO: await lidoContract.withdraw(...);
      position = null;
    }
  }
}
