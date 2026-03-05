import { request, gql } from 'graphql-request';
import { retry } from '../retry.js';

// ── Shared concurrency semaphore per subgraph URL ──
// All parallelChunkFetch calls against the same URL share one semaphore,
// so two pairs on the same chain don't double the concurrent requests.
const _semaphores = new Map();

class Semaphore {
  constructor(max) {
    this.max = max;
    this.active = 0;
    this._queue = [];
  }
  async acquire() {
    if (this.active < this.max) {
      this.active++;
      return;
    }
    await new Promise(resolve => this._queue.push(resolve));
  }
  release() {
    if (this._queue.length > 0) {
      this._queue.shift()();   // transfer slot directly — active stays the same
    } else {
      this.active--;
    }
  }
}

/**
 * Get or create a shared semaphore for a subgraph URL.
 * @param {string} url - Subgraph URL
 * @param {number} maxWorkers - Max concurrent requests for this URL
 */
function getSemaphore(url, maxWorkers) {
  let sem = _semaphores.get(url);
  if (!sem || sem.max < maxWorkers) {
    sem = new Semaphore(maxWorkers);
    _semaphores.set(url, sem);
  }
  return sem;
}

/**
 * Fetch all entities matching a filter using id_gt cursor pagination.
 * No skip limit — fetches unlimited entities.
 *
 * @param {string} subgraphUrl
 * @param {string} query - GraphQL query string with $first, $idGt variables
 * @param {Object} baseVars - Variables excluding first/idGt
 * @param {string} entityKey - Response key (e.g., 'swaps', 'lidoTransfers')
 * @param {string} [initialCursor=''] - Initial cursor value ('' for String IDs, '0x' for Bytes IDs)
 * @returns {Promise<Array>}
 */
export async function cursorFetch(subgraphUrl, query, baseVars, entityKey, initialCursor = '') {
  const results = [];
  let lastId = initialCursor;

  while (true) {
    const vars = { ...baseVars, first: 1000, idGt: lastId };
    const batch = await retry(
      async () => {
        const res = await request(subgraphUrl, query, vars);
        return res[entityKey] || [];
      },
      { retries: 5, delayMs: 500, factor: 2, label: `[CursorFetch] ${entityKey}` }
    );

    if (!batch || batch.length === 0) break;
    for (let i = 0; i < batch.length; i++) results.push(batch[i]);
    lastId = batch[batch.length - 1].id;
    if (batch.length < 1000) break;
  }

  return results;
}

/**
 * Fetch in parallel by splitting a block range into adaptive chunks.
 * Workers are shared across concurrent callers via a per-URL semaphore.
 *
 * @param {Function} fetchFn - (blockFrom, blockTo) => Promise<Array>
 * @param {number} blockFrom - Start block (inclusive)
 * @param {number} blockTo - End block (inclusive)
 * @param {Object} opts
 * @param {number} opts.maxWorkers - Max concurrent fetches for this URL
 * @param {number} opts.minBlocksPerChunk - Minimum block range per chunk
 * @param {number} opts.maxBlocksPerChunk - Maximum block range per chunk
 * @param {string} [opts.label] - Label for logging (e.g. 'base 0x20e068d7')
 * @param {string} [opts.subgraphUrl] - URL for shared semaphore (if omitted, uses own concurrency)
 * @param {Function} [opts.onFlush] - Called every ~10% with (records, watermarkEnd).
 *   watermarkEnd is the highest chunk.to where all chunks 0..N are contiguously complete.
 *   When provided, records are NOT accumulated in memory — return value is [].
 * @returns {Promise<Array>}
 */
