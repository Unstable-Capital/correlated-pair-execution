/**
 * Post-processing for simulation results.
 *
 * Reads NDJSON output from runSimulation and produces:
 *   1. Per-config trades CSV
 *   2. Per-config entry signals CSV
 *   3. Strategy summary CSV (strategy_summary_all.csv)
 *   4. Quarterly summary CSV (quarterly_summary.csv)
 *   5. Plot data JSON (plot_data.json per config)
 */

import fs from 'fs';
import path from 'path';

/**
 * Summarize a single config's results and write output files.
 *
 * @param {Object} params
 * @param {string} params.windowDir - Output directory for this window
 * @param {string} params.windowLabel - e.g. "7d" or "50400b"
 * @param {string} params.bpsLabel - e.g. "10bps"
 * @param {number} params.execDelay
 * @param {Array} params.trades
 * @param {Array} params.entrySignals
 */
export function writeConfigResults(params) {
  const {
    windowDir, windowLabel, bpsLabel, execDelay,
    trades, entrySignals,
  } = params;

  fs.mkdirSync(windowDir, { recursive: true });
  const prefix = `twap_${windowLabel}_${bpsLabel}_d${execDelay}`;

  // Write trades CSV
  if (trades.length > 0) {
    const tradesPath = path.join(windowDir, `${prefix}_trades.csv`);
    writeCsv(tradesPath, trades);
  }

  // Write entry signals CSV
  if (entrySignals.length > 0) {
    const signalsPath = path.join(windowDir, `${prefix}_entry_signals.csv`);
    writeCsv(signalsPath, entrySignals);
  }
}

/**
 * Write plot data JSON for a single config.
 *
 * @param {Object} params
 * @param {string} params.windowDir
 * @param {string} params.windowLabel
 * @param {string} params.bpsLabel
 * @param {number} params.execDelay
 * @param {number} params.twapDays
 * @param {number} params.thresholdBps
 * @param {Array} params.trades
 * @param {Array} params.entrySignals
 * @param {number} params.blockSignalCount
 * @param {Array} params.timeseries - [{ timestamp, ratio, twap }, ...] (downsampled every 100th)
 * @param {Object} params.monthlyStats
 */
export function writePlotData(params) {
  const {
    windowDir, windowLabel, bpsLabel, execDelay,
    twapDays, thresholdBps, token0, token1, dex,
    trades, entrySignals, blockSignalCount,
    timeseries, monthlyStats,
  } = params;

  const plotData = {
    timeseries: timeseries || [],
    trades,
    entry_signals: entrySignals,
    monthly_stats: monthlyStats || {},
    twap_days: twapDays,
    threshold_bps: thresholdBps,
    exec_delay: execDelay,
    block_signal_count: blockSignalCount,
    token0: token0 || '',
    token1: token1 || '',
    dex: dex || '',
  };

  const plotPath = path.join(windowDir, `${windowLabel}_${bpsLabel}_d${execDelay}_plot_data.json`);
  fs.writeFileSync(plotPath, JSON.stringify(plotData));
}

/**
 * Compute monthly statistics for trades (matching Python calculate_monthly_stats).
 *
 * @param {Array} trades
 * @param {Array} entrySignals
 * @param {Object} blockSignalsByMonth - { "YYYY-MM": { total, short, long } }
 * @returns {{ overall: Array, short: Array, long: Array }}
 */
export function calculateMonthlyStats(trades, entrySignals, blockSignalsByMonth) {
  const overall = calcStatsForSubset(trades, entrySignals, blockSignalsByMonth, null);
  const short = calcStatsForSubset(trades, entrySignals, blockSignalsByMonth, 'short');
  const long = calcStatsForSubset(trades, entrySignals, blockSignalsByMonth, 'long');
  return { overall, short, long };
}

function calcStatsForSubset(trades, entrySignals, blockSignalsByMonth, direction) {
  const filteredTrades = direction ? trades.filter(t => t.direction === direction) : trades;
  const filteredSignals = direction ? entrySignals.filter(s => s.direction === direction) : entrySignals;

  // Group by month
  const months = new Set();
  for (const t of filteredTrades) {
    months.add(monthFromTimestamp(t.entry_timestamp));
  }
  for (const s of filteredSignals) {
    months.add(monthFromTimestamp(s.entry_timestamp));
  }
  if (blockSignalsByMonth) {
    for (const m of Object.keys(blockSignalsByMonth)) {
      months.add(m);
    }
  }

  const sortedMonths = [...months].sort();
  return sortedMonths.map(month => {
    const monthTrades = filteredTrades.filter(t => monthFromTimestamp(t.entry_timestamp) === month);
    const monthSignals = filteredSignals.filter(s => monthFromTimestamp(s.entry_timestamp) === month);
    const bpsValues = monthTrades.map(t => t.bps_return);
    const durations = monthTrades.map(t => t.duration_seconds / 60); // minutes

    // Block signal count for this month+direction
    const bsm = blockSignalsByMonth?.[month];
    const nBlockSignals = bsm
      ? (direction ? bsm[direction] ?? 0 : bsm.total ?? 0)
      : 0;

    return {
      month,
      n_block_signals: nBlockSignals,
      n_entry_signals: monthSignals.length,
      n_trades: monthTrades.length,
      avg_bps: bpsValues.length ? mean(bpsValues) : null,
      median_bps: bpsValues.length ? median(bpsValues) : null,
      annualized_pct: bpsValues.length ? annualize(bpsValues) : null,
      avg_duration_min: durations.length ? mean(durations) : null,
      median_duration_min: durations.length ? median(durations) : null,
      pct_positive: bpsValues.length ? (bpsValues.filter(b => b > 0).length / bpsValues.length) * 100 : null,
    };
  });
}

