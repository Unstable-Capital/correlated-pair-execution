import { gql } from 'graphql-request';
import { lidoSubgraphUrl } from '../../config/urls.js';
import { cursorFetch, parallelChunkFetch, getIndexerBlock } from './cursorFetch.js';
import {
  rawDataPath, computeFetchRanges, loadMeta, saveMeta,
  loadNdjson, appendNdjson,
} from './helpers.js';

const MAX_WORKERS = 4;
const OVERLAP_SECS = 300; // 5 min overlap
// parallelChunkFetch needs block-like params; for Lido we use seconds as "blocks"
const CHUNK_SECS = 3600;        // ~1 hour per chunk
const MIN_CHUNK_SECS = 60;      // ~1 min

let _pending = null;

const LIDO_QUERY = gql`
  query lidoTransfers(
    $first: Int!,
    $idGt: Bytes!,
    $blockTimeGte: Int!,
    $blockTimeLte: Int!
  ) {
    lidoTransfers(
      first: $first,
      orderBy: id,
      orderDirection: asc,
      where: {
        blockTime_gte: $blockTimeGte,
        blockTime_lte: $blockTimeLte,
        id_gt: $idGt
      }
    ) {
      id
      from
      to
      value
      balanceAfterDecrease
      balanceAfterIncrease
      block
      blockTime
      logIndex
      shares
      sharesAfterDecrease
      sharesAfterIncrease
      sharesBeforeDecrease
      sharesBeforeIncrease
      totalPooledEther
      totalShares
      transactionHash
      transactionIndex
    }
  }
`;

/**
 * Fetch Lido transfers for a time range using cursor pagination.
 */
function fetchLidoChunk(blockTimeFrom, blockTimeTo) {
  const baseVars = {
    blockTimeGte: blockTimeFrom,
    blockTimeLte: blockTimeTo,
  };
  return cursorFetch(lidoSubgraphUrl, LIDO_QUERY, baseVars, 'lidoTransfers', '0x');
}

const LIDO_CHUNK_OPTS = {
  maxWorkers: MAX_WORKERS,
  minBlocksPerChunk: MIN_CHUNK_SECS,
  maxBlocksPerChunk: CHUNK_SECS,
  label: 'lido',
  subgraphUrl: lidoSubgraphUrl,
};

/**
 * Ensure Lido transfer data is cached for the given time window.
 * Serialized: concurrent calls await the pending operation.
 *
 * @param {number} timeWindowDays
 */
export async function ensureLidoCached(timeWindowDays) {
  // Serialize concurrent calls — catch rejections so waiters can retry
  while (_pending) {
    try { await _pending; } catch {}
  }

  const promise = _ensureLidoCachedInner(timeWindowDays);
  _pending = promise;
  try {
    await promise;
  } finally {
    _pending = null;
  }
}

