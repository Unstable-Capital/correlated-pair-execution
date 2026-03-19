#!/usr/bin/env node
/**
 * Fetch historical swap data for simulation pairs.
 *
 * Usage:
 *   # Fetch by explicit pool
 *   node simulation/collectRaw/fetchHistory.js --chain mainnet --dex curve \
 *     --pool 0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7 --days 30
 *
 *   # Fetch by pair name (resolves dominant pool from latest discovery snapshot)
 *   node simulation/collectRaw/fetchHistory.js --chain mainnet --pair "USDC/USDT" --days 30
 *
 *   # Wipe cache and re-fetch
 *   node simulation/collectRaw/fetchHistory.js --chain mainnet --pair "wstETH/WETH" --days 30 --fresh
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { parseArgs } from 'node:util';
import { ethers } from 'ethers';
import { rpcUrl, blocksSubgraphUrl } from '../../config/urls.js';
import { chainId, avgBlockTimeMs } from '../../config/chains.js';
import { ensureHistoryCached } from './swapCache.js';

// Adapter registry — lazy imports to avoid loading unused adapters
const ADAPTER_MAP = {
  'uniswap-v3': () => import('./uniswapV3.js').then(m => m.default),
  'curve':      () => import('./curve.js').then(m => m.default),
  'fluid-dex':  () => import('./fluid.js').then(m => m.default),
  'balancer':   () => import('./balancer.js').then(m => m.default),
};

// Legacy name aliases (discovery snapshot uses these names)
// Note: balancer-v3 is NOT aliased — our adapter uses the V2 subgraph only.
// V3 pools will be skipped, falling through to the next pool by TVL.
const ADAPTER_ALIASES = {
  'uniswap-v3': 'uniswap-v3',
  'curve': 'curve',
  'fluid-dex': 'fluid-dex',
  'balancer-v2': 'balancer',
  'balancer': 'balancer',
};

function getAdapter(dexName) {
  const canonical = ADAPTER_ALIASES[dexName];
  if (!canonical || !ADAPTER_MAP[canonical]) return null;
  return ADAPTER_MAP[canonical]();
}

/**
 * Resolve --pair to pool + adapter from latest snapshot.
 * Order-independent, case-insensitive matching.
 */
