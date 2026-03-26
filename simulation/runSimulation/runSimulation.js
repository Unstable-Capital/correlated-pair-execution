#!/usr/bin/env node
/**
 * TWAP Mean-Reversion Simulation — Standalone CLI entry point.
 *
 * Auto-discovers pairs from cached swap data in simulation/snapshots/history/.
 * Checks each token against the yield token registry and errors if a yield token
 * is missing its exchange rate file.
 *
 * Usage:
 *   node simulation/runSimulation/runSimulation.js
 *   node simulation/runSimulation/runSimulation.js --window-days 7,14 --threshold-bps 5,10 --exec-delays 0,1,2
 *   node simulation/runSimulation/runSimulation.js --pools 0xbebc,0xe080
 *
 * Options:
 *   --pools 0xbebc,0xe080    Filter to specific pool address prefixes
 *   --window-days 14         TWAP window days (comma-separated, default: 14)
 *   --threshold-bps 10       Signal threshold in bps (comma-separated, default: 10)
 *   --exec-delays 1          Execution delay in blocks (comma-separated, default: 1)
 *   --no-plots               Skip plot data generation
 *   --plot-delays 0,1        Only generate plots for these exec delays
 */

import fs from 'fs';
import path from 'path';
import { runMultiConfig } from './tradeSimulator.js';
import {
  writeConfigResults, writePlotData, calculateMonthlyStats,
  strategySummaryRow, quarterlySummaryRows, writeSummaries,
} from './summarize.js';
import { readCachedHistory } from '../collectRaw/swapCache.js';
import { RateLookup } from '../collectRaw/rateLookup.js';
import { rateFilePath } from '../collectRaw/exchangeRateCache.js';
import { isYieldToken } from '../../config/rateTokens.js';
import { initWasm, getWasm } from '../../services/strategies/mean/wasmCompute.js';
import { JsonRpcProvider } from 'ethers';
import { rpcUrl } from '../../config/urls.js';
import { getPoolFees, getFluidPoolFees } from '../fees/feeProvider.js';
import { adjustMidPrice } from '../fees/feeAdjuster.js';

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

const HISTORY_DIR = path.resolve(import.meta.dirname, '../snapshots/history');

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {
    noPlots: false,
    plotDelays: null,
    pools: null,
    windowDays: null,
    thresholdBps: null,
    execDelays: null,
  };

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--no-plots') opts.noPlots = true;
    else if (args[i] === '--plot-delays' && args[i + 1]) opts.plotDelays = args[++i].split(',').map(Number);
    else if (args[i] === '--pools' && args[i + 1]) opts.pools = args[++i].split(',').map(s => s.trim().toLowerCase());
    else if (args[i] === '--window-days' && args[i + 1]) opts.windowDays = args[++i].split(',').map(Number);
    else if (args[i] === '--threshold-bps' && args[i + 1]) opts.thresholdBps = args[++i].split(',').map(Number);
    else if (args[i] === '--exec-delays' && args[i + 1]) opts.execDelays = args[++i].split(',').map(Number);
  }

  return opts;
}

/**
 * Resolve token symbol from address. Uses on-chain lookup with local cache.
 * Native ETH (0xEeee...) returns 'ETH', WETH returns 'WETH'.
 */
const NATIVE_ETH = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const symbolCache = new Map([[NATIVE_ETH, 'ETH']]);

async function resolveSymbol(provider, address) {
  const addr = address.toLowerCase();
  if (symbolCache.has(addr)) return symbolCache.get(addr);
  try {
    const { ethers } = await import('ethers');
    const contract = new ethers.Contract(address, ['function symbol() view returns (string)'], provider);
    const sym = await contract.symbol();
    symbolCache.set(addr, sym);
    return sym;
  } catch {
    return null;
  }
}

/**
 * Auto-discover pairs from cached swap data meta files.
 * Token symbols are resolved from stored addresses (ground truth from fetch time).
 * Checks yield token registry and validates rate file availability.
 */
