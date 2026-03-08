#!/usr/bin/env node

/**
 * Pair Discovery — Entry Point
 *
 * Discovers correlated trading pair candidates across lending protocols and chains.
 *
 * Usage:
 *   # Full discovery for a chain (all adapters)
 *   node discovery/discover.js --chain base
 *
 *   # Single protocol-chain combo (for multi-agent parallelism)
 *   node discovery/discover.js --chain base --protocol aave --timestamp 20260308_153000
 *
 *   # Merge per-protocol outputs into final snapshot
 *   node discovery/discover.js --chain base --merge --timestamp 20260308_153000
 *
 *   # Query flash loan history
 *   node discovery/discover.js --query-flash-loan --chain base --token WETH
 *
 * Multi-agent workflow:
 *   1. Agree on a timestamp: ts=$(date +%Y%m%d_%H%M%S)
 *   2. Launch parallel agents:
 *      node discovery/discover.js --chain base --protocol aave --timestamp $ts
 *      node discovery/discover.js --chain base --protocol morpho --timestamp $ts
 *   3. Merge results:
 *      node discovery/discover.js --chain base --merge --timestamp $ts
 */

import 'dotenv/config';
import { ethers } from 'ethers';
import fs from 'fs';
import path from 'path';
import { chainId as chainIds } from '../config/chains.js';
import { rpcUrl } from '../config/urls.js';
import { findCorrelatedPairs, findUncategorizedTokens } from './correlation.js';
import { findDexPools, pairKey } from './dex/index.js';
import {
  formatTimestamp,
  writeProtocolOutput,
  readProtocolOutputs,
  writeChainSnapshot,
  appendFlashLoanHistory,
} from './output.js';

// ─── CLI Parsing ──────────────────────────────────────────────

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {
    chain: null,
    protocol: null,     // single protocol mode
    merge: false,       // merge per-protocol outputs
    timestamp: null,    // explicit timestamp for multi-agent coordination
    queryFlashLoan: false,
    token: null,        // for --query-flash-loan
    help: false,
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--chain':
      case '--protocol':
      case '--timestamp':
      case '--token': {
        const key = { '--chain': 'chain', '--protocol': 'protocol', '--timestamp': 'timestamp', '--token': 'token' }[args[i]];
        if (i + 1 >= args.length || args[i + 1].startsWith('--')) {
          console.error(`${args[i]} requires a value`);
          process.exit(1);
        }
        opts[key] = args[++i];
        break;
      }
      case '--merge':       opts.merge = true; break;
      case '--query-flash-loan': opts.queryFlashLoan = true; break;
      case '--help': case '-h': opts.help = true; break;
      default:
        console.error(`Unknown argument: ${args[i]}`);
        process.exit(1);
    }
  }

  return opts;
}

function printUsage() {
  console.log(`
Pair Discovery Tool

Usage:
  node discovery/discover.js --chain <name> [--protocol <name>] [--timestamp <ts>]
  node discovery/discover.js --chain <name> --merge --timestamp <ts>
  node discovery/discover.js --query-flash-loan --chain <name> --token <symbol>

Options:
  --chain <name>       Chain to scan (base, mainnet, arbitrum)
  --protocol <name>    Run a single lending adapter (for multi-agent parallelism)
  --merge              Merge per-protocol outputs into final chain snapshot
  --timestamp <ts>     Timestamp for snapshot directory (YYYYMMDD_HHMMSS)
  --query-flash-loan   Query flash loan history
  --token <symbol>     Token symbol for flash loan query
  --help               Show this help
`);
}

// ─── Adapter Discovery ───────────────────────────────────────

async function loadAdapters(dirPath) {
  const adapters = [];
  if (!fs.existsSync(dirPath)) return adapters;

  const files = fs.readdirSync(dirPath).filter(
    (f) => f.endsWith('.js') && !/^I[A-Z]/.test(f)
  );

  for (const file of files) {
    try {
      const mod = await import(path.resolve(dirPath, file));
      // Support both class-based (new mod.default or named export) and object exports
      const AdapterClass =
        mod.default || Object.values(mod).find((v) => typeof v === 'function' && v.prototype);
      if (AdapterClass) {
        const instance = new AdapterClass();
        if (typeof instance.discoverMarkets === 'function' || typeof instance.fetchLiquidity === 'function') {
          adapters.push(instance);
        }
      }
    } catch (err) {
      console.warn(`[Discovery] Failed to load adapter ${file}: ${err.message}`);
    }
  }
  return adapters;
}

