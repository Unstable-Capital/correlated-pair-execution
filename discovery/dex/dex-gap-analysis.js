#!/usr/bin/env node

/**
 * DEX Coverage Gap Analysis
 *
 * Compares our on-chain DEX TVL against three external providers (DeFiLlama,
 * GeckoTerminal, DexScreener) to identify DEXes we're missing or under-reporting.
 *
 * Algorithm per pair:
 *   For each DEX reported by any external provider:
 *     - Compare external TVL vs our TVL for that DEX
 *     - Flag if diff > $100K AND diff > 20% of max(ours, theirs)
 *     - If we have 0 for that DEX, treat as full gap
 *     - If they have 0 but we don't, skip (we may have better data)
 *
 * Output:
 *   1. Per-pair breakdown showing per-DEX diffs
 *   2. Per-chain summary: total diff and TVL by DEX (sorted by gap size)
 *
 * Usage:
 *   node scripts/dex-gap-analysis.js [path-to-merged-dir]
 *   node scripts/dex-gap-analysis.js                        # uses latest
 */

import fs from 'fs';
import path from 'path';

const MIN_DIFF_USD = 100_000;
const MIN_DIFF_PCT = 0.20;

// ─── Name normalization ──────────────────────────────────────

/**
 * Normalize our adapter DEX names to a canonical form for comparison.
 * Maps various adapter output names to a stable key.
 */
const OUR_DEX_CANONICAL = {
  'uniswap-v3': 'uniswap-v3',
  'uniswap-v4': 'uniswap-v4',
  'uniswap-v2': 'uniswap-v2',
  'uniswap-v2-family': 'uniswap-v2',
  'sushiswap': 'sushiswap',
  'sushiswap-v3': 'sushiswap',
  'aerodrome-stable': 'aerodrome',
  'aerodrome-volatile': 'aerodrome',
  'aerodrome': 'aerodrome',
  'aerodrome-slipstream': 'aerodrome-slipstream',
  'pancakeswap-v3': 'pancakeswap-v3',
  'camelot': 'camelot',
  'curve': 'curve',
  'fluid-dex': 'fluid-dex',
  'balancer-v2': 'balancer',
  'balancer-v3': 'balancer',
  'balancer': 'balancer',
};

/**
 * Map DeFiLlama protocol names to canonical DEX names.
 */
const DEFILLAMA_CANONICAL = {
  'uniswap-v3': 'uniswap-v3',
  'uniswap-v4': 'uniswap-v4',
  'uniswap-v2': 'uniswap-v2',
  'sushiswap': 'sushiswap',
  'sushiswap-v3': 'sushiswap',
  'aerodrome-v1': 'aerodrome',
  'aerodrome-slipstream': 'aerodrome-slipstream',
  'pancakeswap-amm-v3': 'pancakeswap-v3',
  'camelot-v3': 'camelot',
  'camelot-v2': 'camelot',
  'curve-dex': 'curve',
  'fluid-dex': 'fluid-dex',
  'balancer-v2': 'balancer',
  'balancer-v3': 'balancer',
};

/**
 * Map GeckoTerminal DEX IDs (prefix-matched) to canonical names.
 */
const GECKO_PREFIXES = [
  ['uniswap_v3', 'uniswap-v3'],
  ['uniswap_v4', 'uniswap-v4'],
  ['uniswap_v2', 'uniswap-v2'],
  ['sushiswap_v3', 'sushiswap'],
  ['sushiswap', 'sushiswap'],
  ['aerodrome_slipstream', 'aerodrome-slipstream'],
  ['aerodrome', 'aerodrome'],
  ['pancakeswap_v3', 'pancakeswap-v3'],
  ['camelot', 'camelot'],
  ['curve', 'curve'],
  ['fluid', 'fluid-dex'],
  ['balancer_v2', 'balancer'],
  ['balancer', 'balancer'],
];

/**
 * Map DexScreener dexId to canonical names.
 */
const DEXSCREENER_CANONICAL = {
  'uniswap': 'uniswap',  // DexScreener doesn't distinguish V2/V3/V4
  'sushiswap': 'sushiswap',
  'aerodrome': 'aerodrome',
  'pancakeswap': 'pancakeswap-v3',
  'camelot': 'camelot',
  'curve': 'curve',
  'fluid': 'fluid-dex',
  'balancer': 'balancer',
};

function canonicalizeOurs(dexName) {
  return OUR_DEX_CANONICAL[dexName] ?? dexName;
}

function canonicalizeDefillama(protocol) {
  return DEFILLAMA_CANONICAL[protocol] ?? protocol;
}

function canonicalizeGecko(protocol) {
  for (const [prefix, canonical] of GECKO_PREFIXES) {
    if (protocol.startsWith(prefix)) return canonical;
  }
  return protocol;
}

function canonicalizeDexScreener(dexId) {
  return DEXSCREENER_CANONICAL[dexId] ?? dexId;
}

// ─── Analysis ────────────────────────────────────────────────