async function discoverPairs(poolFilter, provider) {
  if (!fs.existsSync(HISTORY_DIR)) {
    throw new Error(`No swap data found at ${HISTORY_DIR}. Run fetchHistory.js first.`);
  }

  const metaFiles = fs.readdirSync(HISTORY_DIR).filter(f => f.endsWith('.meta.json'));
  const pairs = [];
  const missingRates = [];

  for (const file of metaFiles) {
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(path.join(HISTORY_DIR, file), 'utf8'));
    } catch (err) {
      console.warn(`  Skipping corrupt meta file ${file}: ${err.message}`);
      continue;
    }
    if (!meta.poolAddress || !meta.dex || !meta.chain) continue;
    if (meta.recordCount === 0) continue;

    // Apply pool filter if specified
    if (poolFilter) {
      const addr = meta.poolAddress.toLowerCase();
      if (!poolFilter.some(p => addr.startsWith(p))) continue;
    }

    // Resolve token symbols: prefer addresses (ground truth), fall back to stored symbols
    let token0, token1;
    if (meta.tokenAddresses && provider) {
      token0 = await resolveSymbol(provider, meta.tokenAddresses.token0);
      token1 = await resolveSymbol(provider, meta.tokenAddresses.token1);
      if (!token0 || !token1) {
        console.warn(`  Skipping ${meta.dex} ${meta.poolAddress.slice(0, 10)} — could not resolve token symbols from addresses`);
        continue;
      }
    } else if (meta.tokenSymbols) {
      token0 = meta.tokenSymbols.token0;
      token1 = meta.tokenSymbols.token1;
    } else {
      console.warn(`  Skipping ${meta.dex} ${meta.poolAddress.slice(0, 10)} — no tokenAddresses or tokenSymbols in meta (re-fetch with latest fetchHistory.js)`);
      continue;
    }

    // Check yield tokens — error if rate file is missing
    for (const symbol of [token0, token1]) {
      if (isYieldToken(symbol) && !fs.existsSync(rateFilePath(symbol, meta.chain))) {
        missingRates.push({ symbol, chain: meta.chain });
      }
    }

    pairs.push({
      chain: meta.chain,
      dex: meta.dex,
      poolAddress: meta.poolAddress,
      token0,
      token1,
      invertPrice: false,
      startBlock: meta.oldestBlock,
      endBlock: meta.newestBlock,
    });
  }

  // Error on missing rate files
  if (missingRates.length > 0) {
    // Group by chain for clear error messages
    const byChain = new Map();
    for (const { symbol, chain } of missingRates) {
      if (!byChain.has(chain)) byChain.set(chain, new Set());
      byChain.get(chain).add(symbol);
    }
    console.error(`\nMissing exchange rate files for yield-bearing tokens:`);
    for (const [chain, symbols] of byChain) {
      const symList = [...symbols].join(',');
      console.error(`  ${chain}: ${symList}`);
      console.error(`  Run: node simulation/collectRaw/fetchExchangeRates.js --chain ${chain} --tokens ${symList} --start-block <N> --end-block <N>`);
    }
    process.exit(1);
  }

  if (pairs.length === 0) {
    throw new Error('No pairs found. Check snapshots/history/ for meta files, or adjust --pools filter.');
  }

  return pairs;
}

// ---------------------------------------------------------------------------
// Data preparation (Stage 1)
// ---------------------------------------------------------------------------

function normalizeSwap(swap) {
  const normalized = { ...swap };
  normalized.timestamp = Number(swap.timestamp);
  if (normalized.blockNumber === undefined) {
    if (swap.transaction?.blockNumber !== undefined) {
      normalized.blockNumber = Number(swap.transaction.blockNumber);
    }
  } else {
    normalized.blockNumber = Number(normalized.blockNumber);
  }
  if (normalized.token0Amount !== undefined) {
    normalized.token0Amount = Number(normalized.token0Amount);
  }
  if (normalized.midPrice !== undefined) {
    normalized.midPrice = Number(normalized.midPrice);
  } else if (swap.sqrtPriceX96) {
    const sqrtPrice = Number(swap.sqrtPriceX96);
    const sqrtRatio = sqrtPrice / Math.pow(2, 96);
    normalized.midPrice = Math.pow(sqrtRatio, 2);
  }
  return normalized;
}

/**
 * Build aligned arrays from raw swaps with yield-token detrending.
 *
 * Detrending formula (applied in native token1/token0 frame, BEFORE invertPrice):
 *   detrendedRaw = rawMid * (r1 / r0)
 * where r0 = exchange rate of token0 (underlying per token0), r1 = same for token1.
 * Non-yield-bearing tokens have rate = 1.0.
 *
 * @param {Array} rawSwaps - From readCachedHistory
 * @param {Object} pairConfig - Pair configuration
 * @param {{ token0: RateLookup|null, token1: RateLookup|null }} rateLookups
 * @param {number} feeRate
 * @returns {{ blockNumbers: Float64Array, ratios: Float64Array, midPrices: Float64Array, timestamps: Float64Array }}
 */
