#!/usr/bin/env node

/**
 * Discovery Filter — filters merged snapshot candidates by configurable criteria.
 *
 * Reads a merged snapshot JSON, keeps only candidates that satisfy ALL provided
 * criteria in at least one DIRECTION, and writes the filtered snapshot (same schema)
 * to a new file. The output can be passed directly to render-markdown.py.
 *
 * Directional filtering:
 *   For a direction to be viable, ALL three protocol types must satisfy their
 *   respective criteria in that SAME direction:
 *     - Lending: at least one market in that direction passes all lending criteria
 *     - DEX: at least one pool passes all DEX criteria (pools are bidirectional)
 *     - Flash loan: at least one zero-fee provider for the DEBT token of that
 *       direction passes flash loan criteria
 *       - Forward (→): collateralize token0, borrow token1 → flash loan for token1
 *       - Reverse (←): collateralize token1, borrow token0 → flash loan for token0
 *
 *   A candidate passes if at least one direction is viable. The output includes
 *   a `qualifyingDirections` field (array of 'fwd'/'rev') for display.
 *
 * Usage:
 *   node discovery/filter-pairs.js --input snapshots/merged/latest/mainnet.json \
 *     --lending-min-ltv 90 \
 *     --lending-min-supply-usd 1000000 \
 *     --dex-min-pool-usd 1000000 \
 *     --dex-min-pool-share 50 \
 *     --flashloan-min-liquidity-usd 1000000
 *
 *   # Generate markdown from filtered output:
 *   python3 discovery/render-markdown.py filtered/mainnet.json -o filtered-report.md
 */

import fs from 'fs';
import path from 'path';

// ─── CLI Parsing ─────────────────────────────────────────────

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {
    input: null,
    output: null,
    minLtv: null,           // percent (e.g., 90 → 0.90)
    minSupplyTvl: null,     // USD
    minDexTvl: null,        // USD
    minDexTvlShare: null,   // percent (e.g., 50 → 0.50)
    minFlashLoanUsd: null,  // USD
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--input': case '-i':
        opts.input = args[++i];
        break;
      case '--output': case '-o':
        opts.output = args[++i];
        break;
      case '--lending-min-ltv':
        opts.minLtv = Number(args[++i]) / 100; // percent → decimal
        break;
      case '--lending-min-supply-usd':
        opts.minSupplyTvl = Number(args[++i]);
        break;
      case '--dex-min-pool-usd':
        opts.minDexTvl = Number(args[++i]);
        break;
      case '--dex-min-pool-share':
        opts.minDexTvlShare = Number(args[++i]) / 100; // percent → decimal
        break;
      case '--flashloan-min-liquidity-usd':
        opts.minFlashLoanUsd = Number(args[++i]);
        break;
      case '--help': case '-h':
        printHelp();
        process.exit(0);
        break;
      default:
        if (!opts.input && !args[i].startsWith('-')) {
          opts.input = args[i]; // positional arg = input file
        } else {
          console.error(`Unknown option: ${args[i]}`);
          process.exit(1);
        }
    }
  }

  if (!opts.input) {
    console.error('Error: --input is required');
    printHelp();
    process.exit(1);
  }

  return opts;
}

function printHelp() {
  console.log(`
Discovery Filter — filter merged snapshot by directional criteria

Usage:
  node discovery/filter-pairs.js --input <merged.json> [options]

Options:
  --input, -i <path>                   Merged snapshot JSON (required)
  --output, -o <path>                  Output file (default: auto-named alongside input)

  Lending criteria (at least one market in the qualifying direction must satisfy ALL):
    --lending-min-ltv <percent>        Min LTV % (e.g., 90). Uses eMode LTV if available.
    --lending-min-supply-usd <usd>     Min lending supply TVL in USD (e.g., 1000000)

  DEX criteria (at least one pool must satisfy ALL — pools are bidirectional):
    --dex-min-pool-usd <usd>           Min DEX pool TVL in USD (e.g., 1000000)
    --dex-min-pool-share <percent>     Min DEX pool share of pair's total DEX TVL (e.g., 50)

  Flash loan criteria (at least one zero-fee provider for the DEBT token must satisfy ALL):
    --flashloan-min-liquidity-usd <usd>  Min flash loan liquidity in USD (e.g., 1000000)

  --help, -h                           Show this help

Directional filtering:
  For a direction to be viable, lending + DEX + flash loan must ALL qualify
  in the SAME direction. Flash loan is checked for the debt token:
    → (forward): collateralize token0, borrow token1 → flash loan for token1
    ← (reverse): collateralize token1, borrow token0 → flash loan for token0

Output includes a 'qualifyingDirections' field per candidate for display:
  python3 discovery/render-markdown.py <filtered.json> -o report.md
`);
}