function analyzePair(candidate) {
  // Build our per-DEX TVL
  const ourByDex = new Map();
  for (const pool of (candidate.dexPools ?? [])) {
    const canonical = canonicalizeOurs(pool.dex);
    ourByDex.set(canonical, (ourByDex.get(canonical) ?? 0) + (pool.tvlUsd ?? 0));
  }

  // Build external per-DEX TVL from each source
  const externalByDex = new Map(); // canonical → { defillama, gecko, dexscreener }

  // DeFiLlama
  const dlPools = candidate.defillamaComparison?.topPools ?? [];
  for (const pool of dlPools) {
    const canonical = canonicalizeDefillama(pool.protocol);
    if (!externalByDex.has(canonical)) externalByDex.set(canonical, {});
    const entry = externalByDex.get(canonical);
    entry.defillama = (entry.defillama ?? 0) + (pool.tvlUsd ?? 0);
  }

  // GeckoTerminal
  const geckoPools = candidate.geckoTerminalComparison?.pools ?? [];
  for (const pool of geckoPools) {
    const canonical = canonicalizeGecko(pool.protocol);
    if (!externalByDex.has(canonical)) externalByDex.set(canonical, {});
    const entry = externalByDex.get(canonical);
    entry.gecko = (entry.gecko ?? 0) + (pool.tvlUsd ?? 0);
  }

  // DexScreener
  const dsPools = candidate.dexScreenerComparison?.pools ?? [];
  for (const pool of dsPools) {
    const canonical = canonicalizeDexScreener(pool.dexId);
    if (!externalByDex.has(canonical)) externalByDex.set(canonical, {});
    const entry = externalByDex.get(canonical);
    entry.dexscreener = (entry.dexscreener ?? 0) + (pool.liquidityUsd ?? 0);
  }

  // Compare: for each DEX seen externally, check against ours
  const diffs = [];
  const allDexes = new Set([...externalByDex.keys()]);

  for (const dex of allDexes) {
    const ext = externalByDex.get(dex) ?? {};
    const ourTvl = ourByDex.get(dex) ?? 0;

    // DexScreener uses generic "uniswap" — split comparison across our v2/v3/v4
    // For now, if dex is "uniswap" (DexScreener only), compare against sum of our uniswap-v2 + v3 + v4
    let effectiveOurTvl = ourTvl;
    if (dex === 'uniswap') {
      effectiveOurTvl = (ourByDex.get('uniswap-v2') ?? 0) +
                        (ourByDex.get('uniswap-v3') ?? 0) +
                        (ourByDex.get('uniswap-v4') ?? 0);
    }

    // Take the max external TVL across sources
    const extTvl = Math.max(ext.defillama ?? 0, ext.gecko ?? 0, ext.dexscreener ?? 0);

    // Skip if external is 0 (we may have better data)
    if (extTvl === 0) continue;

    const diff = extTvl - effectiveOurTvl;
    const maxVal = Math.max(extTvl, effectiveOurTvl);
    const pctDiff = maxVal > 0 ? diff / maxVal : 0;

    if (diff > MIN_DIFF_USD && pctDiff > MIN_DIFF_PCT) {
      diffs.push({
        dex,
        ourTvl: effectiveOurTvl,
        defillama: ext.defillama ?? 0,
        gecko: ext.gecko ?? 0,
        dexscreener: ext.dexscreener ?? 0,
        bestExternal: extTvl,
        diff,
        pctDiff,
      });
    }
  }

  return diffs;
}

function fmtUsd(val) {
  if (val >= 1e9) return `$${(val / 1e9).toFixed(2)}B`;
  if (val >= 1e6) return `$${(val / 1e6).toFixed(2)}M`;
  if (val >= 1e3) return `$${(val / 1e3).toFixed(0)}K`;
  return `$${val.toFixed(0)}`;
}

function fmtPct(val) {
  return `${(val * 100).toFixed(0)}%`;
}

// ─── Main ────────────────────────────────────────────────────

const snapshotDir = process.argv[2] || 'discovery/snapshots/latest';
const resolvedDir = fs.lstatSync(snapshotDir).isSymbolicLink()
  ? fs.readlinkSync(snapshotDir)
  : snapshotDir;

const basePath = fs.lstatSync(snapshotDir).isSymbolicLink()
  ? path.resolve(path.dirname(snapshotDir), resolvedDir)
  : snapshotDir;

const chainFiles = fs.readdirSync(basePath)
  .filter(f => f.endsWith('.json') && !f.includes('_'))
  .sort();

if (chainFiles.length === 0) {
  console.error(`No merged chain snapshots found in ${basePath}`);
  process.exit(1);
}

console.log(`# DEX Coverage Gap Analysis\n`);
console.log(`Source: ${basePath}`);
console.log(`Thresholds: >${fmtUsd(MIN_DIFF_USD)} AND >${fmtPct(MIN_DIFF_PCT)} difference\n`);

// Global summary across all chains
const globalDexSummary = new Map(); // dex → { totalDiff, totalExternal, pairCount }