export async function parallelChunkFetch(fetchFn, blockFrom, blockTo, opts) {
  const { maxWorkers, minBlocksPerChunk, maxBlocksPerChunk, label, subgraphUrl, onFlush } = opts;
  const totalBlocks = blockTo - blockFrom;
  if (totalBlocks < 0) return [];

  const chunkSize = Math.min(
    maxBlocksPerChunk,
    Math.max(minBlocksPerChunk, Math.ceil(totalBlocks / maxWorkers))
  );
  const chunks = [];
  for (let start = blockFrom; start <= blockTo; start += chunkSize) {
    const end = Math.min(start + chunkSize - 1, blockTo);
    chunks.push({ from: start, to: end });
  }

  const tag = label ? `[CursorFetch ${label}]` : '[CursorFetch]';
  console.log(`${tag} Fetching blocks ${blockFrom}-${blockTo} in ${chunks.length} chunks (size ~${chunkSize}, workers ${maxWorkers})`);

  const sem = subgraphUrl ? getSemaphore(subgraphUrl, maxWorkers) : null;
  const allResults = onFlush ? null : [];
  const flushBuffer = onFlush ? [] : null;
  let nextChunk = 0;
  let completedChunks = 0;
  let totalRecords = 0;
  const startTime = Date.now();

  // Watermark: highest contiguous completed chunk index (all 0..watermark done)
  const chunkDone = onFlush ? new Array(chunks.length).fill(false) : null;
  let watermark = -1;

  const logInterval = Math.max(1, Math.min(100, Math.ceil(chunks.length / 10)));

  async function runChunk() {
    while (true) {
      const idx = nextChunk++;
      if (idx >= chunks.length) break;
      const { from, to } = chunks[idx];

      if (sem) await sem.acquire();
      try {
        const batch = await fetchFn(from, to);
        completedChunks++;
        totalRecords += batch.length;

        if (onFlush) {
          for (let i = 0; i < batch.length; i++) flushBuffer.push(batch[i]);
          chunkDone[idx] = true;
          while (watermark + 1 < chunks.length && chunkDone[watermark + 1]) {
            watermark++;
          }
          // Flush + log every ~10% and at completion
          if (completedChunks % logInterval === 0 || completedChunks === chunks.length) {
            const toFlush = flushBuffer.splice(0);
            if (toFlush.length > 0 || completedChunks === chunks.length) {
              onFlush(toFlush, watermark >= 0 ? chunks[watermark].to : blockFrom);
            }
            const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
            console.log(`${tag} Progress: ${completedChunks}/${chunks.length} chunks, ${totalRecords} records, ${elapsed}s (watermark blk ${watermark >= 0 ? chunks[watermark].to : '?'})`);
          }
        } else {
          for (let i = 0; i < batch.length; i++) allResults.push(batch[i]);
          if (completedChunks % logInterval === 0 || completedChunks === chunks.length) {
            const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
            console.log(`${tag} Progress: ${completedChunks}/${chunks.length} chunks, ${totalRecords} records, ${elapsed}s`);
          }
        }
      } finally {
        if (sem) sem.release();
      }
    }
  }

  // When using shared semaphore, spawn more "virtual workers" so chunks queue behind the semaphore.
  // Without semaphore, use min(maxWorkers, chunks) as before.
  const workerCount = sem
    ? Math.min(chunks.length, maxWorkers * 2)
    : Math.min(maxWorkers, chunks.length);
  await Promise.all(Array.from({ length: workerCount }, () => runChunk()));

  // Safety: flush any remaining buffered records
  if (onFlush && flushBuffer.length > 0) {
    onFlush(flushBuffer.splice(0), watermark >= 0 ? chunks[watermark].to : blockFrom);
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`${tag} Done: ${totalRecords} records in ${elapsed}s`);

  return allResults || [];
}

/**
 * Query _meta { block { number } } from a subgraph.
 * @param {string} subgraphUrl
 * @returns {Promise<number>} Indexer block number
 */
export async function getIndexerBlock(subgraphUrl) {
  const query = gql`{ _meta { block { number } } }`;
  const res = await retry(
    () => request(subgraphUrl, query),
    { retries: 5, delayMs: 500, factor: 2, label: '[CursorFetch] _meta' }
  );
  return res._meta.block.number;
}
