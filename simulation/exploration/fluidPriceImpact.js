#!/usr/bin/env node
/**
 * Fluid DEX Price Impact & Bid-Ask Spread Analysis
 *
 * For each Fluid DEX pool in sim_config, queries estimateSwapIn() in BOTH
 * directions at increasing trade sizes. Also fetches lastStoredPrice (true mid)
 * from getDexPricesAndExchangePrices() and compares with fee-adjusted
 * execution rates to validate the zero-RPC mid-price approximation.
 *
 * Usage:
 *   node simulation/exploration/fluidPriceImpact.js [config_path]
 *
 * Output:
 *   simulation/exploration/output/fluid_price_impact.json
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

// DexResolver — view functions for token info and configs
const DEX_RESOLVER_ADDR = '0x11D80CfF056Cef4F9E6d23da8672fE9873e5cC07';
const DEX_RESOLVER_ABI = [
  'function getDexTokens(address dex) view returns (address token0, address token1)',
  'function getDexConfigs(address dex) view returns (tuple(bool isSmartCollateralEnabled, bool isSmartDebtEnabled, uint256 fee, uint256 revenueCut, uint256 upperRange, uint256 lowerRange, uint256 upperShiftThreshold, uint256 lowerShiftThreshold, uint256 shiftingTime, address centerPriceAddress, address hookAddress, uint256 maxCenterPrice, uint256 minCenterPrice, uint256 utilizationLimitToken0, uint256 utilizationLimitToken1, uint256 maxSupplyShares, uint256 maxBorrowShares))',
];

// DexReservesResolver — estimateSwapIn (payable, use staticCall) and price data
const RESERVES_RESOLVER_ADDR = '0x05Bd8269A20C472b148246De20E6852091BF16Ff';
const RESERVES_RESOLVER_ABI = [
  'function estimateSwapIn(address dex_, bool swap0to1_, uint256 amountIn_, uint256 amountOutMin_) payable returns (uint256 amountOut_)',
  'function getDexPricesAndExchangePrices(address dex_) returns (tuple(uint256 lastStoredPrice, uint256 centerPrice, uint256 upperRange, uint256 lowerRange, uint256 geometricMean, uint256 supplyToken0ExchangePrice, uint256 supplyToken1ExchangePrice, uint256 borrowToken0ExchangePrice, uint256 borrowToken1ExchangePrice))',
];

const ERC20_ABI = [
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];

const NATIVE_ETH = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const WETH_MAINNET = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';

// Trade sizes in token units (applied to both directions)
const TRADE_SIZES = [0.1, 1, 10, 100, 1_000, 10_000, 100_000, 1_000_000];

// ---------------------------------------------------------------------------
// Token discovery
// ---------------------------------------------------------------------------

async function discoverPoolTokens(provider, poolAddress) {
  const resolver = new ethers.Contract(DEX_RESOLVER_ADDR, DEX_RESOLVER_ABI, provider);
  const [t0Addr, t1Addr] = await resolver.getDexTokens(poolAddress);

  // Map native ETH to WETH
  const addr0 = t0Addr.toLowerCase() === NATIVE_ETH ? WETH_MAINNET : t0Addr;
  const addr1 = t1Addr.toLowerCase() === NATIVE_ETH ? WETH_MAINNET : t1Addr;

  const token0 = new ethers.Contract(addr0, ERC20_ABI, provider);
  const token1 = new ethers.Contract(addr1, ERC20_ABI, provider);

  const [sym0, dec0, sym1, dec1] = await Promise.all([
    token0.symbol(), token0.decimals(),
    token1.symbol(), token1.decimals(),
  ]);

  return {
    token0: { address: addr0, symbol: sym0, decimals: Number(dec0) },
    token1: { address: addr1, symbol: sym1, decimals: Number(dec1) },
  };
}

async function getPoolFee(provider, poolAddress) {
  const resolver = new ethers.Contract(DEX_RESOLVER_ADDR, DEX_RESOLVER_ABI, provider);
  const config = await resolver.getDexConfigs(poolAddress);
  // fee is in 4-decimal format: 10000 = 1%, 100 = 0.01%
  const feeRaw = Number(config.fee);
  const feeRate = feeRaw / 1_000_000; // as fraction (e.g., 0.0001 for 1 bps)
  const feeBps = feeRaw / 100;        // in bps
  return { feeRaw, feeRate, feeBps };
}

async function getLastStoredPrice(provider, poolAddress) {
  const resolver = new ethers.Contract(RESERVES_RESOLVER_ADDR, RESERVES_RESOLVER_ABI, provider);
  const pex = await resolver.getDexPricesAndExchangePrices.staticCall(poolAddress);
  // lastStoredPrice is in 1e27 precision, token1/token0 terms
  const lastStoredPrice = Number(pex.lastStoredPrice) / 1e27;
  const centerPrice = Number(pex.centerPrice) / 1e27;
  const geometricMean = Number(pex.geometricMean) / 1e27;
  return { lastStoredPrice, centerPrice, geometricMean };
}

// ---------------------------------------------------------------------------
// Pool analysis — both directions
// ---------------------------------------------------------------------------

async function analyzePool(provider, poolAddress, configToken0, configToken1) {
  // Discover on-chain tokens
  const tokens = await discoverPoolTokens(provider, poolAddress);
  const { token0, token1 } = tokens;

  console.log(`  On-chain tokens: ${token0.symbol}(${token0.decimals}d) / ${token1.symbol}(${token1.decimals}d)`);

  // Get fee
  const { feeRate, feeBps } = await getPoolFee(provider, poolAddress);
  console.log(`  Fee: ${feeBps.toFixed(2)} bps (rate: ${feeRate})`);

  // Get true mid price (lastStoredPrice)
  let prices;
  try {
    prices = await getLastStoredPrice(provider, poolAddress);
    console.log(`  lastStoredPrice: ${prices.lastStoredPrice.toFixed(10)} (token1/token0)`);
    console.log(`  centerPrice:     ${prices.centerPrice.toFixed(10)}`);
    console.log(`  geometricMean:   ${prices.geometricMean.toFixed(10)}`);
  } catch (err) {
    console.log(`  getDexPricesAndExchangePrices failed: ${err.message?.slice(0, 80)}`);
    prices = null;
  }

  const reservesResolver = new ethers.Contract(RESERVES_RESOLVER_ADDR, RESERVES_RESOLVER_ABI, provider);

  const results = [];

  for (const size of TRADE_SIZES) {
    const dx0 = ethers.parseUnits(size.toString(), token0.decimals);
    const dx1 = ethers.parseUnits(size.toString(), token1.decimals);

    let out_0to1, out_1to0;
    try {
      [out_0to1, out_1to0] = await Promise.all([
        reservesResolver.estimateSwapIn.staticCall(poolAddress, true, dx0, 0),
        reservesResolver.estimateSwapIn.staticCall(poolAddress, false, dx1, 0),
      ]);
    } catch (err) {
      console.log(`  ${size}: estimateSwapIn failed — ${err.message?.slice(0, 80)}`);
      results.push({ size, error: err.message?.slice(0, 80) });
      continue;
    }

    // estimateSwapIn returns 0 if swap would fail (exceeds limits)
    if (out_0to1 === 0n && out_1to0 === 0n) {
      results.push({ size, skipped: 'both directions returned 0 (exceeds limits)' });
      continue;
    }

    const outFloat_0to1 = Number(ethers.formatUnits(out_0to1, token1.decimals));
    const outFloat_1to0 = Number(ethers.formatUnits(out_1to0, token0.decimals));

    if (outFloat_0to1 === 0 || outFloat_1to0 === 0) {
      const failDir = outFloat_0to1 === 0 ? '0→1' : '1→0';
      results.push({ size, skipped: `${failDir} returned 0 (exceeds limits)` });
      continue;
    }

    // Execution rates (after fee) in token1/token0 terms
    // Direction 0→1: sell token0, get token1. Rate = output_t1 / input_t0
    // Direction 1→0: sell token1, get token0. Rate = input_t1 / output_t0
    const rate_0to1 = outFloat_0to1 / size;   // "bid" (sell token0)
    const rate_1to0 = size / outFloat_1to0;    // "ask" (buy token0)

    // Spread (ask - bid) in bps of mid
    const mid = (rate_0to1 + rate_1to0) / 2;
    const spreadBps = ((rate_1to0 - rate_0to1) / mid) * 10000;

    // Round-trip cost
    const rtCostBps = (1 - rate_0to1 / rate_1to0) * 10000;
    const expectedRtFeeBps = 2 * feeBps;

    // Fee-adjusted rates (zero-RPC approximation of true mid)
    // Fluid fee is on input: effectiveIn = amountIn * (1-fee)
    // For 0→1: execRate = trueRate * (1-fee), so trueMid = execRate / (1-fee)
    // For 1→0: execRate_inv = trueRate / (1-fee), so trueMid = execRate_inv * (1-fee)
    const feeAdjustedMid_from0to1 = rate_0to1 / (1 - feeRate);
    const feeAdjustedMid_from1to0 = rate_1to0 * (1 - feeRate);
    const feeAdjustedMid_avg = (feeAdjustedMid_from0to1 + feeAdjustedMid_from1to0) / 2;

    // Compare fee-adjusted mid with lastStoredPrice
    let deviationFromStoredBps = null;
    if (prices?.lastStoredPrice) {
      deviationFromStoredBps = ((feeAdjustedMid_avg - prices.lastStoredPrice) / prices.lastStoredPrice) * 10000;
    }

    results.push({
      size,
      rate_0to1,
      rate_1to0,
      spreadBps,
      rtCostBps,
      expectedRtFeeBps,
      feeAdjustedMid_from0to1,
      feeAdjustedMid_from1to0,
      feeAdjustedMid_avg,
      lastStoredPrice: prices?.lastStoredPrice ?? null,
      deviationFromStoredBps,
    });
  }

  // Compute price impact relative to smallest successful trade
  const ref = results.find(r => r.rate_0to1 && !r.error && !r.skipped);
  if (ref) {
    for (const r of results) {
      if (r.error || r.skipped || !r.rate_0to1) continue;
      r.impactBps = r.spreadBps - ref.spreadBps;
    }
  }

  // Print per-size details
  console.log(`  ${'Size'.padStart(12)} | ${'0→1 rate'.padStart(14)} | ${'1→0 rate'.padStart(14)} | ${'Spread'.padStart(10)} | ${'RT cost'.padStart(10)} | ${'2×fee'.padStart(8)} | ${'Impact'.padStart(10)} | ${'feeAdj mid'.padStart(14)} | ${'stored mid'.padStart(14)} | ${'Δ stored'.padStart(10)}`);
  console.log(`  ${'-'.repeat(130)}`);

  for (const r of results) {
    if (r.skipped) {
      console.log(`  ${r.size.toString().padStart(12)} | skipped: ${r.skipped}`);
      continue;
    }
    if (r.error) {
      console.log(`  ${r.size.toString().padStart(12)} | error: ${r.error}`);
      continue;
    }
    const storedStr = r.lastStoredPrice ? r.lastStoredPrice.toFixed(10).padStart(14) : '-'.padStart(14);
    const devStr = r.deviationFromStoredBps != null ? `${r.deviationFromStoredBps.toFixed(4)}`.padStart(10) : '-'.padStart(10);
    console.log(
      `  ${r.size.toString().padStart(12)} | ${r.rate_0to1.toFixed(10).padStart(14)} | ${r.rate_1to0.toFixed(10).padStart(14)} | ${r.spreadBps.toFixed(4).padStart(10)} | ${r.rtCostBps.toFixed(4).padStart(10)} | ${r.expectedRtFeeBps.toFixed(2).padStart(8)} | ${(r.impactBps ?? 0).toFixed(4).padStart(10)} | ${r.feeAdjustedMid_avg.toFixed(10).padStart(14)} | ${storedStr} | ${devStr}`
    );
  }

  return {
    pool: `${configToken0}/${configToken1}`,
    address: poolAddress,
    onChainToken0: token0.symbol,
    onChainToken1: token1.symbol,
    decimals0: token0.decimals,
    decimals1: token1.decimals,
    feeBps,
    feeRate,
    lastStoredPrice: prices?.lastStoredPrice ?? null,
    centerPrice: prices?.centerPrice ?? null,
    geometricMean: prices?.geometricMean ?? null,
    trades: results,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const configPath = process.argv[2] || path.join(__dirname, '..', 'sim_config_mainnet_test.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

  const fluidPairs = config.pairs.filter(p => p.dex === 'fluid-dex');
  if (fluidPairs.length === 0) {
    console.log('No Fluid DEX pools found in config');
    return;
  }

  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const blockNumber = await provider.getBlockNumber();
  console.log(`Block: ${blockNumber}`);
  console.log(`Analyzing ${fluidPairs.length} Fluid DEX pools — both directions\n`);

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const allResults = [];

  for (const pair of fluidPairs) {
    console.log(`\n=== ${pair.token0}/${pair.token1} (${pair.poolAddress.slice(0, 10)}...) ===`);

    try {
      const result = await analyzePool(provider, pair.poolAddress, pair.token0, pair.token1);
      allResults.push(result);
    } catch (err) {
      console.error(`  FAILED: ${err.message}`);
      allResults.push({ pool: `${pair.token0}/${pair.token1}`, address: pair.poolAddress, error: err.message });
    }
  }

  // Summary tables
  console.log('\n' + '='.repeat(160));
  console.log('SUMMARY: Bid-Ask Spread (bps) by Trade Size — both directions');
  console.log('='.repeat(160));

  const validResults = allResults.filter(r => !r.error);
  const sizes = TRADE_SIZES;

  const header = ['Pool', 'Fee', 'StoredPrice'].concat(sizes.map(s => s >= 1000 ? `${(s / 1000)}K` : `${s}`));
  console.log(header.map(h => h.toString().padStart(16)).join(''));
  console.log('-'.repeat(160));

  for (const r of validResults) {
    const cols = [
      r.pool.padEnd(16),
      r.feeBps.toFixed(2).padStart(16),
      (r.lastStoredPrice?.toFixed(6) ?? '-').padStart(16),
    ];
    for (const s of sizes) {
      const t = r.trades.find(t => t.size === s);
      if (!t || t.skipped || t.error) {
        cols.push('-'.padStart(16));
      } else {
        cols.push(t.spreadBps.toFixed(4).padStart(16));
      }
    }
    console.log(cols.join(''));
  }

  // Fee-adjusted mid vs lastStoredPrice
  console.log('\n' + '='.repeat(120));
  console.log('VALIDATION: Fee-adjusted mid vs lastStoredPrice (bps deviation) at 0.1 token');
  console.log('='.repeat(120));
  console.log(`${'Pool'.padEnd(20)} | ${'Fee(bps)'.padStart(10)} | ${'feeAdj mid'.padStart(14)} | ${'storedPrice'.padStart(14)} | ${'Δ (bps)'.padStart(10)} | ${'RT cost'.padStart(10)} | ${'2×fee'.padStart(8)}`);
  console.log('-'.repeat(100));

  for (const r of validResults) {
    const t = r.trades.find(t => t.size === 0.1);
    if (!t || t.error || t.skipped) continue;
    const storedStr = r.lastStoredPrice ? r.lastStoredPrice.toFixed(10) : '-';
    const devStr = t.deviationFromStoredBps != null ? t.deviationFromStoredBps.toFixed(4) : '-';
    console.log(
      `${r.pool.padEnd(20)} | ${r.feeBps.toFixed(2).padStart(10)} | ${t.feeAdjustedMid_avg.toFixed(10).padStart(14)} | ${storedStr.padStart(14)} | ${devStr.padStart(10)} | ${t.rtCostBps.toFixed(4).padStart(10)} | ${t.expectedRtFeeBps.toFixed(2).padStart(8)}`
    );
  }

  console.log('='.repeat(120));
  console.log('\nNote: Spread = ask - bid in bps of mid. RT cost ≈ 2×fee for tiny trades.');
  console.log('Fee-adjusted mid = avg of (bid/(1-fee), ask*(1-fee)). Should match lastStoredPrice.');
  console.log('Deviation > 1 bps suggests pool imbalance or price movement since last stored update.');

  // Save
  const outputPath = path.join(OUTPUT_DIR, 'fluid_price_impact.json');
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
