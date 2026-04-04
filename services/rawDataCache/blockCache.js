/**
 * Shared block timestamp cache with subgraph-first fetching.
 *
 * Used by both production (pool adapters) and simulation (rate collection)
 * to resolve blockNumber → unix timestamp.
 *
 * Strategy:
 *   1. In-memory cache (per chain)
 *   2. Disk cache (NDJSON in raw_data/)
 *   3. Blocks subgraph (batch 1000/query)
 *   4. RPC fallback (parallel, 8 concurrent provider.getBlock())
 */
import fs from 'fs';
import { gql, request } from 'graphql-request';
import { retry } from '../retry.js';
import { RAW_DATA_DIR, loadNdjson, appendNdjson, withSerialization } from './helpers.js';

const RETRY_OPTS = { retries: 5, delayMs: 500, factor: 2 };
const SUBGRAPH_BATCH = 1000;
const RPC_CONCURRENCY = 8;

const BLOCKS_QUERY = gql`
  query blocks($numbers: [BigInt!]!) {
    blocks(first: 1000, where: { number_in: $numbers }) {
      number
      timestamp
    }
  }
`;

/** @type {Map<string, Map<number, number>>} chain → blockNumber → timestamp */
const cache = new Map();

/** @type {Map<string, Promise>} serialization map for concurrent access per chain */
const pending = new Map();

function ndjsonPath(chain) {
  return `${RAW_DATA_DIR}/${chain}_blocks.ndjson`;
}

/**
 * Load chain cache from disk if not already loaded.
 * @param {string} chain
 */
async function ensureLoaded(chain) {
  if (cache.has(chain)) return;
  const filePath = ndjsonPath(chain);
  const records = await loadNdjson(filePath);
  const map = new Map();
  for (const r of records) {
    map.set(Number(r.number), Number(r.timestamp));
  }
  cache.set(chain, map);
}

/**
 * Ensure block timestamps are cached for the given block numbers.
 * Fetches missing blocks from the blocks subgraph, falling back to provider.getBlock().
 * Serialized per chain to prevent concurrent duplicate fetches.
 *
 * @param {string} chain
 * @param {number[]} blockNumbers
 * @param {{ subgraphUrl?: string, provider?: import('ethers').Provider }} opts
 */
export async function ensureBlocksCached(chain, blockNumbers, { subgraphUrl, provider } = {}) {
  await withSerialization(pending, chain, async () => {
    await ensureLoaded(chain);
    const chainMap = cache.get(chain);

    const unique = [...new Set(blockNumbers)];
    let missing = unique.filter(b => !chainMap.has(b));
    if (missing.length === 0) return;

    const fetched = [];
    let subgraphCount = 0;
    let rpcCount = 0;

    // --- Subgraph fetch (graceful fallback to RPC on failure) ---
    if (subgraphUrl) {
      try {
        for (let i = 0; i < missing.length; i += SUBGRAPH_BATCH) {
          const batch = missing.slice(i, i + SUBGRAPH_BATCH);
          const variables = { numbers: batch.map(String) };
          const data = await retry(
            () => request(subgraphUrl, BLOCKS_QUERY, variables),
            { ...RETRY_OPTS, label: '[BlockCache] subgraph' },
          );
          for (const block of data.blocks) {
            const num = Number(block.number);
            const ts = Number(block.timestamp);
            chainMap.set(num, ts);
            fetched.push({ number: num, timestamp: ts });
            subgraphCount++;
          }
        }
      } catch (err) {
        console.warn(`[BlockCache] Subgraph failed, falling back to RPC: ${err.message?.slice(0, 100)}`);
      }
      // Recompute missing after subgraph (chain head lag or partial failure)
      missing = missing.filter(b => !chainMap.has(b));
    }

    // --- RPC fallback (parallel, 8 concurrent) ---
    if (provider && missing.length > 0) {
      for (let i = 0; i < missing.length; i += RPC_CONCURRENCY) {
        const batch = missing.slice(i, i + RPC_CONCURRENCY);
        const blocks = await Promise.all(
          batch.map(bn =>
            retry(
              () => provider.getBlock(bn),
              { ...RETRY_OPTS, label: `[BlockCache] getBlock(${bn})` },
            ).catch(err => {
              console.warn(`[BlockCache] Failed to resolve block ${bn}: ${err.message}`);
              return null;
            })
          )
        );
        for (const block of blocks) {
          if (block && block.timestamp) {
            chainMap.set(block.number, block.timestamp);
            fetched.push({ number: block.number, timestamp: block.timestamp });
            rpcCount++;
          }
        }
      }
    }

    // --- Persist to disk ---
    if (fetched.length > 0) {
      fs.mkdirSync(RAW_DATA_DIR, { recursive: true });
      appendNdjson(ndjsonPath(chain), fetched);
      console.log(
        `[BlockCache] Fetched ${fetched.length} blocks for ${chain} (${subgraphCount} subgraph, ${rpcCount} RPC fallback)`,
      );
    }

    // Warn about unresolved blocks
    const stillMissing = unique.filter(b => !chainMap.has(b));
    if (stillMissing.length > 0) {
      console.warn(`[BlockCache] ${stillMissing.length} blocks unresolved for ${chain} (no subgraph or provider)`);
    }
  });
}

/**
 * Get a cached block timestamp. Returns undefined if not cached.
 * @param {string} chain
 * @param {number} blockNumber
 * @returns {number|undefined}
 */
export function getBlockTimestamp(chain, blockNumber) {
  const chainMap = cache.get(chain);
  if (!chainMap) return undefined;
  return chainMap.get(blockNumber);
}
