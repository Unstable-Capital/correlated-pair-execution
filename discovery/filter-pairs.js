#!/usr/bin/env node

/**
 * Discovery Filter — filters merged snapshot candidates by configurable criteria.
 *
 * Reads a merged snapshot JSON, keeps only candidates that satisfy ALL provided
 * criteria, and writes the filtered snapshot (same schema) to a new file.
 * The output can be passed directly to render-markdown.py for markdown reports.
 *
 * A candidate passes if it has at least one lending market, DEX pool, and/or
 * flash loan entry (as applicable) that satisfies ALL criteria in that category.
 * Categories are AND'd together: if both --min-ltv and --min-dex-tvl are given,
 * the candidate must have a qualifying lending market AND a qualifying DEX pool.
 *
 * Usage:
 *   node discovery/filter-pairs.js --input snapshots/merged/latest/mainnet.json \
 *     --min-ltv 90 \
 *     --min-supply-tvl 100000 \
 *     --min-dex-tvl 100000 \
 *     --min-dex-tvl-share 50 \
 *     --min-flash-loan-usd 100000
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
Discovery Filter — filter merged snapshot by configurable criteria

Usage:
  node discovery/filter-pairs.js --input <merged.json> [options]

Options:
  --input, -i <path>                   Merged snapshot JSON (required)
  --output, -o <path>                  Output file (default: auto-named alongside input)

  Lending criteria (at least one market must satisfy ALL):
    --lending-min-ltv <percent>        Min LTV % (e.g., 90). Uses eMode LTV if available.
    --lending-min-supply-usd <usd>     Min lending supply TVL in USD (e.g., 1000000)

  DEX criteria (at least one pool must satisfy ALL):
    --dex-min-pool-usd <usd>           Min DEX pool TVL in USD (e.g., 1000000)
    --dex-min-pool-share <percent>     Min DEX pool share of pair's total DEX TVL (e.g., 50)

  Flash loan criteria (at least one zero-fee provider must satisfy ALL):
    --flashloan-min-liquidity-usd <usd>  Min flash loan liquidity in USD (e.g., 1000000)

  --help, -h                           Show this help

Criteria within a category are AND'd: a single market/pool/provider must
satisfy all criteria in its category. Categories are also AND'd: if both
lending and DEX criteria are provided, the candidate must have qualifying
entries in both.

Output is the same JSON schema as the merged snapshot, so render-markdown.py
can render it directly:
  python3 discovery/render-markdown.py <filtered.json> -o report.md
`);
}

// ─── Filters ─────────────────────────────────────────────────

/**
 * Check if a candidate has at least one lending market satisfying all lending criteria.
 */
function passesLendingFilter(candidate, opts) {
  const { minLtv, minSupplyTvl } = opts;
  if (minLtv == null && minSupplyTvl == null) return true; // no lending filter

  return candidate.lendingMarkets.some((m) => {
    // Use eMode LTV if available (it's the effective max)
    const effectiveLtv = m.eModeLtv ?? m.ltv;
    if (minLtv != null && (effectiveLtv == null || effectiveLtv < minLtv)) return false;
    if (minSupplyTvl != null && (m.totalSupplyUsd == null || m.totalSupplyUsd < minSupplyTvl)) return false;
    return true;
  });
}

/**
 * Check if a candidate has at least one DEX pool satisfying all DEX criteria.
 */
function passesDexFilter(candidate, opts) {
  const { minDexTvl, minDexTvlShare } = opts;
  if (minDexTvl == null && minDexTvlShare == null) return true; // no DEX filter

  const pools = candidate.dexPools || [];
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
 * Check if a candidate has at least one flash loan provider satisfying all flash loan criteria.
 * Only considers zero-fee providers (all current providers are zero-fee).
 */
function passesFlashLoanFilter(candidate, opts) {
  const { minFlashLoanUsd } = opts;
  if (minFlashLoanUsd == null) return true; // no flash loan filter

  const flashLoan = candidate.flashLoan || {};

  // Check across both tokens — at least one provider for either token must qualify
  for (const entries of Object.values(flashLoan)) {
    for (const entry of entries) {
      // Skip providers with non-zero fees (future-proofing)
      if (entry.fee && entry.fee > 0) continue;

      const usd = entry.liquidityUsd;
      if (usd != null && usd >= minFlashLoanUsd) return true;
    }
  }

  return false;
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

  if (!hasLendingFilter && !hasDexFilter && !hasFlashLoanFilter) {
    console.error('Warning: no filter criteria provided — output will match input');
  }

  // Apply filters
  const filtered = candidates.filter((c) =>
    passesLendingFilter(c, opts) &&
    passesDexFilter(c, opts) &&
    passesFlashLoanFilter(c, opts)
  );

  // Build output (same schema)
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
    console.log(`  Flash loan:  liquidity ≥ $${formatNum(opts.minFlashLoanUsd)} (zero-fee only)`);
  }

  console.log('  ' + '─'.repeat(45));
  console.log(`  Candidates:  ${totalBefore} → ${filtered.length} (${totalBefore - filtered.length} removed)`);
  console.log(`  Output:      ${outputPath}`);

  // Per-category breakdown
  const byCat = {};
  for (const c of filtered) {
    byCat[c.category] = (byCat[c.category] || 0) + 1;
  }
  if (Object.keys(byCat).length > 0) {
    console.log(`  By category: ${Object.entries(byCat).map(([k, v]) => `${k}:${v}`).join(', ')}`);
  }
  console.log('');
}

function formatNum(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}K`;
  return n.toFixed(0);
}

main();