// ─── Direction Helpers ───────────────────────────────────────

/**
 * Parse a lending market's direction relative to the pair's token0/token1.
 * direction format: "TOKEN0_collateral_TOKEN1_debt"
 * Returns 'fwd' (collateralize token0) or 'rev' (collateralize token1).
 */
function parseDirection(market, token0Symbol) {
  if (!token0Symbol) return 'rev';
  const dir = market.direction ?? '';
  const collSym = dir.split('_collateral_')[0] ?? '';
  return collSym.toLowerCase() === token0Symbol.toLowerCase() ? 'fwd' : 'rev';
}

// ─── Directional Filters ─────────────────────────────────────

/**
 * Check if any lending markets in a specific direction satisfy all lending criteria.
 */
function hasQualifyingLending(markets, opts) {
  const { minLtv, minSupplyTvl } = opts;
  if (minLtv == null && minSupplyTvl == null) return true;

  return markets.some((m) => {
    const effectiveLtv = m.eModeLtv ?? m.ltv;
    if (minLtv != null && (effectiveLtv == null || effectiveLtv < minLtv)) return false;
    if (minSupplyTvl != null && (m.totalSupplyUsd == null || m.totalSupplyUsd < minSupplyTvl)) return false;
    return true;
  });
}

/**
 * Check if any DEX pool satisfies all DEX criteria (bidirectional).
 */
function hasQualifyingDex(candidate, opts) {
  const { minDexTvl, minDexTvlShare } = opts;
  if (minDexTvl == null && minDexTvlShare == null) return true;

  const pools = candidate.dexPools ?? [];
  const totalDexTvl = pools.reduce((sum, p) => sum + (p.tvlUsd ?? 0), 0);

  return pools.some((p) => {
    const tvl = p.tvlUsd ?? 0;
    if (minDexTvl != null && tvl < minDexTvl) return false;
    if (minDexTvlShare != null) {
      const share = totalDexTvl > 0 ? tvl / totalDexTvl : 0;
      if (share < minDexTvlShare) return false;
    }
    return true;
  });
}

/**
 * Check if any flash loan provider for a specific token satisfies criteria.
 */
function hasQualifyingFlashLoan(flashEntries, opts) {
  const { minFlashLoanUsd } = opts;
  if (minFlashLoanUsd == null) return true;
  if (!flashEntries || flashEntries.length === 0) return false;

  return flashEntries.some((entry) => {
    if (entry.fee && entry.fee > 0) return false; // zero-fee only
    const usd = entry.liquidityUsd;
    return usd != null && usd >= minFlashLoanUsd;
  });
}

/**
 * Determine which directions (fwd/rev) qualify for a candidate.
 * A direction qualifies only if ALL three protocol types pass in that direction.
 *
 * @returns {string[]} Array of qualifying directions ('fwd' and/or 'rev'), or empty
 */
function getQualifyingDirections(candidate, opts) {
  const token0Sym = candidate.token0?.symbol;
  const token1Sym = candidate.token1?.symbol;
  const flashLoan = candidate.flashLoan || {};
  const markets = candidate.lendingMarkets || [];

  // Split markets by direction
  const fwdMarkets = markets.filter((m) => parseDirection(m, token0Sym) === 'fwd');
  const revMarkets = markets.filter((m) => parseDirection(m, token0Sym) === 'rev');

  // DEX is bidirectional — compute once
  const dexOk = hasQualifyingDex(candidate, opts);

  const directions = [];

  // Forward (→): collateralize token0, borrow token1 → flash loan for token1
  if (dexOk
    && hasQualifyingLending(fwdMarkets, opts)
    && hasQualifyingFlashLoan(flashLoan[token1Sym], opts)) {
    directions.push('fwd');
  }

  // Reverse (←): collateralize token1, borrow token0 → flash loan for token0
  if (dexOk
    && hasQualifyingLending(revMarkets, opts)
    && hasQualifyingFlashLoan(flashLoan[token0Sym], opts)) {
    directions.push('rev');
  }

  return directions;
}

// ─── Main ────────────────────────────────────────────────────

