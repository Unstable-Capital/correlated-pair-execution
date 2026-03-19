#!/usr/bin/env node
/**
 * Curve StableSwap Price Impact & Bid-Ask Spread Analysis
 *
 * For each Curve pool in sim_config, queries get_dy() in BOTH directions at
 * increasing trade sizes. Measures:
 *   - Price impact (size-dependent slippage vs reference rate)
 *   - Bid-ask spread (difference between buy and sell execution rates)
 *   - Round-trip cost verification (should ≈ 2× one-way fee for tiny trades)
 *
 * Usage:
 *   node simulation/exploration/curvePriceImpact.js [config_path]
 *
 * Output:
 *   simulation/exploration/output/curve_price_impact.json
 *   Console table summary
 */

import { ethers } from 'ethers';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUTPUT_DIR = path.join(__dirname, 'output');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const RPC_URL = process.env.RPC_URL_MAINNET;
if (!RPC_URL) throw new Error('Set RPC_URL_MAINNET in .env');

const POOL_ABI_INT128 = [
  'function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)',
  'function balances(uint256 i) view returns (uint256)',
  'function fee() view returns (uint256)',
  'function A() view returns (uint256)',
  'function coins(uint256 i) view returns (address)',
];

const POOL_ABI_UINT256 = [
  'function get_dy(uint256 i, uint256 j, uint256 dx) view returns (uint256)',
  'function balances(uint256 i) view returns (uint256)',
  'function fee() view returns (uint256)',
  'function A() view returns (uint256)',
  'function coins(uint256 i) view returns (address)',
];

const ERC20_ABI = [
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];

const FEE_DENOMINATOR = 1e10;

// Trade sizes in token units (applied to both directions)
const TRADE_SIZES = [0.1, 1, 10, 100, 1_000, 10_000, 100_000, 1_000_000];

// ---------------------------------------------------------------------------
// Auto-discover pool coins
// ---------------------------------------------------------------------------

async function discoverPoolCoins(provider, poolAddress) {
  const pool = new ethers.Contract(poolAddress, POOL_ABI_INT128, provider);
  const coins = [];

  for (let idx = 0; idx < 8; idx++) {
    try {
      const addr = await pool.coins(idx);
      const token = new ethers.Contract(addr, ERC20_ABI, provider);
      const [symbol, decimals] = await Promise.all([
        token.symbol(),
        token.decimals(),
      ]);
      coins.push({ index: idx, address: addr, symbol, decimals: Number(decimals) });
    } catch {
      break;
    }
  }

  return coins;
}

function findCoinBySymbol(coins, symbol) {
  const target = symbol.toLowerCase();
  const match = coins.find(c => c.symbol.toLowerCase() === target);
  return match ? { index: match.index, decimals: match.decimals, symbol: match.symbol } : null;
}

// ---------------------------------------------------------------------------
// Pool analysis — both directions
// ---------------------------------------------------------------------------