function prepareData(rawSwaps, pairConfig, rateLookups, feeRate = 0, tokenDecimals) {
  const invertPrice = pairConfig.invertPrice ?? false;
  const ratioMin = pairConfig.ratioMin ?? 0.0;
  const ratioMax = pairConfig.ratioMax ?? Infinity;
  // Skip dust swaps — threshold: 100000 minimal units (max rounding deviation ~0.1 bps)
  if (!tokenDecimals) {
    console.warn(`  [prepareData] No tokenDecimals in cache meta — re-fetch with --fresh to populate. Skipping dust filter.`);
  }
  const dust0 = tokenDecimals ? 100000 / Math.pow(10, tokenDecimals.token0) : 0;
  const dust1 = tokenDecimals ? 100000 / Math.pow(10, tokenDecimals.token1) : 0;
  const swaps = rawSwaps.map(normalizeSwap).filter(s => {
    if (s.blockNumber === undefined || !Number.isFinite(s.midPrice) || s.midPrice <= 0) return false;
    // Reject dust swaps with extreme midPrices (e.g., 1e-20 from near-zero Curve amounts)
    if (s.midPrice < 1e-6 || s.midPrice > 1e6) return false;
    if (dust0 > 0) {
      const a0 = Math.abs(Number(s.token0Amount));
      const a1 = Math.abs(Number(s.token1Amount));
      if (a0 < dust0 && a1 < dust1) return false;
    }
    return true;
  });
  swaps.sort((a, b) => a.blockNumber - b.blockNumber || (a.logIndex ?? 0) - (b.logIndex ?? 0));

  // Group swaps by block, take last per block
  const blockMap = new Map();
  for (const s of swaps) {
    blockMap.set(s.blockNumber, s); // last wins (sorted by logIndex)
  }

  // Clip to intersection of swap range and rate data ranges (avoid stale extrapolation)
  let effectiveMinBlock = -Infinity;
  let effectiveMaxBlock = Infinity;
  if (rateLookups.token0) {
    effectiveMinBlock = Math.max(effectiveMinBlock, rateLookups.token0.minBlock);
    effectiveMaxBlock = Math.min(effectiveMaxBlock, rateLookups.token0.maxBlock);
  }
  if (rateLookups.token1) {
    effectiveMinBlock = Math.max(effectiveMinBlock, rateLookups.token1.minBlock);
    effectiveMaxBlock = Math.min(effectiveMaxBlock, rateLookups.token1.maxBlock);
  }

  // Build swap-block ratio records
  const swapBlocks = [];
  const allBlockNums = [...blockMap.keys()].sort((a, b) => a - b);
  const blockNums = allBlockNums.filter(bn => bn >= effectiveMinBlock && bn <= effectiveMaxBlock);
  if (blockNums.length < allBlockNums.length) {
    console.log(`  Rate-data intersection: ${blockNums.length.toLocaleString()} of ${allBlockNums.length.toLocaleString()} swap blocks (${allBlockNums[0]}-${allBlockNums[allBlockNums.length-1]} clipped to ${effectiveMinBlock}-${effectiveMaxBlock})`);
  }

  for (const bn of blockNums) {
    const swap = blockMap.get(bn);
    const ts = swap.timestamp;

    let rawMid = swap.midPrice;
    if (feeRate > 0) {
      if (!Number.isFinite(swap.token0Amount)) {
        console.warn(`[FeeCorrection] Swap at block ${bn} missing token0Amount, skipping fee adjustment`);
      } else {
        rawMid = adjustMidPrice(rawMid, swap.token0Amount, feeRate);
      }
    }

    // Detrend in native token1/token0 frame (before inversion)
    const r0 = rateLookups.token0 ? rateLookups.token0.getRate(bn) : 1.0;
    const r1 = rateLookups.token1 ? rateLookups.token1.getRate(bn) : 1.0;
    if (!Number.isFinite(r0) || r0 <= 0 || !Number.isFinite(r1) || r1 <= 0) continue;
    const detrendedRaw = rawMid * (r1 / r0);

    // Apply inversion
    const midPrice = invertPrice ? 1.0 / rawMid : rawMid;           // for P&L (non-detrended)
    const ratio = invertPrice ? 1.0 / detrendedRaw : detrendedRaw;  // for signals (detrended)

    // Filter extreme outliers (configurable per pair, default: no filter)
    if (ratio < ratioMin || ratio > ratioMax) continue;

    swapBlocks.push({
      blockNumber: bn,
      timestamp: ts,
      ratio,
      midPrice, // non-detrended, for P&L computation
    });
  }

  if (swapBlocks.length === 0) {
    throw new Error('No valid swap blocks after filtering');
  }

  // Create full block sequence and forward-fill RATIO
  const minBlock = swapBlocks[0].blockNumber;
  const maxBlock = swapBlocks[swapBlocks.length - 1].blockNumber;
  const totalBlocks = maxBlock - minBlock + 1;

  console.log(`  Block range: ${minBlock} to ${maxBlock} (${totalBlocks.toLocaleString()} blocks)`);
  console.log(`  Swap blocks: ${swapBlocks.length.toLocaleString()}`);

  // Allocate aligned arrays
  const blockNumbers = new Float64Array(totalBlocks);
  const ratios = new Float64Array(totalBlocks);
  const midPrices = new Float64Array(totalBlocks);
  const timestamps = new Float64Array(totalBlocks);

  // Index swap blocks for O(1) lookup
  const swapBlockMap = new Map();
  for (const sb of swapBlocks) {
    swapBlockMap.set(sb.blockNumber, sb);
  }

  // Forward-fill
  let lastRatio = NaN;
  let lastMidPrice = NaN;
  let lastTimestamp = NaN;

  for (let i = 0; i < totalBlocks; i++) {
    const bn = minBlock + i;
    blockNumbers[i] = bn;

    const sb = swapBlockMap.get(bn);
    if (sb) {
      lastRatio = sb.ratio;
      lastMidPrice = sb.midPrice;
      lastTimestamp = sb.timestamp;
    }

    ratios[i] = lastRatio;
    midPrices[i] = lastMidPrice;
    timestamps[i] = lastTimestamp;
  }

  // Drop leading NaN (blocks before first swap)
  let startIdx = 0;
  while (startIdx < totalBlocks && isNaN(ratios[startIdx])) startIdx++;

  if (startIdx > 0) {
    return {
      blockNumbers: blockNumbers.slice(startIdx),
      ratios: ratios.slice(startIdx),
      midPrices: midPrices.slice(startIdx),
      timestamps: timestamps.slice(startIdx),
    };
  }

  return { blockNumbers, ratios, midPrices, timestamps };
}