/**
 * Generate strategy summary row (one per config).
 *
 * @param {Object} params
 * @param {string} params.windowLabel
 * @param {number} params.thresholdBps
 * @param {number} params.execDelay
 * @param {Array} params.trades
 * @param {Array} params.entrySignals
 * @param {number} params.blockSignalCount
 * @returns {Object}
 */
export function strategySummaryRow(params) {
  const { pairName, windowLabel, thresholdBps, execDelay, trades, entrySignals, blockSignalCount } = params;
  const bpsValues = trades.map(t => t.bps_return);
  const durations = trades.map(t => t.duration_seconds / 3600); // hours

  const totalBps = bpsValues.length ? sum(bpsValues) : 0;
  return {
    pair: pairName || '',
    config: `${windowLabel}_${thresholdBps}bps_d${execDelay}`,
    window: windowLabel,
    threshold_bps: thresholdBps,
    exec_delay: execDelay,
    block_signals: blockSignalCount,
    entry_signals: entrySignals.length,
    trades: trades.length,
    long: trades.filter(t => t.direction === 'long').length,
    short: trades.filter(t => t.direction === 'short').length,
    avg_return_bps: bpsValues.length ? mean(bpsValues).toFixed(2) : '',
    total_return_bps: bpsValues.length ? totalBps.toFixed(2) : '',
    total_return_pct: bpsValues.length ? (totalBps / 10000 * 100).toFixed(1) : '',
    win_rate_pct: bpsValues.length ? ((bpsValues.filter(b => b > 0).length / bpsValues.length) * 100).toFixed(1) : '',
    avg_duration_hrs: durations.length ? mean(durations).toFixed(2) : '',
  };
}

/**
 * Generate quarterly summary rows for a config.
 */
export function quarterlySummaryRows(params) {
  const { pairName, windowLabel, thresholdBps, execDelay, trades, entrySignals, blockSignalCount } = params;
  const rows = [];

  // Group trades by quarter
  const quarterMap = new Map();
  for (const t of trades) {
    const q = quarterFromTimestamp(t.entry_timestamp);
    if (!quarterMap.has(q)) quarterMap.set(q, []);
    quarterMap.get(q).push(t);
  }

  // Group signals by quarter
  const signalQuarterMap = new Map();
  for (const s of entrySignals) {
    const q = quarterFromTimestamp(s.entry_timestamp);
    if (!signalQuarterMap.has(q)) signalQuarterMap.set(q, []);
    signalQuarterMap.get(q).push(s);
  }

  const allQuarters = new Set([...quarterMap.keys(), ...signalQuarterMap.keys()]);
  for (const quarter of [...allQuarters].sort()) {
    const qTrades = quarterMap.get(quarter) || [];
    const qSignals = signalQuarterMap.get(quarter) || [];
    const bpsValues = qTrades.map(t => t.bps_return);

    const totalBps = bpsValues.length ? sum(bpsValues) : 0;
    rows.push({
      pair: pairName || '',
      config: `${windowLabel}_${thresholdBps}bps_d${execDelay}`,
      window: windowLabel,
      threshold_bps: thresholdBps,
      exec_delay: execDelay,
      quarter,
      entry_signals: qSignals.length,
      trades: qTrades.length,
      avg_bps: bpsValues.length ? mean(bpsValues).toFixed(2) : '',
      total_bps: bpsValues.length ? totalBps.toFixed(2) : '',
      annualized_pct: bpsValues.length ? (totalBps / 10000 * 100 * 4).toFixed(1) : '',
      win_pct: bpsValues.length ? ((bpsValues.filter(b => b > 0).length / bpsValues.length) * 100).toFixed(1) : '',
    });
  }

  return rows;
}

/**
 * Write the final summary CSVs and quarterly markdown.
 */
export function writeSummaries(outputDir, strategySummaries, quarterlySummaries) {
  if (strategySummaries.length > 0) {
    writeCsv(path.join(outputDir, 'strategy_summary_all.csv'), strategySummaries);
  }
  if (quarterlySummaries.length > 0) {
    writeCsv(path.join(outputDir, 'quarterly_summary.csv'), quarterlySummaries);
    writeQuarterlySummaryMd(outputDir, strategySummaries, quarterlySummaries);
  }
}