async function analyzePool(provider, poolConfig, discoveredCoins) {
  const { poolAddress, token0, token1 } = poolConfig;

  const coin0 = findCoinBySymbol(discoveredCoins, token0);
  const coin1 = findCoinBySymbol(discoveredCoins, token1);

  if (!coin0 || !coin1) {
    const available = discoveredCoins.map(c => `${c.symbol}(${c.index})`).join(', ');
    throw new Error(`Cannot find ${token0}/${token1} in pool coins: [${available}]`);
  }

  const i = coin0.index;
  const j = coin1.index;
  const dec0 = coin0.decimals;
  const dec1 = coin1.decimals;

  console.log(`  Coins: ${token0}=idx${i}(${dec0}d), ${token1}=idx${j}(${dec1}d) | All: ${discoveredCoins.map(c => `${c.symbol}(${c.index})`).join(', ')}`);

  // Try int128 first, fall back to uint256
  let contract = new ethers.Contract(poolAddress, POOL_ABI_INT128, provider);

  let fee, ampFactor, balance0, balance1;
  try {
    [fee, ampFactor, balance0, balance1] = await Promise.all([
      contract.fee(), contract.A(), contract.balances(i), contract.balances(j),
    ]);
  } catch {
    contract = new ethers.Contract(poolAddress, POOL_ABI_UINT256, provider);
    [fee, ampFactor, balance0, balance1] = await Promise.all([
      contract.fee(), contract.A(), contract.balances(i), contract.balances(j),
    ]);
  }

  const feeRate = Number(fee) / FEE_DENOMINATOR;
  const feeBps = feeRate * 10000;
  const tvl0 = Number(ethers.formatUnits(balance0, dec0));
  const tvl1 = Number(ethers.formatUnits(balance1, dec1));
  const name = `${token0}/${token1}`;

  console.log(`  Fee: ${feeBps.toFixed(2)} bps | A: ${ampFactor.toString()} | TVL: ${tvl0.toLocaleString()} ${token0} + ${tvl1.toLocaleString()} ${token1}`);

  const results = [];

  for (const size of TRADE_SIZES) {
    // Skip sizes larger than pool TVL
    if (size > tvl0 * 0.9 || size > tvl1 * 0.9) {
      results.push({ size, skipped: 'exceeds pool TVL' });
      continue;
    }

    const dx0 = ethers.parseUnits(size.toString(), dec0);
    const dx1 = ethers.parseUnits(size.toString(), dec1);

    let dy_0to1, dy_1to0;
    try {
      [dy_0to1, dy_1to0] = await Promise.all([
        contract.get_dy(i, j, dx0),  // token0 → token1
        contract.get_dy(j, i, dx1),  // token1 → token0
      ]);
    } catch (err) {
      results.push({ size, error: err.message?.slice(0, 80) });
      continue;
    }

    const out_0to1 = Number(ethers.formatUnits(dy_0to1, dec1)); // token1 received
    const out_1to0 = Number(ethers.formatUnits(dy_1to0, dec0)); // token0 received

    // Execution rates (after fee) in token1/token0 terms
    // Direction 0→1: sell token0, rate = output_token1 / input_token0 (natural)
    // Direction 1→0: sell token1, rate = input_token1 / output_token0 (inverted to same terms)
    const rate_0to1 = out_0to1 / size;         // "bid" — what you get selling token0
    const rate_1to0 = size / out_1to0;         // "ask" — what you pay buying token0

    // Before-fee rates
    const rate_0to1_bf = (out_0to1 / (1 - feeRate)) / size;
    const rate_1to0_bf = size / (out_1to0 / (1 - feeRate));

    // Spread (ask - bid) in bps of mid
    const mid = (rate_0to1 + rate_1to0) / 2;
    const spreadBps = ((rate_1to0 - rate_0to1) / mid) * 10000;

    // Round trip: start with `size` of token0, swap to token1, swap back
    // RT cost = 1 - (get_dy(j,i, get_dy(i,j, size)) / size)
    // For efficiency, approximate: RT ≈ 1 - (rate_0to1 / rate_1to0)
    const rtCostBps = (1 - rate_0to1 / rate_1to0) * 10000;

    // Expected round trip from fee alone: 2 × fee (for small trades)
    const expectedRtFeeBps = 2 * feeBps;

    // Price impact: difference between this size's spread and the smallest size's spread
    // Will be computed in post-processing (need reference from 0.1 size)

    results.push({
      size,
      rate_0to1,
      rate_1to0,
      rate_0to1_bf,
      rate_1to0_bf,
      spreadBps,
      rtCostBps,
      expectedRtFeeBps,
    });
  }

  // Compute price impact relative to smallest trade
  const ref = results.find(r => r.rate_0to1 && !r.error && !r.skipped);
  if (ref) {
    for (const r of results) {
      if (r.error || r.skipped || !r.rate_0to1) continue;
      // Price impact = additional spread beyond the reference (smallest) trade
      r.impactBps = r.spreadBps - ref.spreadBps;
    }
  }

  // Print per-size details
  console.log(`  ${'Size'.padStart(12)} | ${'0→1 rate'.padStart(14)} | ${'1→0 rate'.padStart(14)} | ${'Spread(bps)'.padStart(12)} | ${'RT cost(bps)'.padStart(13)} | ${'2×fee(bps)'.padStart(11)} | ${'Impact(bps)'.padStart(12)}`);
  console.log(`  ${'-'.repeat(100)}`);

  for (const r of results) {
    if (r.skipped) {
      console.log(`  ${r.size.toString().padStart(12)} | skipped: ${r.skipped}`);
      continue;
    }
    if (r.error) {
      console.log(`  ${r.size.toString().padStart(12)} | error: ${r.error}`);
      continue;
    }
    console.log(
      `  ${r.size.toString().padStart(12)} | ${r.rate_0to1.toFixed(10).padStart(14)} | ${r.rate_1to0.toFixed(10).padStart(14)} | ${r.spreadBps.toFixed(4).padStart(12)} | ${r.rtCostBps.toFixed(4).padStart(13)} | ${r.expectedRtFeeBps.toFixed(2).padStart(11)} | ${(r.impactBps ?? 0).toFixed(4).padStart(12)}`
    );
  }

  return {
    pool: name,
    address: poolAddress,
    token0, token1,
    coinIndex0: i, coinIndex1: j,
    decimals0: dec0, decimals1: dec1,
    feeBps,
    ampFactor: Number(ampFactor),
    tvl0, tvl1,
    allCoins: discoveredCoins.map(c => ({ symbol: c.symbol, index: c.index, decimals: c.decimals })),
    trades: results,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const configPath = process.argv[2] || path.join(__dirname, '..', 'sim_config_mainnet_test.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

  const curvePairs = config.pairs.filter(p => p.dex === 'curve');
  if (curvePairs.length === 0) {
    console.log('No Curve pools found in config');
    return;
  }

  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const blockNumber = await provider.getBlockNumber();
  console.log(`Block: ${blockNumber}`);
  console.log(`Analyzing ${curvePairs.length} Curve pools — both directions\n`);

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const allResults = [];

  for (const pair of curvePairs) {
    console.log(`\n=== ${pair.token0}/${pair.token1} (${pair.poolAddress.slice(0, 10)}...) ===`);

    try {
      const coins = await discoverPoolCoins(provider, pair.poolAddress);
      if (coins.length === 0) throw new Error('No coins found in pool');
      const result = await analyzePool(provider, pair, coins);
      allResults.push(result);
    } catch (err) {
      console.error(`  FAILED: ${err.message}`);
      allResults.push({ pool: `${pair.token0}/${pair.token1}`, address: pair.poolAddress, error: err.message });
    }
  }

  // Summary table: spread at each size
  console.log('\n' + '='.repeat(160));
  console.log('SUMMARY: Bid-Ask Spread (bps) by Trade Size — both directions');
  console.log('='.repeat(160));

  const validResults = allResults.filter(r => !r.error);
  const sizes = TRADE_SIZES;

  const header = ['Pool', 'Fee', 'A', 'TVL'].concat(sizes.map(s => s >= 1000 ? `${(s/1000)}K` : `${s}`));
  console.log(header.map(h => h.toString().padStart(14)).join(''));
  console.log('-'.repeat(160));

  for (const r of validResults) {
    const tvlMin = Math.min(r.tvl0, r.tvl1);
    const tvlStr = tvlMin > 1e6 ? `$${((r.tvl0 + r.tvl1) / 1e6).toFixed(1)}M` : `${r.tvl0.toFixed(0)}+${r.tvl1.toFixed(0)}`;

    const cols = [
      r.pool.padEnd(14),
      r.feeBps.toFixed(1).padStart(14),
      r.ampFactor.toString().padStart(14),
      tvlStr.padStart(14),
    ];

    for (const s of sizes) {
      const t = r.trades.find(t => t.size === s);
      if (!t || t.skipped || t.error) {
        cols.push('-'.padStart(14));
      } else {
        cols.push(t.spreadBps.toFixed(4).padStart(14));
      }
    }
    console.log(cols.join(''));
  }

  console.log('\n' + '='.repeat(160));
  console.log('SUMMARY: Price Impact (bps) vs smallest trade — additional spread from size');
  console.log('='.repeat(160));
  console.log(header.map(h => h.toString().padStart(14)).join(''));
  console.log('-'.repeat(160));

  for (const r of validResults) {
    const tvlMin = Math.min(r.tvl0, r.tvl1);
    const tvlStr = tvlMin > 1e6 ? `$${((r.tvl0 + r.tvl1) / 1e6).toFixed(1)}M` : `${r.tvl0.toFixed(0)}+${r.tvl1.toFixed(0)}`;

    const cols = [
      r.pool.padEnd(14),
      r.feeBps.toFixed(1).padStart(14),
      r.ampFactor.toString().padStart(14),
      tvlStr.padStart(14),
    ];

    for (const s of sizes) {
      const t = r.trades.find(t => t.size === s);
      if (!t || t.skipped || t.error || t.impactBps == null) {
        cols.push('-'.padStart(14));
      } else {
        cols.push(t.impactBps.toFixed(4).padStart(14));
      }
    }
    console.log(cols.join(''));
  }

  // Round trip verification
  console.log('\n' + '='.repeat(100));
  console.log('VERIFICATION: Round-trip cost at 0.1 tokens vs expected 2×fee');
  console.log('='.repeat(100));
  console.log(`${'Pool'.padEnd(20)} | ${'RT cost (bps)'.padStart(14)} | ${'2×fee (bps)'.padStart(14)} | ${'Diff (bps)'.padStart(14)}`);
  console.log('-'.repeat(70));

  for (const r of validResults) {
    const t = r.trades.find(t => t.size === 0.1);
    if (!t || t.error || t.skipped) continue;
    const diff = t.rtCostBps - t.expectedRtFeeBps;
    console.log(`${r.pool.padEnd(20)} | ${t.rtCostBps.toFixed(4).padStart(14)} | ${t.expectedRtFeeBps.toFixed(2).padStart(14)} | ${diff.toFixed(4).padStart(14)}`);
  }

  console.log('='.repeat(100));
  console.log('\nNote: Spread = ask_rate - bid_rate in bps of mid. RT cost ≈ spread for small trades.');
  console.log('Impact = spread(size) - spread(0.1), isolating size-dependent slippage from base fee.');

  // Save
  const outputPath = path.join(OUTPUT_DIR, 'curve_price_impact.json');
  fs.writeFileSync(outputPath, JSON.stringify({
    blockNumber,
    timestamp: new Date().toISOString(),
    configPath,
    results: allResults,
  }, null, 2));
  console.log(`\nFull results saved to: ${outputPath}`);
}

main().catch(err => {
  console.error('Failed:', err);
  process.exit(1);
});
