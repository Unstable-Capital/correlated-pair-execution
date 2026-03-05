import { gql } from 'graphql-request';
import { uniswapSubgraphUrl } from '../../config/urls.js';
import { blockFields } from '../../config/historical.js';
import { chainId, avgBlockTimeMs } from '../../config/chains.js';
import { cursorFetch, parallelChunkFetch, getIndexerBlock } from './cursorFetch.js';
import {
  rawDataPath, computeFetchRanges, loadMeta, saveMeta,
  loadNdjson, appendNdjson,
} from './helpers.js';

// Chain name → numeric chain ID lookup (reverse of chainId map)
const chainIds = { base: chainId.base, mainnet: chainId.ethereum, arbitrum: chainId.arbitrum };

function getChainParams(chain) {
  const numericId = chainIds[chain];
  const blockTimeMs = avgBlockTimeMs[numericId];
  if (!blockTimeMs) throw new Error(`No block time for chain ${chain}`);
  return {
    overlapBlocks:    Math.ceil(300_000 / blockTimeMs),      // ~5 min
    maxWorkers:       numericId === chainId.arbitrum ? 16 : numericId === chainId.ethereum ? 4 : 8,
    maxBlocksPerChunk: Math.ceil(3_600_000 / blockTimeMs),   // ~1 hour
    minBlocksPerChunk: Math.ceil(60_000 / blockTimeMs),      // ~1 min
  };
}

// Singleton pending promises per cache key
const _pending = new Map();

function cacheKey(chain, poolAddress) {
  return `${chain}:${poolAddress.toLowerCase()}`;
}

// Build GraphQL query using blockFields from config/historical.js
const SWAP_QUERY = gql`
  query swaps(
    $first: Int!,
    $idGt: String!,
    $pool: String!,
    $blockGte: Int!,
    $blockLte: Int!
  ) {
    swaps(
      first: $first,
      orderBy: id,
      orderDirection: asc,
      where: {
        pool: $pool,
        transaction_: { blockNumber_gte: $blockGte, blockNumber_lte: $blockLte },
        id_gt: $idGt
      }
    ) {
      ${blockFields.join('\n      ')}
    }
  }
`;

/**
 * Fetch swaps for a single block range chunk using cursor pagination.
 */
function makeFetchChunk(chain, poolAddress) {
  const url = uniswapSubgraphUrl[chain];
  return async (blockFrom, blockTo) => {
    const baseVars = {
      pool: poolAddress.toLowerCase(),
      blockGte: blockFrom,
      blockLte: blockTo,
    };
    return cursorFetch(url, SWAP_QUERY, baseVars, 'swaps', '');
  };
}

function fetchOpts(chain, poolAddress, params) {
  const poolTag = poolAddress.slice(0, 10);
  return {
    ...params,
    label: `${chain} ${poolTag}`,
    subgraphUrl: uniswapSubgraphUrl[chain],
  };
}

/**
 * Build an onFlush callback that deduplicates against existingIds and appends to disk.
 * Also saves intermediate meta on each flush.
 */
function makeFlushHandler(ndjsonPath, metaPath, existingIds, intermediateMeta) {
  let flushedCount = 0;
  return {
    onFlush(records, watermarkEnd) {
      const unique = records.filter(r => {
        if (existingIds.has(r.id)) return false;
        existingIds.add(r.id);
        return true;
      });
      if (unique.length > 0) {
        appendNdjson(ndjsonPath, unique);
      }
      flushedCount += unique.length;
      // Save intermediate meta so crash recovery knows how far we got
      saveMeta(metaPath, {
        ...intermediateMeta,
        newestBlock: watermarkEnd,
        recordCount: existingIds.size,
        lastUpdated: new Date().toISOString(),
      });
    },
    get flushedCount() { return flushedCount; },
  };
}

/**
 * Ensure swap data is cached for [desiredStart, desiredEnd].
 * Serialized: concurrent calls on same pool await the pending operation.
 *
 * @param {string} chain
 * @param {string} poolAddress
 * @param {number} desiredStart - Block number (inclusive)
 * @param {number} desiredEnd - Block number (inclusive)
 * @param {number} [indexerBlock] - Pre-fetched indexer block (avoids duplicate _meta query)
 */
export async function ensureSwapsCached(chain, poolAddress, desiredStart, desiredEnd, indexerBlock) {
  const key = cacheKey(chain, poolAddress);

  // Serialize concurrent calls — catch rejections so waiters can retry
  while (_pending.has(key)) {
    try { await _pending.get(key); } catch {}
  }

  const promise = _ensureSwapsCachedInner(chain, poolAddress, desiredStart, desiredEnd, indexerBlock);
  _pending.set(key, promise);
  try {
    await promise;
  } finally {
    _pending.delete(key);
  }
}

