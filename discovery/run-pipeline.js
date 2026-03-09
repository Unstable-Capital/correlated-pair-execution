#!/usr/bin/env node

/**
 * Pair Discovery — Entry Point
 *
 * Modular discovery pipeline with independent steps that produce timestamped
 * raw files, and a merge step that assembles the latest into a final snapshot.
 *
 * Storage layout:
 *   discovery/snapshots/raw/       ← All intermediate fetches (never overwritten)
 *   discovery/snapshots/merged/    ← Assembled snapshots (timestamped dirs)
 *   discovery/snapshots/latest     ← Symlink to latest merged dir
 *
 * Usage:
 *   # Lending protocols (single or all) — writes to raw/
 *   node discovery/run-pipeline.js --chain base --protocol aave
 *   node discovery/run-pipeline.js --chain base --protocol all
 *
 *   # DEX pool discovery — writes to raw/
 *   node discovery/run-pipeline.js --chain base --dex uniswap-v3
 *   node discovery/run-pipeline.js --chain base --dex all
 *
 *   # Flash loan liquidity — writes to raw/
 *   node discovery/run-pipeline.js --chain base --flash-loan
 *
 *   # Cross-DEX enrichment — writes to raw/
 *   node discovery/run-pipeline.js --chain base --cross-dex all
 *
 *   # Merge latest raw files into final snapshot — reads raw/, writes merged/
 *   node discovery/run-pipeline.js --chain base --merge [--timestamp $ts]
 *
 *   # Generate markdown reports from merged snapshot
 *   node discovery/run-pipeline.js --chain base --report [--timestamp $ts]
 *
 *   # Query flash loan history
 *   node discovery/run-pipeline.js --query-flash-loan --chain base --token WETH
 *
 * Multi-agent workflow:
 *   1. Launch parallel fetch agents (each writes to raw/ with auto-timestamp):
 *      node discovery/run-pipeline.js --chain base --protocol aave
 *      node discovery/run-pipeline.js --chain base --protocol morpho
 *      node discovery/run-pipeline.js --chain base --dex all
 *      node discovery/run-pipeline.js --chain base --flash-loan
 *      node discovery/run-pipeline.js --chain base --cross-dex all
 *   2. Merge latest raw data:
 *      node discovery/run-pipeline.js --chain base --merge
 *   3. Generate reports:
 *      node discovery/run-pipeline.js --chain base --report
 */

import 'dotenv/config';
import { ethers } from 'ethers';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { chainId as chainIds } from '../config/chains.js';
import { address } from '../config/addresses.js';
import { rpcUrl } from '../config/urls.js';
import { multicall } from '../services/multicall.js';
import { findCorrelatedPairs, findUncategorizedTokens } from './token-categories.js';
import { findDexPools, pairKey, getDexAdapter, getDexAdaptersForChain } from './dex/index.js';
import { fetchDefiLlamaComparison } from './dex/defillama.js';
import { fetchDexScreenerComparison } from './dex/dexscreener.js';
import { fetchGeckoTerminalComparison } from './dex/geckoterminal.js';
import {
  formatTimestamp,
  writeProtocolOutput,
  readProtocolOutputs,
  writeChainSnapshot,
  appendFlashLoanHistory,
  writeDexOutput,
  readDexOutputs,
  writeFlashLoanOutput,
  readFlashLoanOutput,
  writeCrossDexOutput,
  readCrossDexOutputs,
  resolveMergedDir,
} from './snapshot-io.js';