function resolvePairFromSnapshot(chain, pairArg) {
  // Discovery snapshots live under discovery/, not simulation/
  const discoveryDir = path.resolve(import.meta.dirname, '../../discovery/snapshots');
  const snapshotFile = path.join(discoveryDir, 'merged/latest', `${chain}.json`);

  let actualPath = snapshotFile;
  if (!fs.existsSync(snapshotFile)) {
    const altPath = path.join(discoveryDir, 'latest', `${chain}.json`);
    if (!fs.existsSync(altPath)) {
      throw new Error(`No snapshot found at ${snapshotFile}. Run the discovery pipeline first.`);
    }
    actualPath = altPath;
  }

  const data = JSON.parse(fs.readFileSync(actualPath, 'utf8'));
  const [symA, symB] = pairArg.split('/').map(s => s.trim().toLowerCase());

  if (!symA || !symB) {
    throw new Error(`Invalid pair format "${pairArg}". Use "TOKEN0/TOKEN1" (e.g., "USDC/USDT")`);
  }

  // Find matching candidate (order-independent)
  const candidate = data.candidates.find(c => {
    const s0 = c.token0.symbol.toLowerCase();
    const s1 = c.token1.symbol.toLowerCase();
    return (s0 === symA && s1 === symB) || (s0 === symB && s1 === symA);
  });

  if (!candidate) {
    throw new Error(`Pair "${pairArg}" not found in ${chain} snapshot. Available pairs: ${
      data.candidates.slice(0, 10).map(c => c.pair).join(', ')
    }...`);
  }

  // Sort dex pools by TVL descending, find first with a supported adapter
  const pools = [...(candidate.dexPools || [])].sort((a, b) => (b.tvlUsd || 0) - (a.tvlUsd || 0));

  for (const pool of pools) {
    const canonical = ADAPTER_ALIASES[pool.dex];
    if (canonical && ADAPTER_MAP[canonical]) {
      return {
        poolAddress: pool.address,
        dex: canonical,
        tokenInfo: {
          token0: candidate.token0,
          token1: candidate.token1,
        },
        tvlUsd: pool.tvlUsd,
        pair: candidate.pair,
      };
    }
    console.warn(`[fetch-history] No adapter for ${pool.dex}, trying next pool...`);
  }

  throw new Error(`No supported DEX adapter for pair "${pairArg}". Pools: ${
    pools.map(p => `${p.dex} (${p.address.slice(0, 10)})`).join(', ')
  }`);
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      chain:  { type: 'string', default: 'mainnet' },
      dex:    { type: 'string' },
      pool:   { type: 'string' },
      pair:   { type: 'string' },
      days:   { type: 'string', default: '30' },
      fresh:  { type: 'boolean', default: false },
    },
  });

  const chain = args.chain;
  const days = parseInt(args.days, 10);
  if (isNaN(days) || days <= 0) throw new Error(`Invalid --days: ${args.days}`);

  let poolAddress, dex, tokenInfo, label;

  if (args.pair) {
    // Resolve from snapshot
    const resolved = resolvePairFromSnapshot(chain, args.pair);
    poolAddress = resolved.poolAddress;
    dex = resolved.dex;
    tokenInfo = resolved.tokenInfo;
    label = `${resolved.pair} via ${dex} (${poolAddress.slice(0, 10)}, TVL $${(resolved.tvlUsd / 1e6).toFixed(1)}M)`;
  } else if (args.pool && args.dex) {
    poolAddress = args.pool;
    dex = ADAPTER_ALIASES[args.dex] || args.dex;
    // tokenInfo is needed for Curve/Fluid/Balancer but can't be resolved without snapshot
    // For explicit --pool usage, attempt snapshot lookup by pool address
    tokenInfo = resolveTokenInfoByPool(chain, poolAddress);
    if (!tokenInfo && ['curve', 'fluid-dex', 'balancer'].includes(dex)) {
      throw new Error(`Cannot resolve tokenInfo for ${dex} pool ${poolAddress}. Use --pair instead, or ensure the pool is in the discovery snapshot.`);
    }
    label = `${dex} ${poolAddress.slice(0, 10)}`;
  } else {
    console.error('Usage: --pair "TOKEN0/TOKEN1" or --dex <name> --pool <address>');
    process.exit(1);
  }

  console.log(`\nFetching ${days} days of history for ${label} on ${chain}`);
  if (args.fresh) console.log('  --fresh: wiping existing cache');

  // Load adapter
  const adapter = await getAdapter(dex);
  if (!adapter) throw new Error(`No adapter registered for DEX "${dex}"`);

  // Create provider
  const rpc = rpcUrl[chain];
  if (!rpc) throw new Error(`Set RPC_URL_${chain.toUpperCase()} in .env`);
  const provider = new ethers.JsonRpcProvider(rpc);

  // Compute block range
  const currentBlock = await provider.getBlockNumber();
  const numericChainId = chainId[chain] || chainId.ethereum;
  const blockTimeMs = avgBlockTimeMs[numericChainId];
  if (!blockTimeMs) throw new Error(`No avgBlockTimeMs for chain ${chain}`);

  const blocksPerDay = Math.ceil(86_400_000 / blockTimeMs);
  const blockFrom = currentBlock - (days * blocksPerDay);
  const blockTo = currentBlock;

  console.log(`  Block range: ${blockFrom} → ${blockTo} (~${(blockTo - blockFrom).toLocaleString()} blocks)`);
  console.log(`  Token0: ${tokenInfo?.token0?.symbol ?? '?'} (${tokenInfo?.token0?.decimals ?? '?'} decimals)`);
  console.log(`  Token1: ${tokenInfo?.token1?.symbol ?? '?'} (${tokenInfo?.token1?.decimals ?? '?'} decimals)`);

  const startTime = Date.now();

  await ensureHistoryCached(adapter, chain, poolAddress, blockFrom, blockTo, {
    provider,
    tokenInfo,
    fresh: args.fresh,
    blocksSubgraphUrl: blocksSubgraphUrl[chain],
  });

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\nCompleted in ${elapsed}s`);
}

/**
 * Try to resolve tokenInfo from snapshot by pool address.
 * Returns minimal tokenInfo or null-ish defaults.
 */
function resolveTokenInfoByPool(chain, poolAddress) {
  try {
    const snapshotFile = path.resolve(import.meta.dirname, '../../discovery/snapshots/merged/latest', `${chain}.json`);
    if (!fs.existsSync(snapshotFile)) return null;
    const data = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
    const pool = poolAddress.toLowerCase();

    for (const c of data.candidates) {
      if (!c.dexPools) continue;
      for (const p of c.dexPools) {
        if (p.address.toLowerCase() === pool) {
          return { token0: c.token0, token1: c.token1 };
        }
      }
    }
  } catch {}
  console.warn('[fetch-history] Could not resolve tokenInfo from snapshot. Decimal normalization may be inaccurate.');
  return null;
}

main().catch(err => {
  console.error(err.message || err);
  process.exit(1);
});
