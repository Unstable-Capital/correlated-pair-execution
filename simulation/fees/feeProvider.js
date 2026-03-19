/**
 * Fetch and cache pool fees via Multicall3.
 *
 * Curve: each pool exposes `fee() → uint256` returning the fee in 1e10 units
 *   (e.g. 1500000 = 1.5 bps = 0.00015 decimal).
 *
 * Fluid: DexResolver at a fixed address exposes `getDexConfigs(address dex)`
 *   returning a struct with `fee` in 1e6 units (e.g. 100 = 1 bps = 0.0001 decimal).
 *
 * Caches results to simulation/snapshots/fees/{chain}_{dex}_{slice(0,10)}.fee.json
 * using saveMeta/loadMeta for atomic writes and corrupt-file resilience.
 */

import fs from 'fs';
import path from 'path';
import { createMulticaller } from '../../services/multicall.js';
import { loadMeta, saveMeta } from '../../services/rawDataCache/helpers.js';

const FEES_DIR = path.resolve(import.meta.dirname, '../snapshots/fees');

const CURVE_FEE_ABI = ['function fee() view returns (uint256)'];

const FLUID_DEX_RESOLVER_ABI = [
  'function getDexConfigs(address dex) view returns (tuple(bool isSmartCollateralEnabled, bool isSmartDebtEnabled, uint256 fee, uint256 revenueCut, uint256 upperRange, uint256 lowerRange, uint256 upperShiftThreshold, uint256 lowerShiftThreshold, uint256 shiftingTime, address centerPriceAddress, address hookAddress, uint256 maxCenterPrice, uint256 minCenterPrice, uint256 utilizationLimitToken0, uint256 utilizationLimitToken1, uint256 maxSupplyShares, uint256 maxBorrowShares))',
];

// DexResolver deployed at same address on mainnet, base, arbitrum
const FLUID_DEX_RESOLVER_ADDR = '0x11D80CfF056Cef4F9E6d23da8672fE9873e5cC07';

/**
 * Build cache file path for a pool's fee data.
 * @param {string} chain
 * @param {string} dex - 'curve' or 'fluid-dex'
 * @param {string} poolAddress - Lowercase pool address
 * @returns {string}
 */
function feeCachePath(chain, dex, poolAddress) {
  const first8 = poolAddress.slice(0, 10); // 0x + 8 hex chars
  return path.join(FEES_DIR, `${chain}_${dex}_${first8}.fee.json`);
}

/**
 * Check if cached fee is still valid.
 * @param {Object|null} cached
 * @param {number} maxAgeDays
 * @returns {boolean}
 */
function isCacheValid(cached, maxAgeDays) {
  if (!cached || !cached.fetchedAt) return false;
  const ageMs = Date.now() - new Date(cached.fetchedAt).getTime();
  return ageMs < maxAgeDays * 86400_000;
}

// ── Shared cache check/save helpers ──

/**
 * Check cache for a list of pool addresses, return hits and misses.
 */
function checkCache(chain, dex, poolAddresses, maxAgeDays) {
  const feeMap = new Map();
  const misses = [];
  for (const addr of poolAddresses) {
    const cachePath = feeCachePath(chain, dex, addr);
    const cached = loadMeta(cachePath);
    if (isCacheValid(cached, maxAgeDays) && Number.isFinite(cached.feeRate)) {
      feeMap.set(addr, cached.feeRate);
    } else {
      misses.push(addr);
    }
  }
  return { feeMap, misses };
}

/**
 * Persist a fee result to cache.
 */
function saveToCache(chain, dex, addr, feeRaw, feeRate, feeBps, blockNumber) {
  const cachePath = feeCachePath(chain, dex, addr);
  saveMeta(cachePath, {
    poolAddress: addr,
    feeRaw,
    feeRate,
    feeBps,
    fetchedAt: new Date().toISOString(),
    blockNumber,
  });
}

// ── Curve ──

