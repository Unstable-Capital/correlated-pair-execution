/**
 * Thin wrapper around shared blockCache for production pool adapters.
 *
 * Preserves the `resolveBlockTimestamps(provider, blockNumbers, chain)` API
 * that adapters already call, while delegating to the subgraph-first blockCache.
 */
import { blocksSubgraphUrl } from '../../config/urls.js';
import { ensureBlocksCached, getBlockTimestamp } from './blockCache.js';

/**
 * Resolve block timestamps for a list of block numbers.
 * Uses subgraph-first strategy with RPC fallback and disk persistence.
 *
 * @param {import('ethers').Provider} provider - RPC provider (used as fallback)
 * @param {number[]} blockNumbers - Unique block numbers to resolve
 * @param {string} [chain=''] - Chain name for subgraph URL lookup and cache key
 * @returns {Promise<Map<number, number>>} Map of blockNumber → unix timestamp (seconds)
 */
export async function resolveBlockTimestamps(provider, blockNumbers, chain = '') {
  const subgraphUrl = blocksSubgraphUrl[chain] || null;
  await ensureBlocksCached(chain, blockNumbers, { subgraphUrl, provider });

  const result = new Map();
  for (const bn of blockNumbers) {
    const ts = getBlockTimestamp(chain, bn);
    if (ts !== undefined) result.set(bn, ts);
  }
  return result;
}
