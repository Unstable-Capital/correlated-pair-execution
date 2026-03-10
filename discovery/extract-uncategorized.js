#!/usr/bin/env node

/**
 * Scans raw lending protocol files and appends uncategorized tokens
 * to the versioned token-categories JSON. Also refreshes TVL data
 * for tokens already in the file.
 *
 * Usage:
 *   node discovery/extract-uncategorized.js --chain all
 *   node discovery/extract-uncategorized.js --chain mainnet
 *   node discovery/extract-uncategorized.js --chain base
 *   node discovery/extract-uncategorized.js --chain arbitrum
 */

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readProtocolOutputs } from './snapshot-io.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CATEGORIES_DIR = path.join(__dirname, 'token-categories');
const ALL_CHAINS = ['mainnet', 'base', 'arbitrum'];

// ─── CLI ──────────────────────────────────────────────────────

const { values } = parseArgs({
  options: {
    chain: { type: 'string', default: 'all' },
  },
  strict: true,
});

const chains = values.chain === 'all' ? ALL_CHAINS : [values.chain];
for (const c of chains) {
  if (!ALL_CHAINS.includes(c)) {
    console.error(`Unknown chain: ${c}. Must be one of: ${ALL_CHAINS.join(', ')}`);
    process.exit(1);
  }
}

// ─── Load current categories file ────────────────────────────

const latestPath = path.join(CATEGORIES_DIR, 'latest');
if (!fs.existsSync(latestPath)) {
  console.error('No latest token-categories file found. Run migrate-categories.js first.');
  process.exit(1);
}

const currentFile = fs.readFileSync(fs.realpathSync(latestPath), 'utf8');
const current = JSON.parse(currentFile);

// Build lookup: lowercase symbol → index in tokens array
const tokenIndex = new Map();
for (let i = 0; i < current.tokens.length; i++) {
  tokenIndex.set(current.tokens[i].symbol.toLowerCase(), i);
}

// ─── Read raw lending markets per chain ──────────────────────

/** @type {Map<string, import('./lending/ILendingAdapter.js').LendingMarket[]>} */
const marketsByChain = new Map();
for (const chain of chains) {
  const markets = readProtocolOutputs(chain);
  marketsByChain.set(chain, markets);
  console.log(`[${chain}] Loaded ${markets.length} lending markets`);
}

// ─── Aggregate per-token TVL data across all chains ──────────

/**
 * Per-token aggregation keyed by lowercase symbol.
 * @type {Map<string, { symbol: string, chains: Object }>}
 */
const tokenTvl = new Map();

for (const [chain, markets] of marketsByChain) {
  for (const market of markets) {
    for (const role of ['collateral', 'loan']) {
      const token = market[role];
      const sym = token.symbol.toLowerCase();

      if (!tokenTvl.has(sym)) {
        tokenTvl.set(sym, {
          symbol: token.symbol,
          chains: { mainnet: null, base: null, arbitrum: null },
        });
      }

      const entry = tokenTvl.get(sym);
      if (!entry.chains[chain]) {
        entry.chains[chain] = {
          address: token.address,
          supplyUsd: 0,
          borrowUsd: 0,
          protocols: new Set(),
        };
      }

      const chainData = entry.chains[chain];
      // Update address if we haven't set one yet (keep first seen)
      if (role === 'collateral') {
        chainData.supplyUsd += market.totalSupplyUsd ?? 0;
      } else {
        chainData.borrowUsd += market.totalBorrowUsd ?? 0;
      }
      if (market.protocol) {
        chainData.protocols.add(market.protocol);
      }
    }
  }
}

// ─── Separate new vs existing tokens ─────────────────────────

let newCount = 0;
let updatedCount = 0;
const perChainNew = { mainnet: 0, base: 0, arbitrum: 0 };

// Deep-clone current tokens so we can mutate
const outputTokens = current.tokens.map((t) => ({ ...t }));

// Update existing tokens' chain data
for (const [sym, tvl] of tokenTvl) {
  const idx = tokenIndex.get(sym);
  if (idx !== undefined) {
    // Existing token — update chain TVL data
    const existing = outputTokens[idx];
    const chainsObj = existing.chains ?? { mainnet: null, base: null, arbitrum: null };

    for (const chain of ALL_CHAINS) {
      if (tvl.chains[chain]) {
        chainsObj[chain] = {
          address: tvl.chains[chain].address,
          supplyUsd: Math.round(tvl.chains[chain].supplyUsd),
          borrowUsd: Math.round(tvl.chains[chain].borrowUsd),
          protocols: [...tvl.chains[chain].protocols].sort(),
        };
      }
      // Keep existing chain data if we didn't scan this chain
    }

    existing.chains = chainsObj;
    updatedCount++;
  }
}