/**
 * Fetch and cache pool fees for Curve pools.
 *
 * @param {import('ethers').Provider} provider
 * @param {string} chain
 * @param {string[]} poolAddresses - Lowercase pool address strings
 * @param {Object} [options]
 * @param {number} [options.maxAgeDays=30]
 * @returns {Promise<Map<string, number>>} Map of poolAddress → feeRate (decimal)
 */
export async function getPoolFees(provider, chain, poolAddresses, options = {}) {
  const { maxAgeDays = 30 } = options;
  fs.mkdirSync(FEES_DIR, { recursive: true });

  const { feeMap, misses } = checkCache(chain, 'curve', poolAddresses, maxAgeDays);
  if (misses.length === 0) return feeMap;

  const mc = createMulticaller(provider, { context: 'CurvePoolFees' });
  for (const addr of misses) {
    mc.add(addr, addr, CURVE_FEE_ABI, 'fee');
  }

  const { values, blockNumber } = await mc.execute();

  for (const addr of misses) {
    const rawFee = values[addr];
    if (rawFee == null) {
      console.warn(`[CurvePoolFees] fee() call failed for ${addr}, skipping`);
      continue;
    }

    const feeRaw = Number(rawFee);
    if (!Number.isFinite(feeRaw) || feeRaw < 0 || feeRaw > 1e8) {
      console.warn(`[CurvePoolFees] fee() returned unexpected value ${rawFee} for ${addr}, skipping`);
      continue;
    }
    const feeRate = feeRaw / 1e10;
    const feeBps = feeRate * 10000;

    feeMap.set(addr, feeRate);
    saveToCache(chain, 'curve', addr, feeRaw, feeRate, feeBps, blockNumber);
  }

  return feeMap;
}

// ── Fluid ──

/**
 * Fetch and cache pool fees for Fluid DEX pools.
 * Uses DexResolver.getDexConfigs(address) — fee field in 1e6 units.
 *
 * @param {import('ethers').Provider} provider
 * @param {string} chain
 * @param {string[]} poolAddresses - Lowercase pool address strings
 * @param {Object} [options]
 * @param {number} [options.maxAgeDays=30]
 * @returns {Promise<Map<string, number>>} Map of poolAddress → feeRate (decimal)
 */
export async function getFluidPoolFees(provider, chain, poolAddresses, options = {}) {
  const { maxAgeDays = 30 } = options;
  fs.mkdirSync(FEES_DIR, { recursive: true });

  const { feeMap, misses } = checkCache(chain, 'fluid-dex', poolAddresses, maxAgeDays);
  if (misses.length === 0) return feeMap;

  // Each getDexConfigs call takes the pool address as argument, targets the resolver
  const mc = createMulticaller(provider, { context: 'FluidPoolFees' });
  for (const addr of misses) {
    mc.add(addr, FLUID_DEX_RESOLVER_ADDR, FLUID_DEX_RESOLVER_ABI, 'getDexConfigs', [addr]);
  }

  const { values, blockNumber } = await mc.execute();

  for (const addr of misses) {
    const config = values[addr];
    if (config == null) {
      console.warn(`[FluidPoolFees] getDexConfigs() failed for ${addr}, skipping`);
      continue;
    }

    // config is a tuple — fee is the 3rd field (index 2)
    const feeRaw = Number(config.fee ?? config[2]);
    if (!Number.isFinite(feeRaw) || feeRaw < 0 || feeRaw > 100_000) {
      console.warn(`[FluidPoolFees] getDexConfigs() returned unexpected fee ${feeRaw} for ${addr}, skipping`);
      continue;
    }
    const feeRate = feeRaw / 1_000_000; // 100 = 1 bps = 0.0001
    const feeBps = feeRate * 10000;

    feeMap.set(addr, feeRate);
    saveToCache(chain, 'fluid-dex', addr, feeRaw, feeRate, feeBps, blockNumber);
  }

  return feeMap;
}
