#!/usr/bin/env node
/**
 * Quote Deviation from Signal Mid-Price
 *
 * For threshold_entry-triggered quotes, computes the bps deviation of the best
 * aggregator quote output vs the theoretical output at signal-time mid-price.
 *
 * Output: one matrix per (pair, quote amount).
 *   Rows = windowBlocks, Columns = signalBps
 *   Cells = avg deviation per block offset, e.g. "-0.1, -0.3, -0.8 (3,3,3)"
 *
 * Negative = worse than mid-price (less output than mid-price implies).
 *
 * Usage:
 *   node scripts/dc-analysis/quoteDeviation.js                  # all pairs
 *   node scripts/dc-analysis/quoteDeviation.js base              # base pair only
 *   node scripts/dc-analysis/quoteDeviation.js dc_output/foo.ndjson  # specific file
 */

import fs from 'fs';
import path from 'path';

const DC_DIR = path.join(process.cwd(), 'dc_output');
const OUT_DIR = path.join(process.cwd(), 'docs', 'dc-analysis');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function wLabel(windowBlocks, blockTimeSec) {
  const sec = windowBlocks * blockTimeSec;
  if (sec >= 86400) return `${(sec / 86400).toFixed(0)}d`;
  if (sec >= 3600) return `${(sec / 3600).toFixed(0)}h`;
  if (sec >= 60) return `${(sec / 60).toFixed(0)}m`;
  return `${sec}s`;
}

/**
 * Compute ideal output at midPrice for a given swap direction.
 *
 * midPrice is always token1/token0 (Uniswap V3 convention).
 *
 * TOKEN1_TO_TOKEN0: input=token1, output=token0 → ideal = amountIn / midPrice
 * TOKEN0_TO_TOKEN1: input=token0, output=token1 → ideal = amountIn * midPrice
 */
function idealOutput(amountInWei, midPrice, swapDirection) {
  if (!midPrice) return null;
  const amountIn = Number(amountInWei);
  if (swapDirection === 'TOKEN1_TO_TOKEN0') return amountIn / midPrice;
  if (swapDirection === 'TOKEN0_TO_TOKEN1') return amountIn * midPrice;
  return null;
}

function deviationBps(actualWei, idealWei) {
  if (!idealWei || idealWei === 0) return null;
  return ((Number(actualWei) - idealWei) / idealWei) * 10000;
}

function bestOutput(quoteAdapters) {
  if (!quoteAdapters || quoteAdapters.length === 0) return null;
  let best = -Infinity;
  for (const a of quoteAdapters) {
    const v = Number(a.grossOutput);
    if (v > best) best = v;
  }
  return best === -Infinity ? null : best;
}

function fmtDev(v) {
  if (v == null) return '-';
  return v >= 0 ? `+${v.toFixed(2)}` : v.toFixed(2);
}

// ---------------------------------------------------------------------------
// Resolve input files
// ---------------------------------------------------------------------------

function resolveFiles(arg) {
  if (!arg || arg === 'base' || arg === 'ethereum' || arg === 'mainnet') {
    const chain = arg === 'mainnet' ? 'ethereum' : arg;
    let entries;
    try { entries = fs.readdirSync(DC_DIR); } catch { return []; }
    return entries
      .filter(f => f.endsWith('.ndjson') && !f.includes('_inject') && (!chain || f.startsWith(chain)))
      .map(f => path.join(DC_DIR, f));
  }
  return [path.resolve(arg)];
}

// ---------------------------------------------------------------------------
// Main analysis
// ---------------------------------------------------------------------------

function analyzeFile(filePath) {
  const fname = path.basename(filePath);
  const chain = fname.split('_')[0];
  const bt = chain === 'ethereum' ? 12 : 2; // block time seconds

  const raw = fs.readFileSync(filePath, 'utf8').split('\n').filter(l => l.trim());
  const records = raw.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

  // Find last legend
  let lastLegendIdx = -1;
  for (let i = 0; i < records.length; i++) {
    if (records[i].type === 'legend') lastLegendIdx = i;
  }
  if (lastLegendIdx === -1) return { chain, fname, error: 'No legend found' };

  const legend = records[lastLegendIdx];
  const session = records.slice(lastLegendIdx + 1);

  // 1. Build signal-block midPrice map from threshold_entry records
  //    All threshold_entries at the same block share the same currentMidPrice
  const signalMidPriceMap = {};
  for (const r of session) {
    if (r.type === 'threshold_entry' && r.currentMidPrice != null) {
      signalMidPriceMap[r.blockNumber] = r.currentMidPrice;
    }
  }

  // 2. Filter quotes triggered by threshold_entry
  const threshQuotes = session.filter(r => {
    if (r.type !== 'quote') return false;
    return (r.triggeredBy ?? []).some(t => t.quoteType === 'threshold_entry');
  });

  if (threshQuotes.length === 0) {
    return { chain, fname, error: 'No threshold_entry-triggered quotes found' };
  }

  // 3. For each quote, compute deviation and bucket by combo
  //    Key: `${windowBlocks}|${signalBps}|${offset}|${amount}`
  //    Value: array of deviation_bps
  const buckets = {};
  const allWindows = new Set();
  const allBps = new Set();
  const allOffsets = new Set();
  const allAmounts = new Set();
  let skipped = 0;

  for (const q of threshQuotes) {
    const midPrice = signalMidPriceMap[q.signalBlock];
    if (midPrice == null) { skipped++; continue; }

    const best = bestOutput(q.quotes);
    if (best == null) continue;

    const ideal = idealOutput(q.amount, midPrice, q.swapDirection);
    if (ideal == null) continue;

    const dev = deviationBps(best, ideal);
    if (dev == null) continue;

    const offset = q.blockOffset ?? 0;
    const amt = q.displayAmount ?? q.amount;
    allOffsets.add(offset);
    allAmounts.add(amt);

    // Add to each threshold_entry combo that triggered this quote
    for (const t of q.triggeredBy) {
      if (t.quoteType !== 'threshold_entry') continue;
      allWindows.add(t.windowBlocks);
      allBps.add(t.signalBps);
      const key = `${t.windowBlocks}|${t.signalBps}|${offset}|${amt}`;
      if (!buckets[key]) buckets[key] = [];
      buckets[key].push(dev);
    }
  }

  // 4. Build sorted lists
  const windows = [...allWindows].sort((a, b) => a - b);
  const bpsList = [...allBps].sort((a, b) => a - b);
  const offsets = [...allOffsets].sort((a, b) => a - b);
  const amounts = [...allAmounts].sort((a, b) => Number(a) - Number(b));

  return { chain, fname, bt, legend, windows, bpsList, offsets, amounts, buckets, skipped, totalThreshQuotes: threshQuotes.length };
}

