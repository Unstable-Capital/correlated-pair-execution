import fs from 'fs';
import path from 'path';
import { parallelChunkFetch, getIndexerBlock } from '../../services/rawDataCache/cursorFetch.js';
import {
  computeFetchRanges, loadMeta, saveMeta,
  loadNdjson, appendNdjson, writeNdjson,
  getChainParams, makeFlushHandler, withSerialization,
} from '../../services/rawDataCache/helpers.js';

const HISTORY_DIR = path.resolve(import.meta.dirname, '../snapshots/history');

// Singleton pending promises per cache key
const _pending = new Map();

/**
 * Build base path for history files (without extension).
 * @param {string} chain
 * @param {string} dex - Adapter name
 * @param {string} poolAddress
 * @returns {string}
 */
function historyPath(chain, dex, poolAddress) {
  fs.mkdirSync(HISTORY_DIR, { recursive: true });
  const first8 = poolAddress.toLowerCase().slice(0, 10);
  return path.join(HISTORY_DIR, `${chain}_${dex}_${first8}_swaps`);
}

function cacheKey(chain, dex, poolAddress) {
  return `${chain}:${dex}:${poolAddress.toLowerCase()}`;
}

/**
 * Ensure history data is cached for [desiredStart, desiredEnd].
 * Uses the given adapter to fetch data and stores in simulation/snapshots/history/.
 *
 * @param {import('./ISwapHistoryAdapter.js').ISwapHistoryAdapter} adapter
 * @param {string} chain
 * @param {string} poolAddress
 * @param {number} desiredStart - Block number (inclusive)
 * @param {number} desiredEnd - Block number (inclusive)
 * @param {Object} opts
 * @param {import('ethers').Provider} [opts.provider]
 * @param {Object} opts.tokenInfo
 * @param {boolean} [opts.fresh] - Delete existing cache before fetching
 */
export async function ensureHistoryCached(adapter, chain, poolAddress, desiredStart, desiredEnd, opts = {}) {
  const key = cacheKey(chain, adapter.name, poolAddress);
  await withSerialization(_pending, key, () =>
    _ensureHistoryCachedInner(adapter, chain, poolAddress, desiredStart, desiredEnd, opts)
  );
}

function resolveSubgraphUrl(adapter, chain) {
  if (adapter.needsProvider) return undefined;
  const envKey = `${adapter.name.replace(/-/g, '_').toUpperCase()}_SUBGRAPH_URL_${chain.toUpperCase()}`;
  return process.env[envKey]
    || process.env[`UNISWAP_SUBGRAPH_URL_${chain.toUpperCase()}`];
}

