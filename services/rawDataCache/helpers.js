import fs from 'fs';
import path from 'path';
import readline from 'readline';

const RAW_DATA_DIR = path.join(process.cwd(), 'raw_data');

/**
 * Build base path for raw data files (without extension).
 * @param {string} chain - e.g. 'base', 'mainnet', 'arbitrum'
 * @param {string} protocol - 'uniswap' or 'lido'
 * @param {string|null} poolAddress - Pool address (used for uniswap)
 * @returns {string} Base path without extension
 */
export function rawDataPath(chain, protocol, poolAddress) {
  fs.mkdirSync(RAW_DATA_DIR, { recursive: true });
  if (protocol === 'lido') {
    return path.join(RAW_DATA_DIR, 'mainnet_lido_transfers');
  }
  const first8 = poolAddress.toLowerCase().slice(0, 10); // 0x + 8 hex chars
  return path.join(RAW_DATA_DIR, `${chain}_uniswap_${first8}_swaps`);
}

/**
 * Compute which block ranges need fetching given desired range and existing meta.
 * Meta always represents one contiguous [oldestBlock, newestBlock] interval — no internal gaps.
 *
 * Cases:
 *   meta=null             → 'full' fetch
 *   desired ⊆ cached      → [] (cache hit, checked by caller before this)
 *   desired overlaps left  → 'backward' range with overlap for dedup
 *   desired overlaps right → 'forward' range with overlap for dedup
 *   desired spans both     → backward + forward (final meta set atomically by caller)
 *   desired disconnected   → 'full' fetch; meta abandons old range (old data stays on
 *                            disk, deduped if a future fetch spans both ranges)
 *
 * @param {number} desiredStart
 * @param {number} desiredEnd
 * @param {Object|null} meta - Existing meta (must have oldestBlock, newestBlock)
 * @param {number} overlapBlocks - Overlap to ensure no gaps
 * @returns {Array<{from: number, to: number, direction: string}>}
 */
export function computeFetchRanges(desiredStart, desiredEnd, meta, overlapBlocks) {
  if (!meta) {
    return [{ from: desiredStart, to: desiredEnd, direction: 'full' }];
  }
  // Disconnected: desired range sits entirely beyond the cached range (or vice versa).
  // Treat as full fetch — old data stays on disk but meta will only claim the new range.
  if (desiredStart > meta.newestBlock || desiredEnd < meta.oldestBlock) {
    return [{ from: desiredStart, to: desiredEnd, direction: 'full' }];
  }
  const ranges = [];
  if (desiredStart < meta.oldestBlock) {
    ranges.push({
      from: desiredStart,
      to: Math.min(meta.oldestBlock + overlapBlocks, desiredEnd),
      direction: 'backward',
    });
  }
  if (desiredEnd > meta.newestBlock) {
    ranges.push({
      from: Math.max(meta.newestBlock - overlapBlocks, desiredStart),
      to: desiredEnd,
      direction: 'forward',
    });
  }
  return ranges;
}

/**
 * Read meta JSON file. Returns null if file doesn't exist.
 * Throws on corrupt/unreadable files (fail fast).
 */
export function loadMeta(metaPath) {
  try {
    const raw = fs.readFileSync(metaPath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Write meta JSON atomically (write to .tmp then rename).
 */
export function saveMeta(metaPath, meta) {
  const tmp = metaPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2) + '\n');
  fs.renameSync(tmp, metaPath);
}

/**
 * Load all records from an NDJSON file.
 * Returns empty array if file doesn't exist.
 */
export async function loadNdjson(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const records = [];
  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, 'utf8'),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      console.warn(`[RawDataCache] Skipping corrupt NDJSON line in ${filePath}`);
    }
  }
  return records;
}

/**
 * Append records to an existing NDJSON file.
 */
export function appendNdjson(filePath, records) {
  if (records.length === 0) return;
  // Write in batches to avoid building a single massive string
  const BATCH = 5000;
  for (let i = 0; i < records.length; i += BATCH) {
    const slice = records.slice(i, i + BATCH);
    const data = slice.map(r => JSON.stringify(r)).join('\n') + '\n';
    fs.appendFileSync(filePath, data);
  }
  console.log(`[RawDataCache] Wrote ${records.length} records to ${path.basename(filePath)}`);
}

/**
 * Atomic full rewrite of an NDJSON file.
 */
export function writeNdjson(filePath, records) {
  const tmp = filePath + '.tmp';
  const stream = fs.createWriteStream(tmp, { encoding: 'utf8' });
  for (const r of records) {
    stream.write(JSON.stringify(r) + '\n');
  }
  stream.end();
  // Wait for the stream to finish before renaming
  return new Promise((resolve, reject) => {
    stream.on('finish', () => {
      try {
        fs.renameSync(tmp, filePath);
        resolve();
      } catch (err) {
        reject(err);
      }
    });
    stream.on('error', reject);
  });
}
