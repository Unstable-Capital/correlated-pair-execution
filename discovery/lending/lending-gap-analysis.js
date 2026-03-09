#!/usr/bin/env node

/**
 * Lending Protocol Gap Analysis — compares our adapter coverage against
 * DefiLlama's lending protocol TVL data.
 *
 * Usage:
 *   node discovery/lending/lending-gap-analysis.js
 *   node discovery/lending/lending-gap-analysis.js --min-tvl 5000000
 *
 * Fetches https://api.llama.fi/protocols, filters to Lending/CDP/Leveraged Lending
 * categories on mainnet/base/arbitrum, and cross-references against our adapters.
 */

import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';

const CHAINS = ['Ethereum', 'Base', 'Arbitrum'];
const CATEGORIES = ['Lending', 'CDP', 'Leveraged Lending'];
const DEFAULT_MIN_TVL = 10_000_000; // $10M

/**
 * Map DefiLlama slugs to our adapter names.
 * Keep this updated as we add new adapters.
 */
const COVERED_SLUGS = new Set([
  'aave-v3',
  'morpho-v1',
  'sky-lending',
  'maple',
  'sparklend',
  'compound-v3',
  'fluid-lending',
  'euler-v2',
  'silo-v1',
  'fira',
  'dolomite',
]);

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { timeout: 30000 }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString()));
        } catch (err) {
          reject(err);
        }
      });
    }).on('error', reject);
  });
}

function formatUsd(value) {
  if (value >= 1e9) return `$${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `$${(value / 1e6).toFixed(0)}M`;
  if (value >= 1e3) return `$${(value / 1e3).toFixed(0)}K`;
  return value > 0 ? `$${value.toFixed(0)}` : '-';
}

function pad(str, len) {
  return str.length >= len ? str.slice(0, len) : str + ' '.repeat(len - str.length);
}

function rpad(str, len) {
  return str.length >= len ? str.slice(0, len) : ' '.repeat(len - str.length) + str;
}

async function main() {
  const args = process.argv.slice(2);
  const minTvlIdx = args.indexOf('--min-tvl');
  const minTvl = minTvlIdx !== -1 ? Number(args[minTvlIdx + 1]) : DEFAULT_MIN_TVL;

  console.log(`Fetching DefiLlama protocols...`);
  const protocols = await fetchJson('https://api.llama.fi/protocols');

  const lending = protocols.filter((p) => CATEGORIES.includes(p.category));

  const rows = [];
  for (const p of lending) {
    const chainTvl = {};
    let total = 0;
    for (const c of CHAINS) {
      let val = p.chainTvls?.[c] ?? 0;
      if (typeof val === 'object') val = val.tvl ?? 0;
      chainTvl[c] = val;
      total += val;
    }
    if (total >= minTvl) {
      rows.push({
        name: p.name,
        slug: p.slug ?? '',
        category: p.category ?? '',
        total,
        ethereum: chainTvl.Ethereum ?? 0,
        base: chainTvl.Base ?? 0,
        arbitrum: chainTvl.Arbitrum ?? 0,
        covered: COVERED_SLUGS.has(p.slug),
      });
    }
  }

  rows.sort((a, b) => b.total - a.total);

  const coveredTvl = rows.filter((r) => r.covered).reduce((s, r) => s + r.total, 0);
  const totalTvl = rows.reduce((s, r) => s + r.total, 0);
  const uncoveredTvl = totalTvl - coveredTvl;

  console.log('');
  console.log(`COVERED:   ${formatUsd(coveredTvl)} (${(coveredTvl / totalTvl * 100).toFixed(1)}%)`);
  console.log(`UNCOVERED: ${formatUsd(uncoveredTvl)} (${(uncoveredTvl / totalTvl * 100).toFixed(1)}%)`);
  console.log(`TOTAL:     ${formatUsd(totalTvl)}  (${rows.length} protocols ≥ ${formatUsd(minTvl)})`);
  console.log('');

  // Table header
  const hdr = `${pad('Status', 10)} ${pad('Protocol', 25)} ${pad('Slug', 22)} ${rpad('Total', 12)} ${rpad('ETH', 12)} ${rpad('Base', 12)} ${rpad('Arb', 12)} ${pad('Cat', 10)}`;
  console.log(hdr);
  console.log('-'.repeat(hdr.length));

  for (const r of rows) {
    const status = r.covered ? '✓ OURS' : '✗ MISS';
    console.log(
      `${pad(status, 10)} ${pad(r.name, 25)} ${pad(r.slug, 22)} ${rpad(formatUsd(r.total), 12)} ${rpad(formatUsd(r.ethereum), 12)} ${rpad(formatUsd(r.base), 12)} ${rpad(formatUsd(r.arbitrum), 12)} ${pad(r.category, 10)}`,
    );
  }

  // Summary of uncovered
  const uncovered = rows.filter((r) => !r.covered);
  if (uncovered.length > 0) {
    console.log('');
    console.log(`Uncovered protocols (${uncovered.length}):`);
    for (const r of uncovered) {
      const chains = [];
      if (r.ethereum > 0) chains.push(`ETH:${formatUsd(r.ethereum)}`);
      if (r.base > 0) chains.push(`Base:${formatUsd(r.base)}`);
      if (r.arbitrum > 0) chains.push(`Arb:${formatUsd(r.arbitrum)}`);
      console.log(`  ${r.name} (${r.slug}): ${formatUsd(r.total)} — ${chains.join(', ')}`);
    }
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