function buildReport(results) {
  const out = [];
  const h = (level, text) => out.push(`${'#'.repeat(level)} ${text}`);
  const p = (text) => out.push(text);
  const blank = () => out.push('');

  h(1, 'Quote Deviation from Signal Mid-Price');
  p(`Generated: ${new Date().toISOString()}`);
  blank();
  p('Deviation = `(bestQuoteOutput - idealOutput) / idealOutput × 10000` bps.');
  p('Negative means worse (less output than mid-price implies). Only threshold_entry-triggered quotes.');
  blank();

  for (const r of results) {
    h(2, `${r.chain}: ${r.fname}`);
    blank();

    if (r.error) {
      p(`**${r.error}**`);
      blank();
      continue;
    }

    if (r.skipped > 0) {
      p(`_${r.skipped} quotes skipped (no signal midPrice found)._`);
      blank();
    }

    p(`Threshold-entry quotes analyzed: ${r.totalThreshQuotes}`);
    p(`Block offsets: ${r.offsets.join(', ')} (dcQuoteBlocksDefault=${r.legend.dcQuoteBlocksDefault})`);
    blank();

    // One table per amount
    for (const amt of r.amounts) {
      h(3, `Amount: ${amt}`);
      blank();

      // Header row: | Window | bps=4 | bps=5 | ... |
      const headerCells = r.bpsList.map(b => `bps=${b}`);
      p(`| Window | ${headerCells.join(' | ')} |`);
      p(`| ${['------', ...headerCells.map(() => '------')].join(' | ')} |`);

      for (const w of r.windows) {
        const label = `${w} (${wLabel(w, r.bt)})`;
        const cells = r.bpsList.map(bps => {
          // Collect per-offset data
          const devs = r.offsets.map(offset => {
            const key = `${w}|${bps}|${offset}|${amt}`;
            const arr = r.buckets[key];
            if (!arr || arr.length === 0) return { avg: null, n: 0 };
            const avg = arr.reduce((a, b) => a + b, 0) / arr.length;
            return { avg, n: arr.length };
          });

          // Skip if all empty
          if (devs.every(d => d.n === 0)) return '-';

          const avgParts = devs.map(d => fmtDev(d.avg));
          const nParts = devs.map(d => d.n);
          return `${avgParts.join(', ')} (${nParts.join(',')})`;
        });

        p(`| ${label} | ${cells.join(' | ')} |`);
      }
      blank();
    }
  }

  // Legend
  h(2, 'Reading the Tables');
  blank();
  p('Each cell shows: `dev_offset0, dev_offset1, dev_offset2 (n0,n1,n2)`');
  blank();
  p('- **dev**: average bps deviation of best aggregator quote from signal mid-price');
  p('- **n**: number of samples at that offset');
  p('- **Offset 0**: quote fetched at signal block (measures pure DEX spread)');
  p('- **Offset 1+**: quote fetched at later blocks (measures spread + execution delay cost)');
  p('- **Negative values**: quote output is worse than theoretical mid-price output (expected)');
  p('- **More negative at higher offsets**: price drift during delay increases cost');

  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const files = resolveFiles(process.argv[2]);
if (files.length === 0) {
  console.error('No DC output files found.');
  process.exit(1);
}

const results = files.map(f => analyzeFile(f));
const report = buildReport(results);

fs.mkdirSync(OUT_DIR, { recursive: true });
const ts = new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
const outPath = path.join(OUT_DIR, `quote_deviation_${ts}.md`);
fs.writeFileSync(outPath, report);

console.log(report);
console.log(`---\nWritten to: ${outPath}`);
