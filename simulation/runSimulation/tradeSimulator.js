/**
 * Trade simulator for TWAP mean-reversion strategy.
 *
 * Ports the dual state machine from the Python simulation's Rust extension
 * (signals.rs). Two parallel trackers per config:
 *   1. Trading state — produces Trade records with mid-price P&L
 *   2. Signal zone tracking — produces EntrySignal records
 *
 * Signal detection uses ratio vs TWAP bands.
 * Return calculation uses actual mid_price (with exec_delay offset).
 */

/**
 * Run signal detection and trade simulation for multiple configs on one TWAP array.
 *
 * Single pass over all blocks, updating each config's state machine per block.
 * This matches the Rust `run_multi_config` function exactly.
 *
 * @param {Object} data - Aligned arrays (same length, indexed by block position)
 * @param {BigInt64Array|Int32Array|number[]} data.blockNumbers
 * @param {Float64Array} data.ratios
 * @param {Float64Array} data.midPrices
 * @param {BigInt64Array|Int32Array|number[]} data.timestamps
 * @param {Float64Array} data.twap
 * @param {Array<{threshold_bps: number, exec_delay: number}>} configs
 * @returns {Array<ConfigResult>}
 */
export function runMultiConfig(data, configs) {
  const { blockNumbers, ratios, midPrices, timestamps, twap } = data;
  const n = ratios.length;

  // Initialize per-config state
  const states = configs.map(config => ({
    config,
    // Trading state
    position: null,       // null | 'long' | 'short'
    entryBlockIdx: 0,
    entryRatio: 0,
    entryMidPrice: 0,
    entryTwap: 0,
    // Signal zone tracking
    inSignalZone: null,   // null | 'long' | 'short'
    signalStartIdx: 0,
    signalStartRatio: 0,
    signalStartTwap: 0,
    // Results
    trades: [],
    entrySignals: [],
    blockSignalCount: 0,
    blockSignalsByMonth: {},  // { "YYYY-MM": { total: N, short: N, long: N } }
  }));

  for (let i = 1; i < n; i++) {
    if (isNaN(twap[i])) continue;

    const currentRatio = ratios[i];
    const currentTwap = twap[i];

    for (const state of states) {
      const threshold = state.config.threshold_bps / 10000;
      const upperBand = currentTwap * (1 + threshold);
      const lowerBand = currentTwap * (1 - threshold);
      const execDelay = state.config.exec_delay;

      const isAbove = currentRatio >= upperBand;
      const isBelow = currentRatio <= lowerBand;

      // Count block signals (total + per-month per-direction)
      if (isAbove || isBelow) {
        state.blockSignalCount++;
        const ts = Number(timestamps[i]);
        const d = new Date(ts * 1000);
        const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
        if (!state.blockSignalsByMonth[month]) {
          state.blockSignalsByMonth[month] = { total: 0, short: 0, long: 0 };
        }
        state.blockSignalsByMonth[month].total++;
        state.blockSignalsByMonth[month][isAbove ? 'short' : 'long']++;
      }

      // --- Entry signal tracking ---
      if (state.inSignalZone === null) {
        if (isAbove) {
          state.inSignalZone = 'short';
          state.signalStartIdx = i;
          state.signalStartRatio = currentRatio;
          state.signalStartTwap = currentTwap;
        } else if (isBelow) {
          state.inSignalZone = 'long';
          state.signalStartIdx = i;
          state.signalStartRatio = currentRatio;
          state.signalStartTwap = currentTwap;
        }
      } else if (state.inSignalZone === 'short') {
        if (!isAbove) {
          state.entrySignals.push({
            entry_block_idx: state.signalStartIdx,
            exit_block_idx: i,
            entry_block: Number(blockNumbers[state.signalStartIdx]),
            exit_block: Number(blockNumbers[i]),
            entry_timestamp: Number(timestamps[state.signalStartIdx]),
            exit_timestamp: Number(timestamps[i]),
            entry_ratio: state.signalStartRatio,
            exit_ratio: currentRatio,
            entry_twap: state.signalStartTwap,
            exit_twap: currentTwap,
            direction: 'short',
            mean_reverted: currentRatio <= currentTwap,
          });
          state.inSignalZone = null;
          // Check immediate entry into opposite zone
          if (isBelow) {
            state.inSignalZone = 'long';
            state.signalStartIdx = i;
            state.signalStartRatio = currentRatio;
            state.signalStartTwap = currentTwap;
          }
        }
      } else if (state.inSignalZone === 'long') {
        if (!isBelow) {
          state.entrySignals.push({
            entry_block_idx: state.signalStartIdx,
            exit_block_idx: i,
            entry_block: Number(blockNumbers[state.signalStartIdx]),
            exit_block: Number(blockNumbers[i]),
            entry_timestamp: Number(timestamps[state.signalStartIdx]),
            exit_timestamp: Number(timestamps[i]),
            entry_ratio: state.signalStartRatio,
            exit_ratio: currentRatio,
            entry_twap: state.signalStartTwap,
            exit_twap: currentTwap,
            direction: 'long',
            mean_reverted: currentRatio >= currentTwap,
          });
          state.inSignalZone = null;
          // Check immediate entry into opposite zone
          if (isAbove) {
            state.inSignalZone = 'short';
            state.signalStartIdx = i;
            state.signalStartRatio = currentRatio;
            state.signalStartTwap = currentTwap;
          }
        }
      }

      // --- Trading logic ---
      if (state.position === null) {
        if (isAbove) {
          const execIdx = Math.min(i + execDelay, n - 1);
          state.position = 'short';
          state.entryBlockIdx = i;
          state.entryRatio = currentRatio;
          state.entryMidPrice = midPrices[execIdx];
          state.entryTwap = currentTwap;
        } else if (isBelow) {
          const execIdx = Math.min(i + execDelay, n - 1);
          state.position = 'long';
          state.entryBlockIdx = i;
          state.entryRatio = currentRatio;
          state.entryMidPrice = midPrices[execIdx];
          state.entryTwap = currentTwap;
        }
      } else if (state.position === 'short') {
        if (currentRatio <= currentTwap) {
          const execIdx = Math.min(i + execDelay, n - 1);
          const exitMidPrice = midPrices[execIdx];
          const bpsReturn = state.entryMidPrice !== 0
            ? (state.entryMidPrice - exitMidPrice) / state.entryMidPrice * 10000
            : 0;

          state.trades.push({
            entry_block_idx: state.entryBlockIdx,
            exit_block_idx: i,
            entry_block: Number(blockNumbers[state.entryBlockIdx]),
            exit_block: Number(blockNumbers[i]),
            entry_timestamp: Number(timestamps[state.entryBlockIdx]),
            exit_timestamp: Number(timestamps[i]),
            entry_ratio: state.entryRatio,
            exit_ratio: currentRatio,
            entry_mid_price: state.entryMidPrice,
            exit_mid_price: exitMidPrice,
            entry_twap: state.entryTwap,
            exit_twap: currentTwap,
            direction: 'short',
            bps_return: bpsReturn,
            duration_seconds: Number(timestamps[i]) - Number(timestamps[state.entryBlockIdx]),
          });
          state.position = null;
        }
      } else if (state.position === 'long') {
        if (currentRatio >= currentTwap) {
          const execIdx = Math.min(i + execDelay, n - 1);
          const exitMidPrice = midPrices[execIdx];
          const bpsReturn = state.entryMidPrice !== 0
            ? (exitMidPrice - state.entryMidPrice) / state.entryMidPrice * 10000
            : 0;

          state.trades.push({
            entry_block_idx: state.entryBlockIdx,
            exit_block_idx: i,
            entry_block: Number(blockNumbers[state.entryBlockIdx]),
            exit_block: Number(blockNumbers[i]),
            entry_timestamp: Number(timestamps[state.entryBlockIdx]),
            exit_timestamp: Number(timestamps[i]),
            entry_ratio: state.entryRatio,
            exit_ratio: currentRatio,
            entry_mid_price: state.entryMidPrice,
            exit_mid_price: exitMidPrice,
            entry_twap: state.entryTwap,
            exit_twap: currentTwap,
            direction: 'long',
            bps_return: bpsReturn,
            duration_seconds: Number(timestamps[i]) - Number(timestamps[state.entryBlockIdx]),
          });
          state.position = null;
        }
      }
    }
  }

  // Emit unclosed signal zones at data end
  for (const state of states) {
    if (state.inSignalZone !== null) {
      const lastIdx = n - 1;
      state.entrySignals.push({
        entry_block_idx: state.signalStartIdx,
        exit_block_idx: lastIdx,
        entry_block: Number(blockNumbers[state.signalStartIdx]),
        exit_block: Number(blockNumbers[lastIdx]),
        entry_timestamp: Number(timestamps[state.signalStartIdx]),
        exit_timestamp: Number(timestamps[lastIdx]),
        entry_ratio: state.signalStartRatio,
        exit_ratio: ratios[lastIdx],
        entry_twap: state.signalStartTwap,
        exit_twap: twap[lastIdx],
        direction: state.inSignalZone,
        mean_reverted: false,
      });
    }
  }

  return states.map(s => ({
    threshold_bps: s.config.threshold_bps,
    exec_delay: s.config.exec_delay,
    trades: s.trades,
    entry_signals: s.entrySignals,
    block_signal_count: s.blockSignalCount,
    block_signals_by_month: s.blockSignalsByMonth,
  }));
}