// ---------------------------------------------------------------------------
// Main simulation loop
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs();

  console.log('Auto-discovering pairs from simulation/snapshots/history/...');
  // Create provider for symbol resolution (reused later for fee fetching)
  const mainnetRpc = rpcUrl.mainnet;
  const mainnetProvider = mainnetRpc ? new JsonRpcProvider(mainnetRpc) : null;
  const pairs = await discoverPairs(opts.pools, mainnetProvider);
  const config = {
    pairs,
    twapWindowDays: opts.windowDays ?? [14],
    thresholdBps: opts.thresholdBps ?? [10],
    execDelays: opts.execDelays ?? [1],
    outputDir: './simulation_output',
    blocksPerDay: { base: 43200, arbitrum: 86400, mainnet: 7200 },
  };

  console.log('='.repeat(70));
  console.log('TWAP Mean-Reversion Simulation (WASM-accelerated)');
  console.log(`Pairs: ${config.pairs.length}`);
  console.log(`Windows: ${config.twapWindowDays.join(', ')} days`);
  console.log(`Thresholds: ${config.thresholdBps.join(', ')} bps`);
  console.log(`Exec delays: ${config.execDelays.join(', ')} blocks`);
  const totalConfigs = config.twapWindowDays.length * config.thresholdBps.length * config.execDelays.length;
  console.log(`Total configs per pair: ${totalConfigs}`);
  console.log(`Output: ${config.outputDir}`);
  console.log('='.repeat(70));

  // Init WASM and verify compute_twap is available
  await initWasm();
  const wasm = getWasm();
  if (typeof wasm.compute_twap !== 'function') {
    throw new Error('WASM module missing compute_twap — rebuild with: npm run build:wasm');
  }

  // Create run directory
  const now = new Date();
  const runTag = now.toISOString().replace(/[-:T.]/g, '').slice(0, 14) + '_sim';
  const runDir = path.join(config.outputDir, runTag);
  fs.mkdirSync(runDir, { recursive: true });

  // Save run info
  fs.writeFileSync(path.join(runDir, 'run_info.json'), JSON.stringify({
    startTime: now.toISOString(),
    config,
    opts,
  }, null, 2));

  // Pre-load yield token exchange rate lookups (deduplicated across chain+symbol)
  const rateLookupMap = new Map(); // "chain:symbol" -> RateLookup
  const seenKeys = new Set();
  for (const pair of config.pairs) {
    for (const symbol of [pair.token0, pair.token1]) {
      const key = `${pair.chain}:${symbol}`;
      if (seenKeys.has(key) || !isYieldToken(symbol)) continue;
      seenKeys.add(key);
      // Rate file existence already validated by discoverPairs()
      console.log(`Loading exchange rate: ${symbol} (${pair.chain})`);
      rateLookupMap.set(key, RateLookup.fromNdjson(rateFilePath(symbol, pair.chain)));
    }
  }

  // Pre-fetch pool fees for dexes that need mid-price correction
  const feeMap = new Map();
  const providers = new Map(); // chain -> JsonRpcProvider (shared across dexes)
  const feeDexes = [
    { dex: 'curve', fetcher: getPoolFees },
    { dex: 'fluid-dex', fetcher: getFluidPoolFees },
  ];
  for (const { dex, fetcher } of feeDexes) {
    const dexPairs = config.pairs.filter(p => p.dex === dex);
    if (dexPairs.length === 0) continue;
    const byChain = new Map();
    for (const p of dexPairs) {
      const chain = p.chain;
      if (!byChain.has(chain)) byChain.set(chain, []);
      byChain.get(chain).push(p.poolAddress.toLowerCase());
    }
    for (const [chain, addrs] of byChain) {
      const rpc = rpcUrl[chain];
      if (!rpc) {
        console.warn(`No RPC URL for ${chain}, skipping ${dex} fee correction`);
        continue;
      }
      try {
        if (!providers.has(chain)) providers.set(chain, new JsonRpcProvider(rpc));
        const chainFees = await fetcher(providers.get(chain), chain, addrs);
        for (const [addr, rate] of chainFees) feeMap.set(addr, rate);
      } catch (err) {
        console.warn(`${dex} fee fetch failed for ${chain}, proceeding without correction: ${err.message}`);
      }
    }
  }

  const strategySummaries = [];
  const quarterlySummaries = [];
  const t0 = Date.now();

  // Process pairs SEQUENTIALLY (memory bound — ~3GB per pair on Base)
  for (let pairIdx = 0; pairIdx < config.pairs.length; pairIdx++) {
    const pair = config.pairs[pairIdx];
    const pairLabel = `${pair.chain}:${pair.dex}:${pair.poolAddress.slice(0, 10)}`;
    console.log(`\n--- Pair ${pairIdx + 1}/${config.pairs.length}: ${pairLabel} ---`);

    // Load data from simulation cache
    const tLoad = Date.now();
    const { swaps: rawSwaps, tokenDecimals } = await readCachedHistory(pair.chain, pair.dex, pair.poolAddress, pair.startBlock, pair.endBlock);
    console.log(`  Loaded ${rawSwaps.length.toLocaleString()} swaps (${((Date.now() - tLoad) / 1000).toFixed(1)}s)`);

    if (rawSwaps.length === 0) {
      console.log(`  Skipping pair (no swap data).`);
      continue;
    }

    // Stage 1: Prepare data
    const tPrep = Date.now();
    const feeRate = feeMap.get(pair.poolAddress.toLowerCase()) ?? 0;
    const pairRateLookups = {
      token0: rateLookupMap.get(`${pair.chain}:${pair.token0}`) ?? null,
      token1: rateLookupMap.get(`${pair.chain}:${pair.token1}`) ?? null,
    };
    const data = prepareData(rawSwaps, pair, pairRateLookups, feeRate, tokenDecimals);
    console.log(`  Prepared ${data.ratios.length.toLocaleString()} blocks (${((Date.now() - tPrep) / 1000).toFixed(1)}s)`);

    // Create pair output directory
    const pairDir = path.join(runDir, `${pair.chain}_${pair.dex}_${pair.token0}_${pair.token1}`);

    // Process each window SEQUENTIALLY (WASM re-entrancy safety + memory)
    for (const twapDays of config.twapWindowDays) {
      const blocksPerDay = config.blocksPerDay[pair.chain] ?? 43200;
      const windowBlocks = twapDays * blocksPerDay;
      const windowLabel = `${twapDays}d`;

      // Stage 2: Compute TWAP via WASM
      const tTwap = Date.now();
      const twapArr = wasm.compute_twap(data.ratios, windowBlocks);
      console.log(`  ${windowLabel} TWAP: ${((Date.now() - tTwap) / 1000).toFixed(1)}s`);

      // Build configs for this window
      const configs = [];
      for (const thresholdBps of config.thresholdBps) {
        for (const execDelay of config.execDelays) {
          configs.push({ threshold_bps: thresholdBps, exec_delay: execDelay });
        }
      }

      // Stage 3: Run trade simulator
      const tSim = Date.now();
      const results = runMultiConfig(
        { ...data, twap: twapArr },
        configs,
      );
      console.log(`  ${windowLabel} signals: ${((Date.now() - tSim) / 1000).toFixed(1)}s (${configs.length} configs)`);

      // Build downsampled timeseries for plots (every 100th block)
      const plotTimeseries = [];
      for (let k = 0; k < data.ratios.length; k += 100) {
        plotTimeseries.push({
          timestamp: data.timestamps[k],
          ratio: data.ratios[k],
          twap: twapArr[k],
        });
      }

      // Stage 4: Write results
      const windowDir = path.join(pairDir, windowLabel);
      const plotDelays = opts.plotDelays ? new Set(opts.plotDelays) : new Set(config.execDelays);

      for (const r of results) {
        const bpsLabel = Number.isInteger(r.threshold_bps)
          ? `${r.threshold_bps}bps`
          : `${r.threshold_bps.toFixed(1)}bps`;

        console.log(`    ${windowLabel} ${bpsLabel} d${r.exec_delay}: ${r.trades.length} trades, ${r.entry_signals.length} entry signals, ${r.block_signal_count.toLocaleString()} block signals`);

        writeConfigResults({
          windowDir, windowLabel, bpsLabel, execDelay: r.exec_delay,
          trades: r.trades, entrySignals: r.entry_signals,
        });

        // Plot data (only for selected delays)
        if (!opts.noPlots && r.trades.length > 0 && plotDelays.has(r.exec_delay)) {
          const monthlyStats = calculateMonthlyStats(r.trades, r.entry_signals, r.block_signals_by_month);
          writePlotData({
            windowDir, windowLabel, bpsLabel,
            execDelay: r.exec_delay,
            twapDays, thresholdBps: r.threshold_bps,
            token0: pair.token0, token1: pair.token1, dex: pair.dex,
            trades: r.trades, entrySignals: r.entry_signals,
            blockSignalCount: r.block_signal_count,
            timeseries: plotTimeseries,
            monthlyStats,
          });
        }

        // Collect summaries
        const pairName = `${pair.token0}_${pair.token1}`;
        strategySummaries.push(strategySummaryRow({
          pairName, windowLabel, twapDays, thresholdBps: r.threshold_bps,
          execDelay: r.exec_delay, trades: r.trades,
          entrySignals: r.entry_signals, blockSignalCount: r.block_signal_count,
        }));
        quarterlySummaries.push(...quarterlySummaryRows({
          pairName, windowLabel, thresholdBps: r.threshold_bps,
          execDelay: r.exec_delay, trades: r.trades,
          entrySignals: r.entry_signals, blockSignalCount: r.block_signal_count,
        }));
      }

      // twapArr is a JS heap Float64Array (wasm-bindgen copies from WASM linear memory on return)
    }

    // Free pair data (let GC reclaim before next pair)
    console.log(`  Pair complete. Freeing memory.`);
  }

  // Write final summaries
  writeSummaries(runDir, strategySummaries, quarterlySummaries);

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n${'='.repeat(70)}`);
  console.log(`COMPLETE: ${elapsed}s total`);
  console.log(`Output: ${runDir}`);
  console.log(`Strategy summary: ${strategySummaries.length} configs`);
  console.log(`Quarterly summary: ${quarterlySummaries.length} rows`);
  console.log('='.repeat(70));
}

main().catch(err => {
  console.error('Simulation failed:', err);
  process.exit(1);
});