// ─── CLI Parsing ──────────────────────────────────────────────

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {
    chain: null,
    protocol: null,     // lending adapter name or 'all'
    dex: null,          // DEX adapter name or 'all'
    flashLoan: null,    // flash loan adapter name or 'all'
    crossDex: null,     // 'defillama', 'dexscreener', 'gecko', or 'all'
    merge: false,       // merge intermediate files into final snapshot
    report: false,      // generate markdown reports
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
      case '--token':
      case '--dex':
      case '--cross-dex':
      case '--flash-loan': {
        const key = {
          '--chain': 'chain',
          '--protocol': 'protocol',
          '--timestamp': 'timestamp',
          '--token': 'token',
          '--dex': 'dex',
          '--cross-dex': 'crossDex',
          '--flash-loan': 'flashLoan',
        }[args[i]];
        if (i + 1 >= args.length || args[i + 1].startsWith('--')) {
          console.error(`${args[i]} requires a value`);
          process.exit(1);
        }
        opts[key] = args[++i];
        break;
      }
      case '--merge':           opts.merge = true; break;
      case '--report':          opts.report = true; break;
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
  node discovery/run-pipeline.js --chain <name> --protocol <name|all> [--timestamp <ts>]
  node discovery/run-pipeline.js --chain <name> --dex <name|all> --timestamp <ts>
  node discovery/run-pipeline.js --chain <name> --flash-loan <name|all> --timestamp <ts>
  node discovery/run-pipeline.js --chain <name> --cross-dex <source|all> --timestamp <ts>
  node discovery/run-pipeline.js --chain <name> --merge --timestamp <ts>
  node discovery/run-pipeline.js --chain <name> --report --timestamp <ts>
  node discovery/run-pipeline.js --query-flash-loan --chain <name> --token <symbol>

Options:
  --chain <name>       Chain to scan (base, mainnet, arbitrum)
  --protocol <name>    Run lending adapter(s): single name or 'all'
  --dex <name>         Run DEX adapter(s): single name or 'all'
  --flash-loan <name>  Run flash loan adapter(s): single name or 'all'
  --cross-dex <src>    Run cross-DEX enrichment: defillama, dexscreener, gecko, or 'all'
  --merge              Merge intermediate files into final chain snapshot (no fetching)
  --report             Generate markdown reports from merged snapshot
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
  const historyPath = path.join(new URL('./snapshots/', import.meta.url).pathname, 'flash_loan_history.ndjson');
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

// ─── Report Generation ────────────────────────────────────────

const REPORT_DIR = path.resolve(new URL('.', import.meta.url).pathname, '..', 'docs', 'discovery');
const VIEW_SCRIPT = path.resolve(new URL('.', import.meta.url).pathname, 'render-markdown.py');

/**
 * Generate markdown reports from snapshot JSON using render-markdown.py.
 *
 * Produces per-chain reports and, when multiple chain snapshots exist in the
 * same timestamp directory, a cross-chain overview.
 *
 * @param {string} timestamp - Snapshot timestamp directory name
 * @param {string} chain - Chain that was just written
 */
function generateReports(timestamp, chain) {
  const snapshotDir = resolveMergedDir(timestamp);

  fs.mkdirSync(REPORT_DIR, { recursive: true });

  // Per-chain report
  const chainSnapshot = path.join(snapshotDir, `${chain}.json`);
  const chainReport = path.join(REPORT_DIR, `${chain}-snapshot.md`);
  try {
    execFileSync('python3', [VIEW_SCRIPT, chainSnapshot, '-o', chainReport], { stdio: 'pipe' });
    console.log(`[Discovery] Report → ${chainReport}`);
  } catch (err) {
    console.warn(`[Discovery] Failed to generate ${chain} report: ${err.message}`);
  }

  // Cross-chain overview — only when multiple merged chain snapshots exist
  const mergedFiles = fs.readdirSync(snapshotDir).filter(
    (f) => f.endsWith('.json') && !f.includes('_')
  );
  if (mergedFiles.length > 1) {
    const overviewReport = path.join(REPORT_DIR, 'cross-chain-overview.md');
    try {
      execFileSync('python3', [VIEW_SCRIPT, snapshotDir, '-o', overviewReport], { stdio: 'pipe' });
      console.log(`[Discovery] Report → ${overviewReport}`);
    } catch (err) {
      console.warn(`[Discovery] Failed to generate cross-chain overview: ${err.message}`);
    }
  }
}

// ─── Shared Helpers ──────────────────────────────────────────

/**
 * Fetch USD prices for tokens missing from the tokenPrices map using Aave's oracle.
 * Aave's oracle is a Chainlink aggregator wrapper — works for any token with a feed,
 * not just tokens listed on Aave. Returns prices in 8-decimal USD format.
 *
 * @param {string[]} missingAddresses - Token addresses that need prices
 * @param {string} chain - Chain name
 * @param {import('ethers').Provider} provider
 * @returns {Promise<Map<string, number>>} address → USD price
 */
async function fetchOraclePrices(missingAddresses, chain, provider) {
  const prices = new Map();
  if (missingAddresses.length === 0) return prices;

  const poolProxy = address[chain]?.aave?.poolProxy;
  if (!poolProxy) return prices;

  try {
    const pool = new ethers.Contract(poolProxy, [
      'function ADDRESSES_PROVIDER() view returns (address)',
    ], provider);
    const providerAddr = await pool.ADDRESSES_PROVIDER();
    const addressesProvider = new ethers.Contract(providerAddr, [
      'function getPriceOracle() view returns (address)',
    ], provider);
    const oracleAddr = await addressesProvider.getPriceOracle();

    const oracleAbi = ['function getAssetPrice(address asset) view returns (uint256)'];
    const calls = missingAddresses.map((addr) => ({
      name: addr,
      target: oracleAddr,
      abi: oracleAbi,
      method: 'getAssetPrice',
      args: [addr],
    }));

    const { values } = await multicall(provider, calls, {
      allowFailure: true,
      context: 'Oracle-Prices',
      logErrors: false,
    });

    for (const addr of missingAddresses) {
      const rawPrice = values[addr];
      if (rawPrice != null && BigInt(rawPrice) > 0n) {
        prices.set(addr.toLowerCase(), Number(rawPrice) / 1e8);
      }
    }

    if (prices.size > 0) {
      console.log(`[Discovery] Fetched ${prices.size}/${missingAddresses.length} prices from Aave oracle`);
    }
  } catch (err) {
    console.warn(`[Discovery] Aave oracle price fetch failed: ${err.message}`);
  }

  return prices;
}

/**
 * Enrich markets that have token-denominated amounts but null USD values.
 * Two-pass approach:
 *   1. Use prices already in tokenPrices (from Aave, Morpho, Compound adapters)
 *   2. For still-missing tokens, fetch from Aave oracle via multicall (1 RPC call)
 *
 * @param {Array} allMarkets
 * @param {Map<string, number>} tokenPrices
 * @param {string} [chain] - If provided with provider, enables oracle fallback
 * @param {import('ethers').Provider} [provider]
 */
async function enrichNullUsdValues(allMarkets, tokenPrices, chain, provider) {
  // Pass 1: use existing tokenPrices
  let enriched = 0;
  const stillMissing = new Set(); // tokens we still need prices for

  for (const market of allMarkets) {
    if (market.totalSupplyUsd == null) {
      const tokenAmount = market.raw?.totalSupplyTokens ?? market.raw?.totalSupply;
      const addr = market.collateral.address.toLowerCase();
      const price = tokenPrices.get(addr);
      if (tokenAmount != null && price) {
        market.totalSupplyUsd = Number(tokenAmount) * price;
        enriched++;
      } else if (tokenAmount != null && !price) {
        stillMissing.add(addr);
      }
    }
    if (market.totalBorrowUsd == null) {
      const tokenAmount = market.raw?.totalBorrowTokens ?? market.raw?.totalBorrow;
      const addr = market.loan.address.toLowerCase();
      const price = tokenPrices.get(addr);
      if (tokenAmount != null && price) {
        market.totalBorrowUsd = Number(tokenAmount) * price;
        enriched++;
      } else if (tokenAmount != null && !price) {
        stillMissing.add(addr);
      }
    }
  }

  if (enriched > 0) {
    console.log(`[Discovery] Enriched ${enriched} null USD values from cross-protocol prices`);
  }

  // Pass 2: fetch missing prices from Aave oracle
  if (stillMissing.size > 0 && chain && provider) {
    console.log(`[Discovery] ${stillMissing.size} tokens still missing prices, querying Aave oracle...`);
    const oraclePrices = await fetchOraclePrices([...stillMissing], chain, provider);

    // Merge into tokenPrices for future use
    for (const [addr, price] of oraclePrices) {
      tokenPrices.set(addr, price);
    }

    // Pass 2 enrichment
    let enriched2 = 0;
    for (const market of allMarkets) {
      if (market.totalSupplyUsd == null) {
        const tokenAmount = market.raw?.totalSupplyTokens ?? market.raw?.totalSupply;
        const price = tokenPrices.get(market.collateral.address.toLowerCase());
        if (tokenAmount != null && price) {
          market.totalSupplyUsd = Number(tokenAmount) * price;
          enriched2++;
        }
      }
      if (market.totalBorrowUsd == null) {
        const tokenAmount = market.raw?.totalBorrowTokens ?? market.raw?.totalBorrow;
        const price = tokenPrices.get(market.loan.address.toLowerCase());
        if (tokenAmount != null && price) {
          market.totalBorrowUsd = Number(tokenAmount) * price;
          enriched2++;
        }
      }
    }
    if (enriched2 > 0) {
      console.log(`[Discovery] Enriched ${enriched2} more values from Aave oracle`);
    }
  }
}

/**
 * Load lending data from raw files (latest per protocol) and compute correlations + token prices.
 * Used by DEX, flash loan, and cross-DEX steps that all need correlated pairs.
 *
 * @param {string} chain
 * @returns {{ allMarkets: Array, correlated: Array, uncategorized: Array, tokenPrices: Map<string,number> }}
 */
async function loadLendingAndCorrelate(chain) {
  const allMarkets = readProtocolOutputs(chain);
  if (allMarkets.length === 0) {
    console.error(`No lending data found for ${chain}. Run --protocol first.`);
    process.exit(1);
  }

  const correlated = findCorrelatedPairs(allMarkets);
  const uncategorized = findUncategorizedTokens(allMarkets);

  // Build tokenPrices map
  const tokenPrices = new Map();
  for (const market of allMarkets) {
    const collPrice = market.raw?.collateralPriceUsd ?? market.collateralPriceUsd;
    const loanPrice = market.raw?.loanPriceUsd ?? market.loanPriceUsd;
    if (collPrice) tokenPrices.set(market.collateral.address.toLowerCase(), collPrice);
    if (loanPrice) tokenPrices.set(market.loan.address.toLowerCase(), loanPrice);
  }

  await enrichNullUsdValues(allMarkets, tokenPrices);

  return { allMarkets, correlated, uncategorized, tokenPrices };
}

/**
 * Build enriched candidate objects from correlated pairs and all intermediate data.
 *
 * @param {Array} correlated - Correlated pairs from findCorrelatedPairs()
 * @param {Map} poolMap - Merged DEX pools (pairKey → pool[])
 * @param {Map} flashLoanByToken - address → { provider → FlashLoanLiquidity }
 * @param {Map} defillamaMap - pairKey → comparison data
 * @param {Map} dexscreenerMap - pairKey → comparison data
 * @param {Map} geckoTerminalMap - pairKey → comparison data
 * @returns {Array} Sorted candidate array
 */
function buildCandidates(correlated, poolMap, flashLoanByToken, defillamaMap, dexscreenerMap, geckoTerminalMap, tokenPrices) {
  const candidates = correlated.map((pair) => {
    const key = pairKey(pair);
    const pools = poolMap.get(key) ?? [];

    // Build flash loan summary for both tokens (with USD conversion)
    const flashLoan = {};
    for (const token of [pair.token0, pair.token1]) {
      const tokenFlash = flashLoanByToken.get(token.address.toLowerCase());
      if (tokenFlash) {
        const priceUsd = tokenPrices.get(token.address.toLowerCase()) ?? null;
        flashLoan[token.symbol] = Object.values(tokenFlash).map((fl) => {
          const liq = parseFloat(fl.liquidity);
          return {
            provider: fl.provider,
            liquidity: fl.liquidity,
            liquidityUsd: priceUsd != null && Number.isFinite(liq) ? liq * priceUsd : null,
            liquidityWei: fl.liquidityWei.toString(),
          };
        });
      }
    }

    // Summarize lending markets per protocol + direction
    const lendingMarkets = pair.markets.map((m) => ({
      protocol: m.protocol,
      marketId: m.marketId,
      direction: `${m.collateral.symbol}_collateral_${m.loan.symbol}_debt`,
      ltv: m.ltv,
      liquidationThreshold: m.liquidationThreshold,
      eModeLtv: m.eModeLtv ?? null,
      eModeLiquidationThreshold: m.eModeLiquidationThreshold ?? null,
      eModeLabel: m.eModeLabel ?? null,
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

    // Cross-DEX comparison data (if available)
    const defillamaComparison = defillamaMap.get(key) ?? null;
    const dexScreenerComparison = dexscreenerMap.get(key) ?? null;
    const geckoTerminalComparison = geckoTerminalMap.get(key) ?? null;

    return {
      pair: `${pair.token0.symbol}/${pair.token1.symbol}`,
      category: pair.category,
      token0: pair.token0,
      token1: pair.token1,
      lendingMarkets,
      flashLoan,
      dexPools: pools,
      defillamaComparison,
      dexScreenerComparison,
      geckoTerminalComparison,
    };
  });

  // Sort by number of lending options (more options = more viable)
  candidates.sort((a, b) => b.lendingMarkets.length - a.lendingMarkets.length);

  return candidates;
}

// ─── Pipeline Steps ──────────────────────────────────────────

/**
 * Run lending protocol adapter(s) and write per-protocol intermediate files.
 */
async function runDiscovery(opts) {
  const { chain, protocol, timestamp: explicitTimestamp } = opts;

  if (!rpcUrl[chain]) {
    console.error(`No RPC URL configured for chain "${chain}". Set RPC_URL_${chain.toUpperCase()} in .env`);
    process.exit(1);
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl[chain]);
  const timestamp = explicitTimestamp || formatTimestamp();

  console.log(`[Discovery] Chain: ${chain}, Timestamp: ${timestamp}`);

  // Load lending adapters
  const adapterDir = new URL('./lending/', import.meta.url).pathname;
  let lendingAdapters = await loadAdapters(adapterDir);

  // Filter to single protocol if not 'all'
  if (protocol !== 'all') {
    lendingAdapters = lendingAdapters.filter((a) => a.name === protocol);
    if (lendingAdapters.length === 0) {
      console.error(`No adapter found for protocol "${protocol}". Available adapters in ${adapterDir}`);
      process.exit(1);
    }
  }

  // Filter to adapters that support this chain
  lendingAdapters = lendingAdapters.filter((a) => a.supportedChains.includes(chain));

  if (lendingAdapters.length === 0) {
    console.error(`No lending adapters support chain "${chain}"`);
    process.exit(1);
  }

  console.log(`[Discovery] Running ${lendingAdapters.length} lending adapter(s): ${lendingAdapters.map((a) => a.name).join(', ')}`);

  for (const adapter of lendingAdapters) {
    console.log(`\n[Discovery] Running ${adapter.name} adapter...`);
    try {
      const markets = await adapter.discoverMarkets(chain, provider);
      console.log(`[Discovery] ${adapter.name}: found ${markets.length} markets`);
      writeProtocolOutput(timestamp, chain, adapter.name, markets);
    } catch (err) {
      console.error(`[Discovery] ${adapter.name} failed: ${err.message}`);
    }
  }

  console.log(`\n[Discovery] Lending step complete. Timestamp: ${timestamp}`);
}

/**
 * Run DEX pool discovery adapter(s) and write per-DEX intermediate files.
 */
async function runDex(opts) {
  const { chain, dex, timestamp: explicitTimestamp } = opts;
  const timestamp = explicitTimestamp || formatTimestamp();

  if (!rpcUrl[chain]) {
    console.error(`No RPC URL configured for chain "${chain}".`);
    process.exit(1);
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl[chain]);
  const { correlated, tokenPrices } = await loadLendingAndCorrelate(chain);

  if (correlated.length === 0) {
    console.log('[Discovery] No correlated pairs found.');
    return;
  }

  // Get adapters to run
  let adapters;
  if (dex === 'all') {
    adapters = getDexAdaptersForChain(chain);
  } else {
    const adapter = getDexAdapter(dex);
    if (!adapter) {
      console.error(`Unknown DEX adapter: "${dex}"`);
      process.exit(1);
    }
    if (!adapter.supportedChains.includes(chain)) {
      console.error(`DEX "${dex}" does not support chain "${chain}"`);
      process.exit(1);
    }
    adapters = [adapter];
  }

  console.log(`[Discovery] Running ${adapters.length} DEX adapter(s) on ${chain}: ${adapters.map((a) => a.name).join(', ')}`);

  // Run all adapters in parallel (safe now that Balancer V2/V3 share a unified adapter)
  await Promise.allSettled(
    adapters.map(async (adapter) => {
      try {
        console.log(`[Discovery] Running ${adapter.name}...`);
        const poolMap = await adapter.findPools(correlated, chain, provider, tokenPrices);
        const totalPools = [...poolMap.values()].reduce((sum, arr) => sum + arr.length, 0);
        console.log(`[Discovery] ${adapter.name}: ${totalPools} pools across ${poolMap.size} pairs`);
        writeDexOutput(timestamp, chain, adapter.name, poolMap);
      } catch (err) {
        console.error(`[Discovery] ${adapter.name} failed: ${err.message}`);
      }
    }),
  );
}

/**
 * Run flash loan liquidity discovery and write intermediate file.
 */
async function runFlashLoan(opts) {
  const { chain, flashLoan, timestamp: explicitTimestamp } = opts;
  const timestamp = explicitTimestamp || formatTimestamp();

  if (!rpcUrl[chain]) {
    console.error(`No RPC URL configured for chain "${chain}".`);
    process.exit(1);
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl[chain]);
  const { correlated } = await loadLendingAndCorrelate(chain);

  // Collect unique tokens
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

  // Load and run flash loan adapters
  const flashLoanDir = new URL('./flash-loan/', import.meta.url).pathname;
  const allFlashAdapters = await loadAdapters(flashLoanDir);
  let chainFlashAdapters;

  if (flashLoan === 'all') {
    chainFlashAdapters = allFlashAdapters.filter((a) => a.supportedChains.includes(chain));
  } else {
    const adapter = allFlashAdapters.find((a) => a.name === flashLoan);
    if (!adapter) {
      const available = allFlashAdapters.map((a) => a.name).join(', ');
      console.error(`Unknown flash loan adapter: "${flashLoan}". Available: ${available}`);
      process.exit(1);
    }
    if (!adapter.supportedChains.includes(chain)) {
      console.error(`Flash loan adapter "${flashLoan}" does not support chain "${chain}"`);
      process.exit(1);
    }
    chainFlashAdapters = [adapter];
  }

  console.log(`[Discovery] Running ${chainFlashAdapters.length} flash loan provider(s) on ${chain}: ${chainFlashAdapters.map((a) => a.name).join(', ')}`);

  const allFlashLoanData = [];

  await Promise.all(
    chainFlashAdapters.map(async (a) => {
      try {
        console.log(`[Discovery] Running flash loan adapter: ${a.name}...`);
        const results = await a.fetchLiquidity(chain, tokenList, provider);
        allFlashLoanData.push(...results);
        writeFlashLoanOutput(timestamp, chain, a.name, results);
      } catch (err) {
        console.error(`[Discovery] Flash loan adapter ${a.name} failed: ${err.message}`);
      }
    })
  );

  appendFlashLoanHistory(chain, allFlashLoanData);

  console.log(`[Discovery] Flash loan: ${allFlashLoanData.length} entries from ${chainFlashAdapters.map((a) => a.name).join(', ')}`);
}

/**
 * Run cross-DEX enrichment source(s) and write intermediate files.
 */
async function runCrossDex(opts) {
  const { chain, crossDex, timestamp: explicitTimestamp } = opts;
  const timestamp = explicitTimestamp || formatTimestamp();

  const { correlated } = await loadLendingAndCorrelate(chain);

  // Derive dexAdapterNames from DEX intermediate files
  const dexPoolMap = readDexOutputs(chain);
  const dexAdapterNames = [...new Set(
    [...dexPoolMap.values()].flat().map((p) => p.dex)
  )].sort();

  const sources = crossDex === 'all'
    ? ['defillama', 'dexscreener', 'gecko']
    : [crossDex];

  for (const source of sources) {
    try {
      let resultMap;
      switch (source) {
        case 'defillama':
          console.log('[Discovery] Fetching DeFiLlama cross-DEX TVL data...');
          resultMap = await fetchDefiLlamaComparison(correlated, chain, dexAdapterNames);
          break;
        case 'dexscreener':
          console.log('[Discovery] Fetching DexScreener liquidity data...');
          resultMap = await fetchDexScreenerComparison(correlated, chain, dexAdapterNames);
          break;
        case 'gecko':
          console.log('[Discovery] Fetching GeckoTerminal liquidity data...');
          resultMap = await fetchGeckoTerminalComparison(correlated, chain, dexAdapterNames);
          break;
        default:
          console.error(`Unknown cross-DEX source: "${source}". Use defillama, dexscreener, or gecko.`);
          continue;
      }
      writeCrossDexOutput(timestamp, chain, source, resultMap);
      console.log(`[Discovery] ${source}: ${resultMap.size} pair matches written`);
    } catch (err) {
      console.error(`[Discovery] ${source} failed: ${err.message}`);
    }
  }
}

/**
 * Merge all intermediate files into a final chain snapshot. No fetching.
 */
async function runMerge(opts) {
  const { chain, timestamp: explicitTimestamp } = opts;
  const timestamp = explicitTimestamp || formatTimestamp();

  if (!rpcUrl[chain]) {
    console.error(`No RPC URL configured for chain "${chain}".`);
    process.exit(1);
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl[chain]);

  console.log(`[Discovery] Merging latest raw data for ${chain} → merged/${timestamp}`);

  // Read all intermediate data (latest per adapter from raw/)
  const allMarkets = readProtocolOutputs(chain);
  if (allMarkets.length === 0) {
    console.error('No lending data found. Run --protocol first.');
    process.exit(1);
  }

  // Build tokenPrices and enrich null USD values (Euler, Fluid don't have on-chain USD oracles)
  const tokenPrices = new Map();
  for (const market of allMarkets) {
    const collPrice = market.raw?.collateralPriceUsd ?? market.collateralPriceUsd;
    const loanPrice = market.raw?.loanPriceUsd ?? market.loanPriceUsd;
    if (collPrice) tokenPrices.set(market.collateral.address.toLowerCase(), collPrice);
    if (loanPrice) tokenPrices.set(market.loan.address.toLowerCase(), loanPrice);
  }
  await enrichNullUsdValues(allMarkets, tokenPrices, chain, provider);

  const correlated = findCorrelatedPairs(allMarkets);
  const uncategorized = findUncategorizedTokens(allMarkets);
  const poolMap = readDexOutputs(chain);
  const flashLoanData = readFlashLoanOutput(chain);
  const { defillamaMap, dexscreenerMap, geckoTerminalMap } = readCrossDexOutputs(chain);

  // Index flash loan data by token
  const flashLoanByToken = new Map();
  for (const entry of flashLoanData) {
    const key = entry.tokenAddress.toLowerCase();
    if (!flashLoanByToken.has(key)) flashLoanByToken.set(key, {});
    flashLoanByToken.get(key)[entry.provider] = entry;
  }

  // Build candidates
  const candidates = buildCandidates(correlated, poolMap, flashLoanByToken, defillamaMap, dexscreenerMap, geckoTerminalMap, tokenPrices);

  // Derive adapter names from intermediate data
  const adapterNames = [...new Set(allMarkets.map((m) => m.protocol))];
  const flashLoanProviders = [...new Set(flashLoanData.map((e) => e.provider))];
  const dexAdapterNames = [...new Set([...poolMap.values()].flat().map((p) => p.dex))].sort();

  const blockNumber = await provider.getBlockNumber();

  writeChainSnapshot({
    timestamp,
    chain,
    chainId: chainIds[chain],
    blockNumber,
    adapters: adapterNames,
    flashLoanProviders,
    dexAdapters: dexAdapterNames,
    candidates,
    uncategorizedTokens: uncategorized,
    allMarkets,
  });

  // Print summary
  console.log('\n═══════════════════════════════════════════════');
  console.log(`  Discovery Merge Complete: ${chain}`);
  console.log('═══════════════════════════════════════════════');
  console.log(`  Lending markets:     ${allMarkets.length}`);
  console.log(`  Correlated pairs:    ${correlated.length}`);
  console.log(`  Has DEX pool:        ${candidates.filter((c) => c.dexPools.length > 0).length}`);
  console.log(`  With flash loans:    ${candidates.filter((c) => Object.keys(c.flashLoan).length > 0).length}`);
  console.log(`  DeFiLlama matches:   ${candidates.filter((c) => c.defillamaComparison !== null).length}`);
  console.log(`  DexScreener matches: ${candidates.filter((c) => c.dexScreenerComparison !== null).length}`);
  console.log(`  GeckoTerminal matches: ${candidates.filter((c) => c.geckoTerminalComparison !== null).length}`);
  console.log(`  Uncategorized tokens: ${uncategorized.length}`);
}

/**
 * Generate markdown reports from a merged snapshot.
 */
function runReport(opts) {
  const { chain, timestamp } = opts;
  generateReports(timestamp || 'latest', chain);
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

if (opts.report) {
  runReport(opts);
} else if (opts.merge) {
  runMerge(opts).catch((err) => {
    console.error('Discovery merge failed:', err);
    process.exit(1);
  });
} else if (opts.dex) {
  runDex(opts).catch((err) => {
    console.error('DEX discovery failed:', err);
    process.exit(1);
  });
} else if (opts.flashLoan) {
  runFlashLoan(opts).catch((err) => {
    console.error('Flash loan discovery failed:', err);
    process.exit(1);
  });
} else if (opts.crossDex) {
  runCrossDex(opts).catch((err) => {
    console.error('Cross-DEX enrichment failed:', err);
    process.exit(1);
  });
} else if (opts.protocol) {
  runDiscovery(opts).catch((err) => {
    console.error('Discovery failed:', err);
    process.exit(1);
  });
} else {
  console.error('Specify a mode: --protocol, --dex, --flash-loan, --cross-dex, --merge, or --report');
  printUsage();
  process.exit(1);
}
