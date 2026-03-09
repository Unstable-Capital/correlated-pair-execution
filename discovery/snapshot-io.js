/**
 * Output formatting and snapshot management for pair discovery.
 *
 * Storage layout:
 *   discovery/snapshots/
 *   ├── raw/                              ← All intermediate fetches (never overwritten)
 *   │   ├── mainnet_aave_20260309_075105.json
 *   │   ├── mainnet_aave_20260310_120000.json
 *   │   ├── mainnet_dex_uniswap-v3_20260309_075105.json
 *   │   ├── mainnet_flash_20260309_075105.json
 *   │   ├── mainnet_defillama_20260309_075105.json
 *   │   └── ...
 *   ├── merged/                           ← Assembled snapshots
 *   │   ├── 20260310_120000/
 *   │   │   ├── mainnet.json
 *   │   │   └── base.json
 *   │   └── latest -> 20260310_120000
 *   └── flash_loan_history.ndjson         ← Append-only time series
 *
 * Write functions tag raw files with a timestamp suffix.
 * Read functions scan raw/ and pick the latest file per {chain}_{type} key.
 * Merge assembles latest raw data into merged/{timestamp}/.
 */

import fs from 'fs';
import path from 'path';

const SNAPSHOTS_DIR = new URL('./snapshots/', import.meta.url).pathname;
const RAW_DIR = path.join(SNAPSHOTS_DIR, 'raw');
const MERGED_DIR = path.join(SNAPSHOTS_DIR, 'merged');

// ─── Helpers ──────────────────────────────────────────────────

/**
 * Generate a timestamp string matching the project convention (YYYYMMDD_HHMMSS).
 * @param {Date} [date]
 * @returns {string}
 */
export function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '_',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * JSON.stringify replacer that converts BigInt to string.
 */
function bigintReplacer(_key, value) {
  return typeof value === 'bigint' ? value.toString() : value;
}

/**
 * Find the latest raw file matching a given prefix pattern.
 * Files are named: {prefix}_{YYYYMMDD_HHMMSS}.json
 * Returns the full path, or null if none found.
 *
 * @param {string} prefix - e.g., 'mainnet_aave' or 'mainnet_dex_uniswap-v3'
 * @returns {string|null}
 */
function findLatestRawFile(prefix) {
  if (!fs.existsSync(RAW_DIR)) return null;

  const pattern = `${prefix}_`;
  const matches = fs.readdirSync(RAW_DIR).filter(
    (f) => f.startsWith(pattern) && f.endsWith('.json')
  );

  if (matches.length === 0) return null;

  // Sort lexicographically — timestamp suffix ensures correct order
  matches.sort();
  return path.join(RAW_DIR, matches[matches.length - 1]);
}

/**
 * Find all latest raw files matching a glob-like prefix pattern for a chain.
 * For example, find all lending protocol files for 'mainnet' (mainnet_aave, mainnet_morpho, etc.)
 * but not DEX or flash loan files.
 *
 * @param {string} chain
 * @param {(filename: string) => boolean} filter - Additional filename filter
 * @returns {string[]} Array of full paths to the latest file per unique key
 */
function findLatestRawFiles(chain, filter) {
  if (!fs.existsSync(RAW_DIR)) return [];

  const allFiles = fs.readdirSync(RAW_DIR).filter(
    (f) => f.startsWith(`${chain}_`) && f.endsWith('.json') && filter(f)
  );

  // Group by key (everything before the timestamp suffix)
  // e.g., 'mainnet_aave_20260309_075105.json' → key: 'mainnet_aave'
  const byKey = new Map();
  for (const f of allFiles) {
    // Strip .json, then extract the timestamp (last 15 chars: YYYYMMDD_HHMMSS)
    const stem = f.slice(0, -5); // remove .json
    const tsMatch = stem.match(/_(\d{8}_\d{6})$/);
    if (!tsMatch) continue;
    const key = stem.slice(0, -(tsMatch[1].length + 1)); // remove _TIMESTAMP
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(f);
  }

  // Pick latest per key
  const latest = [];
  for (const [, files] of byKey) {
    files.sort();
    latest.push(path.join(RAW_DIR, files[files.length - 1]));
  }
  return latest;
}

// ─── Write Functions (raw/) ──────────────────────────────────