async function _ensureHistoryCachedInner(adapter, chain, poolAddress, desiredStart, desiredEnd, opts) {
  const basePath = historyPath(chain, adapter.name, poolAddress);
  const ndjsonPath = basePath + '.ndjson';
  const metaPath = basePath + '.meta.json';

  // --fresh: wipe existing cache
  if (opts.fresh) {
    for (const f of [ndjsonPath, metaPath]) {
      try { fs.unlinkSync(f); } catch {}
    }
  }

  const params = getChainParams(chain);

  // eth_getLogs adapters: block timestamps resolved via blocks subgraph (not RPC),
  // so only eth_getLogs hits the RPC — cap at 8 workers, use larger chunks.
  if (adapter.needsProvider) {
    params.maxWorkers = Math.min(params.maxWorkers, 8);
    params.maxBlocksPerChunk = 100_000;
    params.minBlocksPerChunk = 10_000;
  } else {
    // Subgraph adapters: no block range limit, use large chunks to minimize query count.
    // cursorFetch handles pagination within each chunk. Keep ~10-12 chunks for parallelism.
    params.maxBlocksPerChunk = 500_000;
    params.minBlocksPerChunk = 100_000;
  }

  const meta = loadMeta(metaPath);

  // Warn if meta was corrupt (file exists but loadMeta returned null)
  if (!meta && fs.existsSync(metaPath) && !opts.fresh) {
    console.warn(`[HistoryCache] Corrupt meta detected for ${chain} ${adapter.name} ${poolAddress.slice(0, 10)}. Use --fresh to re-fetch.`);
  }

  // Pin upper bound: subgraph → indexerBlock, eth_getLogs → chain head
  let effectiveEnd;
  if (adapter.needsProvider) {
    if (!opts.provider) throw new Error(`${adapter.name} adapter requires opts.provider`);
    effectiveEnd = Math.min(desiredEnd, await opts.provider.getBlockNumber());
  } else {
    // Subgraph-based: get indexer block from the adapter's subgraph URL
    const subgraphUrl = resolveSubgraphUrl(adapter, chain);
    if (subgraphUrl) {
      try {
        effectiveEnd = Math.min(desiredEnd, await getIndexerBlock(subgraphUrl));
      } catch {
        effectiveEnd = desiredEnd;
      }
    } else {
      effectiveEnd = desiredEnd;
    }
  }

  // Check cache hit
  if (meta && desiredStart >= meta.oldestBlock && effectiveEnd <= meta.newestBlock) {
    console.log(`[HistoryCache] Cache hit for ${chain} ${adapter.name} ${poolAddress.slice(0, 10)} blocks ${desiredStart}-${effectiveEnd}`);
    return;
  }

  const ranges = computeFetchRanges(desiredStart, effectiveEnd, meta, params.overlapBlocks);
  if (ranges.length === 0) {
    console.log(`[HistoryCache] No fetch needed for ${chain} ${adapter.name} ${poolAddress.slice(0, 10)}`);
    return;
  }

  console.log(`[HistoryCache] Fetching ${ranges.length} range(s) for ${chain} ${adapter.name} ${poolAddress.slice(0, 10)}`);

  // Build fetchFn that delegates to adapter
  const fetchFn = (blockFrom, blockTo) =>
    adapter.fetchSwaps(chain, poolAddress, blockFrom, blockTo, opts);

  // Determine subgraph URL for semaphore sharing (null for eth_getLogs adapters)
  const semaphoreUrl = resolveSubgraphUrl(adapter, chain);

  const chunkOpts = {
    ...params,
    label: `${chain} ${adapter.name} ${poolAddress.slice(0, 10)}`,
    subgraphUrl: semaphoreUrl,
  };

  // Pre-load existing IDs for overlap dedup
  const existingIds = new Set();
  for (const r of await loadNdjson(ndjsonPath)) existingIds.add(r.id);

  const pool = poolAddress.toLowerCase();
  const isDisconnected = ranges.length === 1 && ranges[0].direction === 'full' && meta;
  const oldestBlock = isDisconnected
    ? desiredStart
    : Math.min(desiredStart, meta?.oldestBlock ?? desiredStart);

  // Track whether this is a forward-only append to already-sorted data
  const forwardOnly = ranges.length === 1 && ranges[0].direction === 'forward' && meta;
  const wasSorted = meta?.sorted === true;

  if (forwardOnly) {
    const range = ranges[0];
    const handler = makeFlushHandler(ndjsonPath, metaPath, existingIds, {
      ...meta, dex: adapter.name,
    });

    await parallelChunkFetch(fetchFn, range.from, range.to, {
      ...chunkOpts, onFlush: handler.onFlush,
    });

    const newCount = existingIds.size;
    const tokenDecimals = opts.tokenInfo
      ? { token0: opts.tokenInfo.token0.decimals, token1: opts.tokenInfo.token1.decimals }
      : meta.tokenDecimals;
    const tokenSymbols = opts.tokenInfo
      ? { token0: opts.tokenInfo.token0.symbol, token1: opts.tokenInfo.token1.symbol }
      : meta.tokenSymbols;
    const tokenAddresses = opts.tokenInfo
      ? { token0: opts.tokenInfo.token0.address, token1: opts.tokenInfo.token1.address }
      : meta.tokenAddresses;
    saveMeta(metaPath, {
      ...meta,
      newestBlock: effectiveEnd,
      recordCount: newCount,
      sorted: wasSorted, // Forward appends preserve sorted order
      tokenDecimals,
      tokenSymbols,
      tokenAddresses,
      lastUpdated: new Date().toISOString(),
    });
    console.log(`[HistoryCache] Appended ${handler.flushedCount} records (total ${newCount})`);
    return;
  }

  // Full / backward / multi-range
  for (const range of ranges) {
    const intermediateMeta = range.direction === 'full'
      ? { version: 1, chain, dex: adapter.name, dataType: 'swaps', poolAddress: pool, oldestBlock }
      : null;

    const handler = makeFlushHandler(ndjsonPath, metaPath, existingIds,
      intermediateMeta || meta || {});

    await parallelChunkFetch(fetchFn, range.from, range.to, {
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

  // Sort-on-close: sort entire file by blockNumber, logIndex
  const totalCount = existingIds.size;
  let sorted = false;
  if (totalCount > 0) {
    console.log(`[HistoryCache] Sorting ${totalCount} records...`);
    const all = await loadNdjson(ndjsonPath);
    all.sort((a, b) => {
      if (a.blockNumber !== b.blockNumber) return a.blockNumber - b.blockNumber;
      return (a.logIndex ?? 0) - (b.logIndex ?? 0);
    });
    await writeNdjson(ndjsonPath, all);
    sorted = true;
  }

  saveMeta(metaPath, {
    version: 1,
    chain,
    dex: adapter.name,
    dataType: 'swaps',
    poolAddress: pool,
    oldestBlock,
    newestBlock: effectiveEnd,
    recordCount: totalCount,
    sorted,
    tokenDecimals: opts.tokenInfo
      ? { token0: opts.tokenInfo.token0.decimals, token1: opts.tokenInfo.token1.decimals }
      : undefined,
    tokenSymbols: opts.tokenInfo
      ? { token0: opts.tokenInfo.token0.symbol, token1: opts.tokenInfo.token1.symbol }
      : undefined,
    tokenAddresses: opts.tokenInfo
      ? { token0: opts.tokenInfo.token0.address, token1: opts.tokenInfo.token1.address }
      : undefined,
    lastUpdated: new Date().toISOString(),
  });
  console.log(`[HistoryCache] Done: ${totalCount} records (oldest=${oldestBlock}, newest=${effectiveEnd}, sorted=${sorted})`);
}

/**
 * Read cached history for a block range.
 * @param {string} chain
 * @param {string} dex - Adapter name
 * @param {string} poolAddress
 * @param {number} [blockStart]
 * @param {number} [blockEnd]
 * @returns {Promise<{swaps: Array, tokenDecimals: {token0: number, token1: number}|undefined}>}
 */
export async function readCachedHistory(chain, dex, poolAddress, blockStart, blockEnd) {
  const basePath = historyPath(chain, dex, poolAddress);
  const ndjsonPath = basePath + '.ndjson';
  const metaPath = basePath + '.meta.json';

  const all = await loadNdjson(ndjsonPath);
  const meta = loadMeta(metaPath);

  let filtered = all;
  if (blockStart != null || blockEnd != null) {
    filtered = all.filter(r => {
      if (blockStart != null && r.blockNumber < blockStart) return false;
      if (blockEnd != null && r.blockNumber > blockEnd) return false;
      return true;
    });
  }

  // If already sorted per meta, return as-is
  if (!meta?.sorted) {
    filtered.sort((a, b) => {
      if (a.blockNumber !== b.blockNumber) return a.blockNumber - b.blockNumber;
      return (a.logIndex ?? 0) - (b.logIndex ?? 0);
    });
  }

  return {
    swaps: filtered,
    tokenDecimals: meta?.tokenDecimals,
    tokenSymbols: meta?.tokenSymbols,
    tokenAddresses: meta?.tokenAddresses,
  };
}