// ─── Flash Loan Query ─────────────────────────────────────────

function queryFlashLoan(chain, tokenSymbol) {
  const historyPath = path.join(new URL('./snapshots/', import.meta.url).pathname, '..', 'flash_loan_history.ndjson');
  if (!fs.existsSync(historyPath)) {
    console.log('No flash loan history file found. Run a discovery first.');
    return;
  }

  const lines = fs.readFileSync(historyPath, 'utf8').trim().split('\n');
  const matches = [];
  for (const line of lines) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.chain === chain && entry.symbol.toLowerCase() === tokenSymbol.toLowerCase()) {
        matches.push(entry);
      }
    } catch { /* skip malformed lines */ }
  }

  if (matches.length === 0) {
    console.log(`No flash loan history found for ${tokenSymbol} on ${chain}`);
    return;
  }

  // Group by provider, show latest + stats
  const byProvider = {};
  for (const m of matches) {
    if (!byProvider[m.provider]) byProvider[m.provider] = [];
    byProvider[m.provider].push(m);
  }

  console.log(`\nFlash Loan History: ${tokenSymbol} on ${chain} (${matches.length} records)\n`);
  for (const [provider, entries] of Object.entries(byProvider)) {
    const latest = entries[entries.length - 1];
    const amounts = entries.map((e) => Number(e.liquidity));
    console.log(`  ${provider}:`);
    console.log(`    Latest: ${latest.liquidity} (${latest.ts})`);
    console.log(`    Min: ${Math.min(...amounts).toFixed(4)}, Max: ${Math.max(...amounts).toFixed(4)}`);
    console.log(`    Records: ${entries.length}`);
  }
}

// ─── Main Discovery Pipeline ──────────────────────────────────

async function runDiscovery(opts) {
  const { chain, protocol, timestamp: explicitTimestamp } = opts;

  if (!rpcUrl[chain]) {
    console.error(`No RPC URL configured for chain "${chain}". Set RPC_URL_${chain.toUpperCase()} in .env`);
    process.exit(1);
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl[chain]);
  const timestamp = explicitTimestamp || formatTimestamp();

  console.log(`[Discovery] Chain: ${chain}, Timestamp: ${timestamp}`);
  if (protocol) console.log(`[Discovery] Single protocol mode: ${protocol}`);

  // ── Step 1: Load and run lending adapters ──

  const adapterDir = new URL('./adapters/', import.meta.url).pathname;
  let lendingAdapters = await loadAdapters(adapterDir);

  // Filter to single protocol if specified
  if (protocol) {
    lendingAdapters = lendingAdapters.filter((a) => a.name === protocol);
    if (lendingAdapters.length === 0) {
      console.error(`No adapter found for protocol "${protocol}". Available adapters in ${adapterDir}`);
      process.exit(1);
    }
  }

  // Filter to adapters that support this chain
  lendingAdapters = lendingAdapters.filter((a) => a.supportedChains.includes(chain));

  const allMarkets = [];
  for (const adapter of lendingAdapters) {
    console.log(`\n[Discovery] Running ${adapter.name} adapter...`);
    try {
      const markets = await adapter.discoverMarkets(chain, provider);
      console.log(`[Discovery] ${adapter.name}: found ${markets.length} markets`);
      allMarkets.push(...markets);
    } catch (err) {
      console.error(`[Discovery] ${adapter.name} failed: ${err.message}`);
    }
  }

  // ── In single-protocol mode, write intermediate output and stop ──

  if (protocol) {
    writeProtocolOutput(timestamp, chain, protocol, allMarkets);
    console.log(`\n[Discovery] Single protocol mode complete. Run --merge to combine results.`);
    return;
  }

  // ── Step 2: Full pipeline (correlation → DEX pools → flash loans → output) ──

  await runFullPipeline({ chain, provider, timestamp, allMarkets, lendingAdapters });
}