/**
 * Write per-protocol intermediate output to raw/.
 *
 * @param {string} timestamp - Timestamp suffix for the filename
 * @param {string} chain
 * @param {string} protocol - Adapter name (e.g., 'aave', 'morpho')
 * @param {import('./lending/ILendingAdapter.js').LendingMarket[]} markets
 */
export function writeProtocolOutput(timestamp, chain, protocol, markets) {
  ensureDir(RAW_DIR);
  const filePath = path.join(RAW_DIR, `${chain}_${protocol}_${timestamp}.json`);
  const data = {
    meta: {
      timestamp: new Date().toISOString(),
      chain,
      protocol,
      marketCount: markets.length,
    },
    markets,
  };
  fs.writeFileSync(filePath, JSON.stringify(data, bigintReplacer, 2) + '\n');
  console.log(`[Discovery] Wrote ${markets.length} ${protocol} markets → ${filePath}`);
  return filePath;
}

/**
 * Write per-DEX adapter output to raw/.
 *
 * @param {string} timestamp
 * @param {string} chain
 * @param {string} adapterName - DEX adapter name (e.g., 'uniswap-v3', 'curve')
 * @param {Map<string, import('./dex/IDexAdapter.js').DexPool[]>} poolMap - pairKey → pools array
 * @returns {string} Path to the written file
 */
export function writeDexOutput(timestamp, chain, adapterName, poolMap) {
  ensureDir(RAW_DIR);
  const filePath = path.join(RAW_DIR, `${chain}_dex_${adapterName}_${timestamp}.json`);

  let poolCount = 0;
  const pools = {};
  for (const [pairKey, arr] of poolMap) {
    pools[pairKey] = arr;
    poolCount += arr.length;
  }

  const data = {
    meta: {
      timestamp: new Date().toISOString(),
      chain,
      dexAdapter: adapterName,
      pairCount: poolMap.size,
      poolCount,
    },
    pools,
  };

  fs.writeFileSync(filePath, JSON.stringify(data, bigintReplacer, 2) + '\n');
  console.log(`[Discovery] Wrote ${poolCount} ${adapterName} pools (${poolMap.size} pairs) → ${filePath}`);
  return filePath;
}

/**
 * Write flash loan liquidity snapshot to raw/.
 *
 * @param {string} timestamp
 * @param {string} chain
 * @param {string[]} providers - Names of flash loan providers checked
 * @param {import('./flash-loan/IFlashLoanAdapter.js').FlashLoanLiquidity[]} liquidity
 * @returns {string} Path to the written file
 */
export function writeFlashLoanOutput(timestamp, chain, adapterName, liquidity) {
  ensureDir(RAW_DIR);
  const filePath = path.join(RAW_DIR, `${chain}_flash_${adapterName}_${timestamp}.json`);

  const data = {
    meta: {
      timestamp: new Date().toISOString(),
      chain,
      provider: adapterName,
      tokenCount: liquidity.length,
    },
    liquidity,
  };

  fs.writeFileSync(filePath, JSON.stringify(data, bigintReplacer, 2) + '\n');
  console.log(`[Discovery] Wrote ${liquidity.length} flash loan entries → ${filePath}`);
  return filePath;
}

/**
 * Write cross-DEX comparison output to raw/.
 *
 * @param {string} timestamp
 * @param {string} chain
 * @param {'defillama' | 'dexscreener' | 'gecko'} source
 * @param {Map<string, Object>} comparisonMap - pairKey → comparison data
 * @returns {string} Path to the written file
 */
export function writeCrossDexOutput(timestamp, chain, source, comparisonMap) {
  ensureDir(RAW_DIR);
  const filePath = path.join(RAW_DIR, `${chain}_${source}_${timestamp}.json`);

  const comparisons = {};
  for (const [pairKey, data] of comparisonMap) {
    comparisons[pairKey] = data;
  }

  const output = {
    meta: {
      timestamp: new Date().toISOString(),
      chain,
      source,
      pairCount: comparisonMap.size,
    },
    comparisons,
  };

  fs.writeFileSync(filePath, JSON.stringify(output, bigintReplacer, 2) + '\n');
  console.log(`[Discovery] Wrote ${comparisonMap.size} ${source} comparisons → ${filePath}`);
  return filePath;
}

// ─── Read Functions (scan raw/, pick latest) ──────────────────

/**
 * Read all per-protocol files for a chain, picking the latest per protocol.
 * @param {string} chain
 * @returns {import('./lending/ILendingAdapter.js').LendingMarket[]}
 */
