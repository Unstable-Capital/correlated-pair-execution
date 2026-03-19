import fs from 'fs';
import path from 'path';
import { gql, request } from 'graphql-request';
import { retry } from '../../services/retry.js';
import { loadNdjson, appendNdjson, withSerialization } from '../../services/rawDataCache/helpers.js';

const HISTORY_DIR = path.resolve(import.meta.dirname, '../snapshots/history');
const RETRY_OPTS = { retries: 5, delayMs: 500, factor: 2 };
const SUBGRAPH_BATCH = 1000;

const BLOCKS_QUERY = gql`
  query blocks($numbers: [BigInt!]!) {
    blocks(where: { number_in: $numbers }) {
      number
      timestamp
    }
  }
`;

/** @type {Map<string, Map<number, number>>} chain -> blockNumber -> timestamp */
const cache = new Map();

/** @type {Map<string, Promise>} serialization map for disk I/O per chain */
const pending = new Map();

function ndjsonPath(chain) {
  return path.join(HISTORY_DIR, `${chain}_blocks.ndjson`);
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

    // --- RPC fallback ---
    if (provider && missing.length > 0) {
      for (const blockNum of missing) {
        const block = await retry(
          () => provider.getBlock(blockNum),
          { ...RETRY_OPTS, label: '[BlockCache] getBlock' },
        );
        if (block) {
          chainMap.set(block.number, block.timestamp);
          fetched.push({ number: block.number, timestamp: block.timestamp });
          rpcCount++;
        }
      }
    }

    // --- Persist to disk ---
    if (fetched.length > 0) {
      fs.mkdirSync(HISTORY_DIR, { recursive: true });
      appendNdjson(ndjsonPath(chain), fetched);
      console.log(
        `[BlockCache] Fetched ${fetched.length} blocks for ${chain} (${subgraphCount} subgraph, ${rpcCount} RPC fallback)`,
      );
    }

    // Warn about unresolved blocks (no subgraph URL and no provider)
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