async function runMerge(opts) {
  const { chain, timestamp } = opts;

  if (!timestamp) {
    console.error('--merge requires --timestamp');
    process.exit(1);
  }

  if (!rpcUrl[chain]) {
    console.error(`No RPC URL configured for chain "${chain}".`);
    process.exit(1);
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl[chain]);

  console.log(`[Discovery] Merging per-protocol outputs for ${chain} @ ${timestamp}`);
  const allMarkets = readProtocolOutputs(timestamp, chain);
  console.log(`[Discovery] Loaded ${allMarkets.length} markets from per-protocol files`);

  if (allMarkets.length === 0) {
    console.error('No per-protocol output files found. Run adapters first.');
    process.exit(1);
  }

  // Derive adapter names from the loaded data
  const adapterNames = [...new Set(allMarkets.map((m) => m.protocol))];

  await runFullPipeline({
    chain,
    provider,
    timestamp,
    allMarkets,
    lendingAdapters: adapterNames.map((n) => ({ name: n })),
  });
}

async function runFullPipeline({ chain, provider, timestamp, allMarkets, lendingAdapters }) {
  // ── Step 2: Correlation classification ──

  console.log('\n[Discovery] Classifying correlated pairs...');
  const correlated = findCorrelatedPairs(allMarkets);
  const uncategorized = findUncategorizedTokens(allMarkets);
  console.log(`[Discovery] Found ${correlated.length} correlated pairs, ${uncategorized.length} uncategorized tokens`);

  if (uncategorized.length > 0) {
    console.log('[Discovery] Uncategorized tokens (add to correlation.js):');
    for (const t of uncategorized) {
      console.log(`  ${t.symbol} (${t.address})`);
    }
  }

  if (correlated.length === 0) {
    console.log('[Discovery] No correlated pairs found. Check correlation.js categories.');
    return;
  }

  // ── Step 3 & 4: DEX pool lookup + Flash loan liquidity (parallel) ──

  console.log('\n[Discovery] Checking DEX pools and flash loan liquidity...');

  // Build tokenPrices map from lending adapter data
  const tokenPrices = new Map();
  for (const market of allMarkets) {
    const collPrice = market.raw?.collateralPriceUsd ?? market.collateralPriceUsd;
    const loanPrice = market.raw?.loanPriceUsd ?? market.loanPriceUsd;
    if (collPrice) tokenPrices.set(market.collateral.address.toLowerCase(), collPrice);
    if (loanPrice) tokenPrices.set(market.loan.address.toLowerCase(), loanPrice);
  }

  // Collect unique tokens from correlated pairs for flash loan check
  const uniqueTokens = new Map();
  for (const pair of correlated) {
    for (const token of [pair.token0, pair.token1]) {
      const key = token.address.toLowerCase();
      if (!uniqueTokens.has(key)) {
        uniqueTokens.set(key, { address: token.address, symbol: token.symbol, decimals: token.decimals });
      }
    }
  }
  const tokenList = [...uniqueTokens.values()];

  // Load flash loan adapters
  const flashLoanDir = new URL('./flash-loan/', import.meta.url).pathname;
  const flashLoanAdapters = await loadAdapters(flashLoanDir);
  const chainFlashAdapters = flashLoanAdapters.filter((a) => a.supportedChains.includes(chain));

  // Run DEX pools + flash loan in parallel
  const [poolMap, ...flashResults] = await Promise.all([
    findDexPools(correlated, chain, provider, tokenPrices),
    ...chainFlashAdapters.map((a) => a.fetchLiquidity(chain, tokenList, provider)),
  ]);

  // Index flash loan data by token address
  const flashLoanByToken = new Map(); // address -> { provider -> FlashLoanLiquidity }
  const allFlashLoanData = flashResults.flat();
  for (const entry of allFlashLoanData) {
    const key = entry.tokenAddress.toLowerCase();
    if (!flashLoanByToken.has(key)) flashLoanByToken.set(key, {});
    flashLoanByToken.get(key)[entry.provider] = entry;
  }

  // Append to flash loan history
  appendFlashLoanHistory(chain, allFlashLoanData);

  // ── Step 5: Build enriched candidates ──

  console.log('\n[Discovery] Building candidate list...');

  const candidates = correlated.map((pair) => {
    const key = pairKey(pair);
    const pools = poolMap.get(key) || [];

    // Build flash loan summary for both tokens
    const flashLoan = {};
    for (const token of [pair.token0, pair.token1]) {
      const tokenFlash = flashLoanByToken.get(token.address.toLowerCase());
      if (tokenFlash) {
        flashLoan[token.symbol] = Object.values(tokenFlash).map((fl) => ({
          provider: fl.provider,
          liquidity: fl.liquidity,
          liquidityWei: fl.liquidityWei.toString(),
        }));
      }
    }

    // Summarize lending markets per protocol + direction
    const lendingMarkets = pair.markets.map((m) => ({
      protocol: m.protocol,
      marketId: m.marketId,
      direction: `${m.collateral.symbol}_collateral_${m.loan.symbol}_debt`,
      ltv: m.ltv,
      liquidationThreshold: m.liquidationThreshold,
      totalSupplyUsd: m.totalSupplyUsd,
      totalBorrowUsd: m.totalBorrowUsd,
      utilization: m.utilization,
      borrowApr: m.borrowApr ?? null,
      supplyApr: m.supplyApr ?? null,
      borrowApy: m.borrowApy ?? null,
      supplyApy: m.supplyApy ?? null,
      poolType: m.poolType,
      isActive: m.isActive,
    }));

    return {
      pair: `${pair.token0.symbol}/${pair.token1.symbol}`,
      category: pair.category,
      token0: pair.token0,
      token1: pair.token1,
      lendingMarkets,
      flashLoan,
      dexPools: pools,
    };
  });

  // Sort by number of lending options (more options = more viable)
  candidates.sort((a, b) => b.lendingMarkets.length - a.lendingMarkets.length);

  // ── Step 6: Write output ──

  const blockNumber = await provider.getBlockNumber();

  // Derive DEX adapter names from pool results
  const dexAdapterNames = [...new Set(
    [...poolMap.values()].flat().map((p) => p.dex)
  )].sort();

  writeChainSnapshot({
    timestamp,
    chain,
    chainId: chainIds[chain],
    blockNumber,
    adapters: lendingAdapters.map((a) => a.name),
    flashLoanProviders: chainFlashAdapters.map((a) => a.name),
    dexAdapters: dexAdapterNames,
    candidates,
    uncategorizedTokens: uncategorized,
    allMarkets,
  });

  // Print summary
  console.log('\n═══════════════════════════════════════════════');
  console.log(`  Discovery Complete: ${chain}`);
  console.log('═══════════════════════════════════════════════');
  console.log(`  Markets scanned:     ${allMarkets.length}`);
  console.log(`  Correlated pairs:    ${correlated.length}`);
  console.log(`  With DEX pools:      ${candidates.filter((c) => c.dexPools.length > 0).length}`);
  console.log(`  With flash loans:    ${candidates.filter((c) => Object.keys(c.flashLoan).length > 0).length}`);
  console.log(`  Uncategorized tokens: ${uncategorized.length}`);
  console.log('');

  for (const c of candidates) {
    const poolStr = c.dexPools.length > 0
      ? c.dexPools.map((p) => `${p.dex}:${p.feePercent}`).join(', ')
      : 'none';
    const marketStr = c.lendingMarkets.map((m) => m.protocol).join(', ');
    console.log(`  ${c.pair} [${c.category}]`);
    console.log(`    Lending: ${marketStr}`);
    console.log(`    DEX pools: ${poolStr}`);
  }
}

// ─── Entry Point ──────────────────────────────────────────────

const opts = parseArgs();

if (opts.help) {
  printUsage();
  process.exit(0);
}

if (opts.queryFlashLoan) {
  if (!opts.chain || !opts.token) {
    console.error('--query-flash-loan requires --chain and --token');
    process.exit(1);
  }
  queryFlashLoan(opts.chain, opts.token);
  process.exit(0);
}

if (!opts.chain) {
  console.error('--chain is required');
  printUsage();
  process.exit(1);
}

if (opts.merge) {
  runMerge(opts).catch((err) => {
    console.error('Discovery merge failed:', err);
    process.exit(1);
  });
} else {
  runDiscovery(opts).catch((err) => {
    console.error('Discovery failed:', err);
    process.exit(1);
  });
}