async function _ensureLidoCachedInner(timeWindowDays) {
  const basePath = rawDataPath('mainnet', 'lido', null);
  const ndjsonPath = basePath + '.ndjson';
  const metaPath = basePath + '.meta.json';

  const meta = loadMeta(metaPath);
  const now = Math.floor(Date.now() / 1000);
  const desiredStartTime = now - timeWindowDays * 86400;

  // Check cache hit before any network calls
  if (meta && desiredStartTime >= meta.oldestBlockTime && now <= meta.newestBlockTime + 120) {
    console.log(`[LidoCache] Cache hit for Lido transfers (window ${timeWindowDays} days)`);
    return;
  }

  // Only fetch indexer block when we actually need to fetch data
  const indexerBlock = await getIndexerBlock(lidoSubgraphUrl);
  // Cap end time conservatively: indexer may lag behind wall clock.
  // Estimate indexer timestamp as now minus ~15s per missed block (mainnet ~12s + margin).
  // The overlap on next run re-fetches the tail, so this is safe.
  const effectiveEndTime = now - 60;

  // Reuse computeFetchRanges with time-based meta
  const metaForRanges = meta ? { oldestBlock: meta.oldestBlockTime, newestBlock: meta.newestBlockTime } : null;
  const ranges = computeFetchRanges(desiredStartTime, effectiveEndTime, metaForRanges, OVERLAP_SECS);

  if (ranges.length === 0) {
    console.log(`[LidoCache] No fetch needed for Lido transfers`);
    return;
  }

  console.log(`[LidoCache] Fetching ${ranges.length} range(s) for Lido transfers`);

  // Pre-load existing IDs for overlap dedup (only keep IDs, not full records)
  const existingIds = new Set();
  for (const r of await loadNdjson(ndjsonPath)) existingIds.add(r.id);

  const oldestBlockTime = Math.min(desiredStartTime, meta?.oldestBlockTime ?? desiredStartTime);

  /**
   * Shared flush logic: dedup against existing, append to disk.
   */
  function flushRecords(records) {
    const unique = records.filter(r => {
      if (existingIds.has(r.id)) return false;
      existingIds.add(r.id);
      return true;
    });
    if (unique.length > 0) appendNdjson(ndjsonPath, unique);
    return unique.length;
  }

  const forwardOnly = ranges.length === 1 && ranges[0].direction === 'forward' && meta;

  if (forwardOnly) {
    const range = ranges[0];
    await parallelChunkFetch(fetchLidoChunk, range.from, range.to, {
      ...LIDO_CHUNK_OPTS,
      onFlush: (records, watermarkEnd) => {
        flushRecords(records);
        saveMeta(metaPath, {
          ...meta,
          newestBlockTime: watermarkEnd,
          newestBlock: indexerBlock,
          indexerBlock,
          recordCount: existingIds.size,
          lastUpdated: new Date().toISOString(),
        });
      },
    });

    // Final meta
    saveMeta(metaPath, {
      ...meta,
      newestBlockTime: effectiveEndTime,
      newestBlock: indexerBlock,
      indexerBlock,
      recordCount: existingIds.size,
      lastUpdated: new Date().toISOString(),
    });
    console.log(`[LidoCache] Done: ${existingIds.size} records`);
    return;
  }

  // Full / backward / multi-range
  for (const range of ranges) {
    const useIntermediateMeta = range.direction === 'full';

    await parallelChunkFetch(fetchLidoChunk, range.from, range.to, {
      ...LIDO_CHUNK_OPTS,
      onFlush: useIntermediateMeta
        ? (records, watermarkEnd) => {
            flushRecords(records);
            saveMeta(metaPath, {
              version: 1, chain: 'mainnet', dataType: 'lido_transfers',
              oldestBlockTime, newestBlockTime: watermarkEnd,
              oldestBlock: indexerBlock, newestBlock: indexerBlock, indexerBlock,
              recordCount: existingIds.size,
              lastUpdated: new Date().toISOString(),
            });
          }
        : (records) => { flushRecords(records); },
    });
  }

  // Final meta
  saveMeta(metaPath, {
    version: 1,
    chain: 'mainnet',
    dataType: 'lido_transfers',
    oldestBlockTime,
    newestBlockTime: effectiveEndTime,
    oldestBlock: meta?.oldestBlock ?? indexerBlock,
    newestBlock: indexerBlock,
    indexerBlock,
    recordCount: existingIds.size,
    lastUpdated: new Date().toISOString(),
  });
  console.log(`[LidoCache] Done: ${existingIds.size} records`);
}

/**
 * Read cached Lido transfers for the given time window.
 * Returns raw records.
 *
 * @param {number} timeWindowDays
 * @returns {Promise<Array>}
 */
export async function readCachedLido(timeWindowDays) {
  const basePath = rawDataPath('mainnet', 'lido', null);
  const ndjsonPath = basePath + '.ndjson';
  const all = await loadNdjson(ndjsonPath);
  const cutoff = Math.floor(Date.now() / 1000) - timeWindowDays * 86400;
  return all.filter(r => Number(r.blockTime) >= cutoff);
}