/**
 * Generate quarterly_summary.md matching Python twap_quarterly.py format.
 *
 * Per-pair sections, each with pivoted tables:
 *   rows = window/threshold configs, columns = exec delays.
 *   Cell format: ann_pct% (block_signals, entry_signals, trades, avg_bps)
 *   One table per quarter + an "All Time" table.
 */
function writeQuarterlySummaryMd(outputDir, strategySummaries, quarterlySummaries) {
  function fmtK(n) {
    if (n === '—' || n === '' || n == null) return '—';
    const v = Number(n);
    if (isNaN(v)) return '—';
    return v >= 1000 ? `${(v / 1000).toFixed(0)}k` : String(v);
  }

  function fmtCell(annPct, blockSignals, entrySignals, trades, avgBps) {
    return `${Number(annPct).toFixed(1)}% (${fmtK(blockSignals)}, ${entrySignals}, ${trades}, ${Number(avgBps).toFixed(1)}bps)`;
  }

  // Group by pair
  const pairSet = new Set();
  for (const row of strategySummaries) pairSet.add(row.pair);
  const pairs = [...pairSet].sort();

  const lines = ['# Quarterly TWAP Strategy Summary', ''];

  for (const pairName of pairs) {
    lines.push(`---`, '', `# ${pairName}`, '');

    const pairStrategy = strategySummaries.filter(r => r.pair === pairName);
    const pairQuarterly = quarterlySummaries.filter(r => r.pair === pairName);

    // Discover configs, delays, quarters for this pair
    const configSet = new Map();
    const delaySet = new Set();
    const quarterSet = new Set();

    for (const row of pairQuarterly) {
      const base = `${row.window}/${row.threshold_bps}bps`;
      if (!configSet.has(base)) configSet.set(base, { window: row.window, threshold_bps: row.threshold_bps });
      delaySet.add(row.exec_delay);
      quarterSet.add(row.quarter);
    }

    const configs = [...configSet.entries()];
    const delays = [...delaySet].sort((a, b) => a - b);
    const quarters = [...quarterSet].sort();

    // Index data
    const qIndex = new Map();
    for (const row of pairQuarterly) {
      const base = `${row.window}/${row.threshold_bps}bps`;
      qIndex.set(`${base}|d${row.exec_delay}|${row.quarter}`, row);
    }
    const sIndex = new Map();
    for (const row of pairStrategy) {
      const base = `${row.window}/${row.threshold_bps}bps`;
      sIndex.set(`${base}|d${row.exec_delay}`, row);
    }

    const allPanels = ['All Time', ...quarters];

    for (const panel of allPanels) {
      lines.push(`## ${panel}`, '');
      const hdr = ['| Window |', ...delays.map(d => ` d${d} |`)].join('');
      const sep = ['|--------|', ...delays.map(() => '------|')].join('');
      lines.push(hdr, sep);

      for (const [label] of configs) {
        const cells = [`| ${label} |`];
        for (const delay of delays) {
          if (panel === 'All Time') {
            const sRow = sIndex.get(`${label}|d${delay}`);
            if (sRow && sRow.trades > 0) {
              cells.push(` ${fmtCell(sRow.total_return_pct, sRow.block_signals, sRow.entry_signals, sRow.trades, sRow.avg_return_bps)} |`);
            } else {
              cells.push(' — |');
            }
          } else {
            const qRow = qIndex.get(`${label}|d${delay}|${panel}`);
            if (qRow && qRow.trades > 0) {
              cells.push(` ${fmtCell(qRow.annualized_pct, '—', qRow.entry_signals, qRow.trades, qRow.avg_bps)} |`);
            } else {
              cells.push(' — |');
            }
          }
        }
        lines.push(cells.join(''));
      }
      lines.push('');
    }
  }

  fs.writeFileSync(path.join(outputDir, 'quarterly_summary.md'), lines.join('\n'));
}

// --- Helpers ---

function writeCsv(filePath, records) {
  if (records.length === 0) return;
  const headers = Object.keys(records[0]);
  const lines = [headers.join(',')];
  for (const r of records) {
    lines.push(headers.map(h => csvEscape(r[h])).join(','));
  }
  fs.writeFileSync(filePath, lines.join('\n') + '\n');
}

function csvEscape(val) {
  if (val === null || val === undefined) return '';
  const s = String(val);
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

function monthFromTimestamp(ts) {
  const d = new Date(ts * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function quarterFromTimestamp(ts) {
  const d = new Date(ts * 1000);
  const q = Math.ceil((d.getUTCMonth() + 1) / 3);
  return `${d.getUTCFullYear()}-Q${q}`;
}

function mean(arr) {
  if (arr.length === 0) return NaN;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function sum(arr) {
  return arr.reduce((a, b) => a + b, 0);
}

function median(arr) {
  if (arr.length === 0) return NaN;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function annualize(bpsValues) {
  // Annualize: (total bps for month) * 12 / 10000 * 100 — treat each month row as 1 month
  const totalBps = sum(bpsValues);
  return (totalBps / 10000) * 12 * 100;
}
