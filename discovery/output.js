/**
 * Output formatting and snapshot management for pair discovery.
 *
 * Handles:
 * - Per-protocol intermediate files (for multi-agent parallelism)
 * - Merged chain snapshots
 * - Flash loan NDJSON history (append-only time series)
 * - Symlink management (latest -> newest snapshot)
 */

import fs from 'fs';
import path from 'path';

const SNAPSHOTS_DIR = new URL('./snapshots/', import.meta.url).pathname;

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

/**
 * Ensure the snapshot directory for a given timestamp exists.
 * @param {string} timestamp
 * @returns {string} Absolute path to the snapshot directory
 */
export function ensureSnapshotDir(timestamp) {
  const dir = path.join(SNAPSHOTS_DIR, timestamp);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Write per-protocol intermediate output.
 * Used when running a single adapter in multi-agent mode.
 *
 * @param {string} timestamp
 * @param {string} chain
 * @param {string} protocol - Adapter name (e.g., 'aave', 'morpho')
 * @param {import('./adapters/ILendingAdapter.js').LendingMarket[]} markets
 */
export function writeProtocolOutput(timestamp, chain, protocol, markets) {
  const dir = ensureSnapshotDir(timestamp);
  const filePath = path.join(dir, `${chain}_${protocol}.json`);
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
 * Read all per-protocol files for a chain in a snapshot directory.
 * @param {string} timestamp
 * @param {string} chain
 * @returns {import('./adapters/ILendingAdapter.js').LendingMarket[]}
 */
export function readProtocolOutputs(timestamp, chain) {
  const dir = path.join(SNAPSHOTS_DIR, timestamp);
  if (!fs.existsSync(dir)) return [];

  const files = fs.readdirSync(dir).filter(
    (f) => f.startsWith(`${chain}_`) && f.endsWith('.json') && f !== `${chain}.json`
  );

  const allMarkets = [];
  for (const file of files) {
    const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    allMarkets.push(...(data.markets || []));
  }
  return allMarkets;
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
 * @param {import('./adapters/ILendingAdapter.js').LendingMarket[]} params.allMarkets - Raw markets (for reference)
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
  const dir = ensureSnapshotDir(timestamp);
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
    },
    candidates,
    uncategorizedTokens,
  };

  fs.writeFileSync(filePath, JSON.stringify(snapshot, bigintReplacer, 2) + '\n');
  console.log(`[Discovery] Wrote chain snapshot → ${filePath}`);
  console.log(`  ${allMarkets.length} markets scanned, ${candidates.length} correlated pairs found`);

  // Update latest symlink
  updateLatestSymlink(timestamp);

  return filePath;
}

/**
 * Append flash loan liquidity data to the NDJSON history file.
 *
 * @param {string} chain
 * @param {Array<import('./flash-loan/IFlashLoanAdapter.js').FlashLoanLiquidity>} liquidityData
 */
export function appendFlashLoanHistory(chain, liquidityData) {
  const historyPath = path.join(SNAPSHOTS_DIR, '..', 'flash_loan_history.ndjson');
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

/**
 * Update the `latest` symlink to point to the newest snapshot directory.
 * @param {string} timestamp
 */
function updateLatestSymlink(timestamp) {
  const linkPath = path.join(SNAPSHOTS_DIR, 'latest');
  try {
    if (fs.existsSync(linkPath)) fs.unlinkSync(linkPath);
    fs.symlinkSync(timestamp, linkPath);
  } catch {
    // Symlink creation may fail on some filesystems; not critical
  }
}

/**
 * JSON.stringify replacer that converts BigInt to string.
 */
function bigintReplacer(_key, value) {
  return typeof value === 'bigint' ? value.toString() : value;
}

/**
 * List available snapshots.
 * @returns {string[]} Sorted list of timestamp directories
 */
export function listSnapshots() {
  if (!fs.existsSync(SNAPSHOTS_DIR)) return [];
  return fs
    .readdirSync(SNAPSHOTS_DIR)
    .filter((d) => /^\d{8}_\d{6}$/.test(d))
    .sort();
}