// Add new uncategorized tokens
const newTokens = [];
for (const [sym, tvl] of tokenTvl) {
  if (tokenIndex.has(sym)) continue;

  // Serialize chains (convert Set → Array)
  const chainsObj = { mainnet: null, base: null, arbitrum: null };
  for (const chain of ALL_CHAINS) {
    if (tvl.chains[chain]) {
      chainsObj[chain] = {
        address: tvl.chains[chain].address,
        supplyUsd: Math.round(tvl.chains[chain].supplyUsd),
        borrowUsd: Math.round(tvl.chains[chain].borrowUsd),
        protocols: [...tvl.chains[chain].protocols].sort(),
      };

      perChainNew[chain]++;
    }
  }

  newTokens.push({
    symbol: sym,
    chains: chainsObj,
    category: null,
    confidence: null,
    reason: null,
    source: null,
    reviewFlag: null,
  });

  newCount++;
}

// ─── Sort: categorized first (by category, symbol), then uncategorized (by total supply TVL desc) ──

function totalSupply(token) {
  if (!token.chains) return 0;
  let total = 0;
  for (const chain of ALL_CHAINS) {
    if (token.chains[chain]) total += token.chains[chain].supplyUsd;
  }
  return total;
}

// Combine existing + new
const allTokens = [...outputTokens, ...newTokens];

// Partition into categorized and uncategorized
const categorized = allTokens.filter((t) => t.category !== null);
const uncategorized = allTokens.filter((t) => t.category === null);

// Sort categorized by category, then symbol
categorized.sort((a, b) => {
  const catCmp = a.category.localeCompare(b.category);
  if (catCmp !== 0) return catCmp;
  return a.symbol.localeCompare(b.symbol);
});

// Sort uncategorized by total supply TVL descending
uncategorized.sort((a, b) => totalSupply(b) - totalSupply(a));

const sortedTokens = [...categorized, ...uncategorized];

// ─── Build output ────────────────────────────────────────────

const categoryCounts = {};
for (const t of sortedTokens) {
  const cat = t.category ?? 'uncategorized';
  categoryCounts[cat] = (categoryCounts[cat] ?? 0) + 1;
}

const output = {
  meta: {
    timestamp: new Date().toISOString(),
    version: (current.meta.version ?? 1) + 1,
    totalTokens: sortedTokens.length,
    categorized: categoryCounts,
  },
  tokens: sortedTokens,
};

// ─── Write timestamped file + update symlink ─────────────────

fs.mkdirSync(CATEGORIES_DIR, { recursive: true });

const now = new Date();
const pad = (n) => String(n).padStart(2, '0');
const dateStr =
  `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
  `_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

const filename = `${dateStr}.json`;
const filePath = path.join(CATEGORIES_DIR, filename);
fs.writeFileSync(filePath, JSON.stringify(output, null, 2) + '\n');

// Update latest symlink
const symlinkPath = path.join(CATEGORIES_DIR, 'latest');
try { fs.unlinkSync(symlinkPath); } catch (err) { if (err.code !== 'ENOENT') throw err; }
fs.symlinkSync(filename, symlinkPath);

// ─── Summary ─────────────────────────────────────────────────

console.log('');
console.log(`Token categories updated: ${filePath}`);
console.log(`  Symlink: latest -> ${filename}`);
console.log('');
console.log(`New uncategorized tokens: ${newCount}`);
console.log(`Existing tokens with TVL updated: ${updatedCount}`);
console.log(`Total tokens in file: ${sortedTokens.length}`);
console.log('');

if (newCount > 0) {
  console.log('Per-chain new token counts:');
  for (const chain of ALL_CHAINS) {
    if (perChainNew[chain] > 0) {
      console.log(`  ${chain}: ${perChainNew[chain]}`);
    }
  }
  console.log('');

  console.log('New uncategorized tokens (by total supply TVL):');
  for (const t of uncategorized.slice(0, 30)) {
    const supply = totalSupply(t);
    const chainsPresent = ALL_CHAINS.filter((c) => t.chains?.[c]).join(', ');
    console.log(`  ${t.symbol.padEnd(20)} $${supply.toLocaleString().padStart(15)}  [${chainsPresent}]`);
  }
  if (uncategorized.length > 30) {
    console.log(`  ... and ${uncategorized.length - 30} more`);
  }
}

console.log('');
console.log('Category breakdown:');
for (const [cat, count] of Object.entries(categoryCounts)) {
  console.log(`  ${cat}: ${count}`);
}