export function readProtocolOutputs(chain) {
  const isLending = (f) =>
    !f.includes('_dex_') &&
    !f.includes('_flash_') &&
    !f.includes('_defillama_') &&
    !f.includes('_dexscreener_') &&
    !f.includes('_gecko_');

  const files = findLatestRawFiles(chain, isLending);
  const allMarkets = [];
  for (const filePath of files) {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    allMarkets.push(...(data.markets || []));
  }
  return allMarkets;
}

/**
 * Read all per-DEX adapter files for a chain and merge into a single Map.
 * Picks the latest file per DEX adapter. Pools for the same pair key are
 * concatenated and sorted by tvlUsd descending.
 *
 * @param {string} chain
 * @returns {Map<string, import('./dex/IDexAdapter.js').DexPool[]>}
 */
export function readDexOutputs(chain) {
  const isDex = (f) => f.includes('_dex_');
  const files = findLatestRawFiles(chain, isDex);

  const merged = new Map();
  for (const filePath of files) {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const pools = data.pools || {};
    for (const [pk, arr] of Object.entries(pools)) {
      const existing = merged.get(pk) || [];
      existing.push(...arr);
      merged.set(pk, existing);
    }
  }

  // Sort pools within each pair by tvlUsd descending
  for (const [pk, pools] of merged) {
    pools.sort((a, b) => (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0));
    merged.set(pk, pools);
  }

  return merged;
}

/**
 * Read flash loan liquidity snapshot for a chain (latest).
 *
 * @param {string} chain
 * @returns {import('./flash-loan/IFlashLoanAdapter.js').FlashLoanLiquidity[]}
 */
export function readFlashLoanOutput(chain) {
  const isFlash = (f) => f.includes('_flash_');
  const files = findLatestRawFiles(chain, isFlash);

  const allLiquidity = [];
  for (const filePath of files) {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    allLiquidity.push(...(data.liquidity || []));
  }
  return allLiquidity;
}

/**
 * Read cross-DEX comparison outputs for a chain (latest per source).
 *
 * @param {string} chain
 * @returns {{ defillamaMap: Map<string, Object>, dexscreenerMap: Map<string, Object>, geckoTerminalMap: Map<string, Object> }}
 */
export function readCrossDexOutputs(chain) {
  const readSource = (source) => {
    const latest = findLatestRawFile(`${chain}_${source}`);
    if (!latest) return new Map();

    const data = JSON.parse(fs.readFileSync(latest, 'utf8'));
    const comparisons = data.comparisons || {};
    return new Map(Object.entries(comparisons));
  };

  return {
    defillamaMap: readSource('defillama'),
    dexscreenerMap: readSource('dexscreener'),
    geckoTerminalMap: readSource('gecko'),
  };
}

// ─── Merged Snapshot (merged/) ──────────────────────────────

/**
 * Ensure the merged snapshot directory for a given timestamp exists.
 * @param {string} timestamp
 * @returns {string} Absolute path to the merged snapshot directory
 */
