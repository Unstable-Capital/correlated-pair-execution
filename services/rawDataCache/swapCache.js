import { parallelChunkFetch, getIndexerBlock } from './cursorFetch.js';
import {
  rawDataPath, computeFetchRanges, loadMeta, saveMeta,
  loadNdjson, appendNdjson,
  getChainParams, makeFlushHandler, withSerialization,
} from './helpers.js';

// Singleton pending promises per cache key
const _pending = new Map();

function cacheKey(chain, protocol, poolAddress) {
  return `${chain}:${protocol}:${poolAddress.toLowerCase()}`;
}

/**
 * Ensure swap data is cached for [desiredStart, desiredEnd].
 * Serialized: concurrent calls on same pool+protocol await the pending operation.
 *
 * @param {import('../poolAdapters/IPoolAdapter.js').IPoolAdapter} adapter - Pool adapter
 * @param {string} chain
 * @param {string} poolAddress
 * @param {number} desiredStart - Block number (inclusive)
 * @param {number} desiredEnd - Block number (inclusive)
 * @param {Object} [opts={}] - { provider, tokenInfo, indexerBlock }
 */
export async function ensureSwapsCached(adapter, chain, poolAddress, desiredStart, desiredEnd, opts = {}) {
  const protocol = adapter.historyProtocol;
  const key = cacheKey(chain, protocol, poolAddress);
  await withSerialization(_pending, key, () =>
    _ensureSwapsCachedInner(adapter, chain, poolAddress, desiredStart, desiredEnd, opts)
  );
}

async function _ensureSwapsCachedInner(adapter, chain, poolAddress, desiredStart, desiredEnd, opts) {
  const protocol = adapter.historyProtocol;
  const basePath = rawDataPath(chain, protocol, poolAddress);
  const ndjsonPath = basePath + '.ndjson';
  const metaPath = basePath + '.meta.json';

  const params = getChainParams(chain);

  // Determine if we're using a subgraph or eth_getLogs for this chain
  const subgraphUrl = adapter.getSubgraphUrl(chain);
  const usesLogs = !subgraphUrl; // no subgraph → eth_getLogs

  if (usesLogs) {
    // eth_getLogs adapters: cap concurrency, use adapter override or defaults
    params.maxWorkers = Math.min(params.maxWorkers, 8);
    params.maxBlocksPerChunk = adapter.maxBlocksPerChunk ?? 100_000;
    params.minBlocksPerChunk = Math.min(10_000, params.maxBlocksPerChunk);
  } else {
    // Subgraph adapters: large chunks, cursorFetch handles pagination internally
    params.maxBlocksPerChunk = 500_000;
    params.minBlocksPerChunk = 100_000;
  }

  const meta = loadMeta(metaPath);

  // Pin upper bound: no subgraph → chain head, subgraph → indexer block
  let effectiveEnd;
  if (usesLogs) {
    if (!opts.provider) throw new Error(`${protocol} adapter requires opts.provider for historical fetch on ${chain}`);
    effectiveEnd = Math.min(desiredEnd, await opts.provider.getBlockNumber());
  } else {
    if (subgraphUrl) {
      const indexerBlock = opts.indexerBlock ?? await getIndexerBlock(subgraphUrl);
      effectiveEnd = Math.min(desiredEnd, indexerBlock);
    } else {
      effectiveEnd = desiredEnd;
    }
  }

  if (meta && desiredStart >= meta.oldestBlock && effectiveEnd <= meta.newestBlock) {
    console.log(`[SwapCache] Cache hit for ${chain} ${protocol} ${poolAddress.slice(0, 10)} blocks ${desiredStart}-${effectiveEnd}`);
    return;
  }

  const ranges = computeFetchRanges(desiredStart, effectiveEnd, meta, params.overlapBlocks);
  if (ranges.length === 0) {
    console.log(`[SwapCache] No fetch needed for ${chain} ${protocol} ${poolAddress.slice(0, 10)}`);
    return;
  }

  console.log(`[SwapCache] Fetching ${ranges.length} range(s) for ${chain} ${protocol} ${poolAddress.slice(0, 10)}`);

  // Build fetchFn that delegates to adapter
  const fetchChunk = (blockFrom, blockTo) =>
    adapter.fetchHistoricalSwaps(chain, poolAddress, blockFrom, blockTo, opts);

  const poolTag = poolAddress.slice(0, 10);
  const chunkOpts = {
    ...params,
    label: `${chain} ${protocol} ${poolTag}`,
    subgraphUrl: subgraphUrl,
  };

  // Pre-load existing IDs for overlap dedup (only keep IDs, not full records)
  const existingIds = new Set();
  for (const r of await loadNdjson(ndjsonPath)) existingIds.add(r.id);

  const pool = poolAddress.toLowerCase();
  const isDisconnected = ranges.length === 1 && ranges[0].direction === 'full' && meta;
  const oldestBlock = isDisconnected
    ? desiredStart
    : Math.min(desiredStart, meta?.oldestBlock ?? desiredStart);

  // Forward-only optimization: append path
  const forwardOnly = ranges.length === 1 && ranges[0].direction === 'forward' && meta;

  if (forwardOnly) {
    const range = ranges[0];
    const handler = makeFlushHandler(ndjsonPath, metaPath, existingIds, {
      ...meta,
    });

    await parallelChunkFetch(fetchChunk, range.from, range.to, {
      ...chunkOpts, onFlush: handler.onFlush,
    });

    const newCount = existingIds.size;
    saveMeta(metaPath, {
      ...meta,
      newestBlock: effectiveEnd,
      recordCount: newCount,
      lastUpdated: new Date().toISOString(),
    });
    console.log(`[SwapCache] Appended ${handler.flushedCount} records (total ${newCount})`);
    return;
  }

  // Full / backward / multi-range: flush incrementally
  for (const range of ranges) {
    const intermediateMeta = range.direction === 'full'
      ? { version: 1, chain, dataType: `${protocol}_swaps`, poolAddress: pool, oldestBlock }
      : null;

    const handler = makeFlushHandler(ndjsonPath, metaPath, existingIds,
      intermediateMeta || meta || {});

    await parallelChunkFetch(fetchChunk, range.from, range.to, {
      ...chunkOpts,
      onFlush: intermediateMeta ? handler.onFlush : (records) => {
        const unique = records.filter(r => {
          if (existingIds.has(r.id)) return false;
          existingIds.add(r.id);
          return true;
        });
        if (unique.length > 0) appendNdjson(ndjsonPath, unique);
      },
    });
  }

  const totalCount = existingIds.size;
  saveMeta(metaPath, {
    version: 1,
    chain,
    dataType: `${protocol}_swaps`,
    poolAddress: pool,
    oldestBlock,
    newestBlock: effectiveEnd,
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
 * @param {string} historyProtocol - Adapter's historyProtocol (e.g. 'uniswap', 'curve')
 * @param {string} poolAddress
 * @param {number} blockStart
 * @param {number} blockEnd
 * @returns {Promise<Array>}
 */
export async function readCachedSwaps(chain, historyProtocol, poolAddress, blockStart, blockEnd) {
  const basePath = rawDataPath(chain, historyProtocol, poolAddress);
  const ndjsonPath = basePath + '.ndjson';
  const all = await loadNdjson(ndjsonPath);
  return all.filter(r => {
    const bn = Number(r.transaction?.blockNumber ?? r.blockNumber);
    return bn >= blockStart && bn <= blockEnd;
  });
}