function main() {
  const opts = parseArgs();

  // Resolve input path
  let inputPath = opts.input;
  if (!path.isAbsolute(inputPath)) {
    inputPath = path.resolve(process.cwd(), inputPath);
  }

  if (!fs.existsSync(inputPath)) {
    console.error(`Input file not found: ${inputPath}`);
    process.exit(1);
  }

  const data = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const candidates = data.candidates || [];
  const totalBefore = candidates.length;

  // Check if any filters are active
  const hasLendingFilter = opts.minLtv != null || opts.minSupplyTvl != null;
  const hasDexFilter = opts.minDexTvl != null || opts.minDexTvlShare != null;
  const hasFlashLoanFilter = opts.minFlashLoanUsd != null;
  const hasAnyFilter = hasLendingFilter || hasDexFilter || hasFlashLoanFilter;

  if (!hasAnyFilter) {
    console.error('Warning: no filter criteria provided — output will match input');
  }

  // Apply directional filters
  const filtered = [];
  for (const c of candidates) {
    const dirs = hasAnyFilter ? getQualifyingDirections(c, opts) : ['fwd', 'rev'];
    if (dirs.length > 0) {
      filtered.push({ ...c, qualifyingDirections: dirs });
    }
  }

  // Build output (same schema + qualifyingDirections per candidate)
  const output = {
    ...data,
    candidates: filtered,
    meta: {
      ...data.meta,
      filteredFrom: totalBefore,
      filterCriteria: {
        ...(opts.minLtv != null && { minLtv: opts.minLtv }),
        ...(opts.minSupplyTvl != null && { minSupplyTvl: opts.minSupplyTvl }),
        ...(opts.minDexTvl != null && { minDexTvl: opts.minDexTvl }),
        ...(opts.minDexTvlShare != null && { minDexTvlShare: opts.minDexTvlShare }),
        ...(opts.minFlashLoanUsd != null && { minFlashLoanUsd: opts.minFlashLoanUsd }),
      },
    },
  };

  // Determine output path
  let outputPath = opts.output;
  if (!outputPath) {
    const dir = path.dirname(inputPath);
    const base = path.basename(inputPath, '.json');
    outputPath = path.join(dir, `${base}_filtered.json`);
  }
  if (!path.isAbsolute(outputPath)) {
    outputPath = path.resolve(process.cwd(), outputPath);
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(output, null, 2) + '\n');

  // Print summary
  const chain = data.meta?.chain ?? '?';
  console.log(`\n  Filter Results: ${chain}`);
  console.log('  ' + '─'.repeat(45));

  if (hasLendingFilter) {
    const parts = [];
    if (opts.minLtv != null) parts.push(`LTV ≥ ${(opts.minLtv * 100).toFixed(0)}%`);
    if (opts.minSupplyTvl != null) parts.push(`supply ≥ $${formatNum(opts.minSupplyTvl)}`);
    console.log(`  Lending:     ${parts.join(', ')}`);
  }
  if (hasDexFilter) {
    const parts = [];
    if (opts.minDexTvl != null) parts.push(`TVL ≥ $${formatNum(opts.minDexTvl)}`);
    if (opts.minDexTvlShare != null) parts.push(`share ≥ ${(opts.minDexTvlShare * 100).toFixed(0)}%`);
    console.log(`  DEX:         ${parts.join(', ')}`);
  }
  if (hasFlashLoanFilter) {
    console.log(`  Flash loan:  liquidity ≥ $${formatNum(opts.minFlashLoanUsd)} (zero-fee, per debt token direction)`);
  }

  console.log('  ' + '─'.repeat(45));
  console.log(`  Candidates:  ${totalBefore} → ${filtered.length} (${totalBefore - filtered.length} removed)`);
  console.log(`  Output:      ${outputPath}`);

  // Per-category and direction breakdown
  const byCat = {};
  let fwdOnly = 0, revOnly = 0, bidir = 0;
  for (const c of filtered) {
    byCat[c.category] = (byCat[c.category] || 0) + 1;
    const dirs = c.qualifyingDirections;
    if (dirs.includes('fwd') && dirs.includes('rev')) bidir++;
    else if (dirs.includes('fwd')) fwdOnly++;
    else revOnly++;
  }
  if (Object.keys(byCat).length > 0) {
    console.log(`  By category: ${Object.entries(byCat).map(([k, v]) => `${k}:${v}`).join(', ')}`);
    console.log(`  Directions:  → only: ${fwdOnly}, ← only: ${revOnly}, ↔ both: ${bidir}`);
  }
  console.log('');
}

function formatNum(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}K`;
  return n.toFixed(0);
}

main();