async function _ensureSwapsCachedInner(chain, poolAddress, desiredStart, desiredEnd, preIndexerBlock) {
  const basePath = rawDataPath(chain, 'uniswap', poolAddress);
  const ndjsonPath = basePath + '.ndjson';
  const metaPath = basePath + '.meta.json';

  const params = getChainParams(chain);
  const meta = loadMeta(metaPath);

  // Pin upper bound to indexer block
  const url = uniswapSubgraphUrl[chain];
  const indexerBlock = preIndexerBlock ?? await getIndexerBlock(url);
  const effectiveEnd = Math.min(desiredEnd, indexerBlock);

  if (meta && desiredStart >= meta.oldestBlock && effectiveEnd <= meta.newestBlock) {
    console.log(`[SwapCache] Cache hit for ${chain} ${poolAddress.slice(0, 10)} blocks ${desiredStart}-${effectiveEnd}`);
    return;
  }

  const ranges = computeFetchRanges(desiredStart, effectiveEnd, meta, params.overlapBlocks);
  if (ranges.length === 0) {
    console.log(`[SwapCache] No fetch needed for ${chain} ${poolAddress.slice(0, 10)}`);
    return;
  }

  console.log(`[SwapCache] Fetching ${ranges.length} range(s) for ${chain} ${poolAddress.slice(0, 10)}`);
  const fetchChunk = makeFetchChunk(chain, poolAddress);
  const chunkOpts = fetchOpts(chain, poolAddress, params);

  // Pre-load existing IDs for overlap dedup (only keep IDs, not full records)
  const existingIds = new Set();
  for (const r of await loadNdjson(ndjsonPath)) existingIds.add(r.id);

  const pool = poolAddress.toLowerCase();
  // If the desired range is disconnected from the cached range (direction: 'full' with existing meta),
  // don't claim coverage of the old range — use desiredStart as the oldest.
  const isDisconnected = ranges.length === 1 && ranges[0].direction === 'full' && meta;
  const oldestBlock = isDisconnected
    ? desiredStart
    : Math.min(desiredStart, meta?.oldestBlock ?? desiredStart);

  // Forward-only optimization: append path
  const forwardOnly = ranges.length === 1 && ranges[0].direction === 'forward' && meta;

  if (forwardOnly) {
    const range = ranges[0];
    const handler = makeFlushHandler(ndjsonPath, metaPath, existingIds, {
      ...meta, indexerBlock,
    });

    await parallelChunkFetch(fetchChunk, range.from, range.to, {
      ...chunkOpts, onFlush: handler.onFlush,
    });

    // Final meta with authoritative range
    const newCount = existingIds.size;
    saveMeta(metaPath, {
      ...meta,
      newestBlock: effectiveEnd,
      indexerBlock,
      recordCount: newCount,
      lastUpdated: new Date().toISOString(),
    });
    console.log(`[SwapCache] Appended ${handler.flushedCount} records (total ${newCount})`);
    return;
  }

  // Full / backward / multi-range: flush incrementally
  for (const range of ranges) {
    // For 'full' direction, intermediate meta tracks progress so crash recovery
    // can resume from the watermark. For 'backward', we skip intermediate meta
    // because the watermark covers [desiredStart, watermarkEnd] which may not
    // connect to the existing range — meta can only represent one contiguous range.
    const intermediateMeta = range.direction === 'full'
      ? { version: 1, chain, dataType: 'uniswap_swaps', poolAddress: pool, oldestBlock, indexerBlock }
      : null;

    const handler = makeFlushHandler(ndjsonPath, metaPath, existingIds,
      intermediateMeta || meta || {});

    await parallelChunkFetch(fetchChunk, range.from, range.to, {
      ...chunkOpts,
      onFlush: intermediateMeta ? handler.onFlush : (records) => {
        // Backward/multi-range: flush data to disk but don't update meta
        const unique = records.filter(r => {
          if (existingIds.has(r.id)) return false;
          existingIds.add(r.id);
          return true;
        });
        if (unique.length > 0) appendNdjson(ndjsonPath, unique);
      },
    });
  }

  // Final meta with authoritative range
  const totalCount = existingIds.size;
  saveMeta(metaPath, {
    version: 1,
    chain,
    dataType: 'uniswap_swaps',
    poolAddress: pool,
    oldestBlock,
    newestBlock: effectiveEnd,
    indexerBlock,
    recordCount: totalCount,
    lastUpdated: new Date().toISOString(),
  });
  console.log(`[SwapCache] Done: ${totalCount} records (oldest=${oldestBlock}, newest=${effectiveEnd})`);
}

/**
 * Read cached swaps in [blockStart, blockEnd].
 * Returns raw records (not normalized — caller must normalize).
 *
 * @param {string} chain
 * @param {string} poolAddress
 * @param {number} blockStart
 * @param {number} blockEnd
 * @returns {Promise<Array>}
 */
export async function readCachedSwaps(chain, poolAddress, blockStart, blockEnd) {
  const basePath = rawDataPath(chain, 'uniswap', poolAddress);
  const ndjsonPath = basePath + '.ndjson';
  const all = await loadNdjson(ndjsonPath);
  return all.filter(r => {
    const bn = Number(r.transaction?.blockNumber ?? r.blockNumber);
    return bn >= blockStart && bn <= blockEnd;
  });
}