for (const file of chainFiles) {
  const chain = file.replace('.json', '');
  const data = JSON.parse(fs.readFileSync(path.join(basePath, file), 'utf8'));

  console.log(`\n## ${chain.toUpperCase()}\n`);

  // Per-chain DEX summary
  const chainDexSummary = new Map();
  const pairDiffs = [];

  for (const candidate of data.candidates) {
    const diffs = analyzePair(candidate);
    if (diffs.length === 0) continue;

    pairDiffs.push({ pair: candidate.pair, category: candidate.category, diffs });

    for (const d of diffs) {
      if (!chainDexSummary.has(d.dex)) {
        chainDexSummary.set(d.dex, { totalDiff: 0, totalExternal: 0, pairCount: 0, pairs: [] });
      }
      const s = chainDexSummary.get(d.dex);
      s.totalDiff += d.diff;
      s.totalExternal += d.bestExternal;
      s.pairCount++;
      s.pairs.push(candidate.pair);

      if (!globalDexSummary.has(d.dex)) {
        globalDexSummary.set(d.dex, { totalDiff: 0, totalExternal: 0, pairCount: 0, chains: new Set() });
      }
      const g = globalDexSummary.get(d.dex);
      g.totalDiff += d.diff;
      g.totalExternal += d.bestExternal;
      g.pairCount++;
      g.chains.add(chain);
    }
  }

  // Per-pair details
  if (pairDiffs.length === 0) {
    console.log('No significant gaps found.\n');
    continue;
  }

  // Sort pairs by total diff descending
  pairDiffs.sort((a, b) => {
    const aDiff = a.diffs.reduce((s, d) => s + d.diff, 0);
    const bDiff = b.diffs.reduce((s, d) => s + d.diff, 0);
    return bDiff - aDiff;
  });

  console.log(`### Per-Pair Gaps (${pairDiffs.length} pairs with gaps)\n`);
  console.log('| Pair | DEX | Ours | DeFiLlama | Gecko | DexScreener | Gap | Gap % |');
  console.log('|------|-----|------|-----------|-------|-------------|-----|-------|');

  for (const { pair, diffs } of pairDiffs) {
    for (const d of diffs.sort((a, b) => b.diff - a.diff)) {
      const oursStr = d.ourTvl > 0 ? fmtUsd(d.ourTvl) : '-';
      const dlStr = d.defillama > 0 ? fmtUsd(d.defillama) : '-';
      const gkStr = d.gecko > 0 ? fmtUsd(d.gecko) : '-';
      const dsStr = d.dexscreener > 0 ? fmtUsd(d.dexscreener) : '-';
      console.log(`| ${pair} | ${d.dex} | ${oursStr} | ${dlStr} | ${gkStr} | ${dsStr} | ${fmtUsd(d.diff)} | ${fmtPct(d.pctDiff)} |`);
    }
  }

  // Chain summary
  console.log(`\n### ${chain.toUpperCase()} Summary — Gap by DEX\n`);
  console.log('| DEX | Total Gap | External TVL | Pairs | Gap % | Top Pairs |');
  console.log('|-----|-----------|-------------|-------|-------|-----------|');

  const sorted = [...chainDexSummary.entries()].sort((a, b) => b[1].totalDiff - a[1].totalDiff);
  for (const [dex, s] of sorted) {
    const pct = s.totalExternal > 0 ? s.totalDiff / s.totalExternal : 0;
    const topPairs = s.pairs.slice(0, 5).join(', ');
    console.log(`| ${dex} | ${fmtUsd(s.totalDiff)} | ${fmtUsd(s.totalExternal)} | ${s.pairCount} | ${fmtPct(pct)} | ${topPairs} |`);
  }
  console.log('');
}

// Global summary
console.log(`\n## GLOBAL SUMMARY — All Chains\n`);
console.log('| DEX | Total Gap | External TVL | Pairs | Gap % | Chains |');
console.log('|-----|-----------|-------------|-------|-------|--------|');

const globalSorted = [...globalDexSummary.entries()].sort((a, b) => b[1].totalDiff - a[1].totalDiff);
for (const [dex, s] of globalSorted) {
  const pct = s.totalExternal > 0 ? s.totalDiff / s.totalExternal : 0;
  const chains = [...s.chains].sort().join(', ');
  console.log(`| ${dex} | ${fmtUsd(s.totalDiff)} | ${fmtUsd(s.totalExternal)} | ${s.pairCount} | ${fmtPct(pct)} | ${chains} |`);
}

const totalGap = globalSorted.reduce((s, [, v]) => s + v.totalDiff, 0);
const totalExt = globalSorted.reduce((s, [, v]) => s + v.totalExternal, 0);
console.log(`| **TOTAL** | **${fmtUsd(totalGap)}** | **${fmtUsd(totalExt)}** | | **${fmtPct(totalExt > 0 ? totalGap / totalExt : 0)}** | |`);
console.log('');