function ensureMergedDir(timestamp) {
  const dir = path.join(MERGED_DIR, timestamp);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Write the final merged snapshot for a chain.
 *
 * @param {Object} params
 * @param {string} params.timestamp
 * @param {string} params.chain
 * @param {number} params.chainId
 * @param {number} params.blockNumber
 * @param {string[]} params.adapters - Names of adapters that contributed
 * @param {string[]} params.flashLoanProviders - Names of flash loan providers checked
 * @param {string[]} params.dexAdapters - Names of DEX adapters used for pool discovery
 * @param {Array} params.candidates - CorrelatedPair[] with enriched data
 * @param {Array} params.uncategorizedTokens
 * @param {import('./lending/ILendingAdapter.js').LendingMarket[]} params.allMarkets - Raw markets (for reference)
 */
export function writeChainSnapshot({
  timestamp,
  chain,
  chainId,
  blockNumber,
  adapters,
  flashLoanProviders,
  dexAdapters = [],
  candidates,
  uncategorizedTokens,
  allMarkets,
}) {
  const dir = ensureMergedDir(timestamp);
  const filePath = path.join(dir, `${chain}.json`);

  const snapshot = {
    meta: {
      timestamp: new Date().toISOString(),
      chain,
      chainId,
      blockNumber,
      adapters,
      flashLoanProviders,
      dexAdapters,
      totalMarketsScanned: allMarkets.length,
      correlatedPairsFound: candidates.length,
      uncategorizedTokenCount: uncategorizedTokens.length,
      filterCriteria: {},
    },
    candidates,
    uncategorizedTokens,
  };

  fs.writeFileSync(filePath, JSON.stringify(snapshot, bigintReplacer, 2) + '\n');
  console.log(`[Discovery] Wrote chain snapshot → ${filePath}`);
  console.log(`  ${allMarkets.length} markets scanned, ${candidates.length} correlated pairs found`);

  // Update latest symlinks
  updateMergedLatestSymlink(timestamp);

  return filePath;
}

/**
 * Append flash loan liquidity data to the NDJSON history file.
 *
 * @param {string} chain
 * @param {Array<import('./flash-loan/IFlashLoanAdapter.js').FlashLoanLiquidity>} liquidityData
 */
export function appendFlashLoanHistory(chain, liquidityData) {
  const historyPath = path.join(SNAPSHOTS_DIR, 'flash_loan_history.ndjson');
  const ts = new Date().toISOString();
  const lines = liquidityData.map((entry) =>
    JSON.stringify({
      ts,
      chain,
      token: entry.tokenAddress,
      symbol: entry.tokenSymbol,
      provider: entry.provider,
      liquidity: entry.liquidity,
      liquidityWei: entry.liquidityWei.toString(),
    })
  );
  if (lines.length > 0) {
    fs.appendFileSync(historyPath, lines.join('\n') + '\n');
  }
}

// ─── Symlink Management ──────────────────────────────────────

/**
 * Update the `latest` symlink inside merged/ to point to the newest timestamp.
 * Also updates the top-level `latest` symlink for backward compatibility.
 * @param {string} timestamp
 */
function updateMergedLatestSymlink(timestamp) {
  // merged/latest -> timestamp
  const mergedLink = path.join(MERGED_DIR, 'latest');
  try {
    if (fs.existsSync(mergedLink)) fs.unlinkSync(mergedLink);
    fs.symlinkSync(timestamp, mergedLink);
  } catch {
    // Symlink creation may fail on some filesystems; not critical
  }

  // Top-level snapshots/latest -> merged/latest (for backward compat)
  const topLink = path.join(SNAPSHOTS_DIR, 'latest');
  try {
    if (fs.existsSync(topLink)) fs.unlinkSync(topLink);
    fs.symlinkSync(path.join('merged', timestamp), topLink);
  } catch {
    // Not critical
  }
}

// ─── Query / List ────────────────────────────────────────────

/**
 * List available merged snapshots.
 * @returns {string[]} Sorted list of timestamp directories
 */
export function listSnapshots() {
  if (!fs.existsSync(MERGED_DIR)) return [];
  return fs
    .readdirSync(MERGED_DIR)
    .filter((d) => /^\d{8}_\d{6}$/.test(d))
    .sort();
}

/**
 * List available raw files for a chain, grouped by type.
 * @param {string} chain
 * @returns {Map<string, string[]>} key → sorted list of timestamps
 */
export function listRawFiles(chain) {
  if (!fs.existsSync(RAW_DIR)) return new Map();

  const byKey = new Map();
  const files = fs.readdirSync(RAW_DIR).filter(
    (f) => f.startsWith(`${chain}_`) && f.endsWith('.json')
  );

  for (const f of files) {
    const stem = f.slice(0, -5);
    const tsMatch = stem.match(/_(\d{8}_\d{6})$/);
    if (!tsMatch) continue;
    const key = stem.slice(0, -(tsMatch[1].length + 1));
    const ts = tsMatch[1];
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(ts);
  }

  for (const [, timestamps] of byKey) {
    timestamps.sort();
  }
  return byKey;
}

/**
 * Resolve the merged snapshot directory for a given timestamp.
 * If timestamp is 'latest', resolves the symlink.
 * @param {string} timestamp
 * @returns {string} Absolute path to the merged snapshot directory
 */
export function resolveMergedDir(timestamp) {
  if (timestamp === 'latest') {
    const linkPath = path.join(MERGED_DIR, 'latest');
    if (fs.existsSync(linkPath)) {
      return fs.realpathSync(linkPath);
    }
  }
  return path.join(MERGED_DIR, timestamp);
}
