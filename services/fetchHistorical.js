import { chainId, avgBlockTimeMs } from '../config/chains.js';
import { ensureSwapsCached, readCachedSwaps } from './rawDataCache/swapCache.js';
import { getIndexerBlock } from './rawDataCache/cursorFetch.js';

// Chain name → numeric chain ID
const chainIds = { base: chainId.base, mainnet: chainId.ethereum, arbitrum: chainId.arbitrum };

/**
 * Normalize a swap from block-based query (cache stores raw subgraph format).
 * Flattens transaction.blockNumber to blockNumber.
 * @param {Object} swap - Raw swap from cache
 * @returns {Object} - Normalized swap
 */
function normalizeBlockSwap(swap) {
  const { transaction, ...rest } = swap;
  return {
    ...rest,
    blockNumber: Number(transaction?.blockNumber ?? swap.blockNumber),
    logIndex: Number(swap.logIndex),
  };
}

/**
 * Multi-threaded historical fetcher using time window.
 * Uses persistent raw_data/ cache for incremental fetching.
 * Returns data in memory — does NOT write to per-run files.
 *
 * @param {string} poolAddress Pool address
 * @param {number} timeWindowDays Number of days to look back
 * @param {string} chain Chain name (e.g., 'base', 'mainnet')
 * @param {Object} opts - { adapter, provider, tokenInfo }
 * @returns {Promise<Array>} Fetched and sorted swaps
 */
export async function fetchHistorical(poolAddress, timeWindowDays, chain, opts) {
  const { adapter } = opts;
  const protocol = adapter.historyProtocol;

  console.log(
    `[FetchHistorical] Backfilling swaps from ${timeWindowDays} days ago via cache (${protocol})`
  );

  // Convert time to blocks with 1.2x buffer
  const numericId = chainIds[chain];
  const blockTimeMs = avgBlockTimeMs[numericId];
  if (!blockTimeMs) throw new Error(`No block time for chain ${chain}`);
  const windowBlocks = Math.ceil(timeWindowDays * 86400 * 1000 / blockTimeMs * 1.2);

  // Pin upper bound
  let endBlock;
  if (adapter.needsProvider) {
    if (!opts.provider) throw new Error(`${protocol} adapter requires opts.provider`);
    endBlock = await opts.provider.getBlockNumber();
  } else {
    const subgraphUrl = adapter.getSubgraphUrl(chain);
    if (subgraphUrl) {
      endBlock = await getIndexerBlock(subgraphUrl);
    } else {
      throw new Error(`No subgraph URL for ${protocol} on ${chain}`);
    }
  }

  const blockGte = endBlock - windowBlocks;

  await ensureSwapsCached(adapter, chain, poolAddress, blockGte, endBlock, {
    ...opts,
    indexerBlock: endBlock,
  });
  const rawRecords = await readCachedSwaps(chain, protocol, poolAddress, blockGte, endBlock);

  // Precise timestamp filter (cache may have extra records from block buffer)
  const timestampGte = Math.floor(Date.now() / 1000) - timeWindowDays * 86400;
  const filtered = rawRecords
    .filter(r => Number(r.timestamp) >= timestampGte)
    .map(r => {
      const { transaction, logIndex, ...rest } = r;
      return rest;
    });
  filtered.sort((a, b) => Number(a.timestamp) - Number(b.timestamp));

  console.log(
    `[FetchHistorical] Fetched total ${filtered.length} swaps`
  );

  return filtered;
}

/**
 * Historical fetcher using block range.
 * Uses persistent raw_data/ cache for incremental fetching.
 * Returns data in memory — does NOT write to per-run files.
 *
 * @param {string} poolAddress - Pool address
 * @param {number} windowBlocks - Number of blocks to look back
 * @param {string} chain - Chain name (e.g., 'base', 'mainnet')
 * @param {number} currentBlock - Current block number
 * @param {Object} opts - { adapter, provider, tokenInfo }
 * @returns {Promise<Array>} - Fetched and sorted swaps
 */
export async function fetchHistoricalByBlock(poolAddress, windowBlocks, chain, currentBlock, opts) {
  const { adapter } = opts;
  const protocol = adapter.historyProtocol;
  const blockGte = currentBlock - windowBlocks;

  console.log(
    `[FetchHistoricalByBlock] Backfilling swaps from block ${blockGte} ` +
      `(${windowBlocks} blocks ago) via cache (${protocol})`
  );

  await ensureSwapsCached(adapter, chain, poolAddress, blockGte, currentBlock, opts);
  const rawRecords = await readCachedSwaps(chain, protocol, poolAddress, blockGte, currentBlock);

  // Normalize (flatten transaction.blockNumber)
  const normalizedSwaps = rawRecords.map(normalizeBlockSwap);

  // Sort by blockNumber ascending, then logIndex ascending
  normalizedSwaps.sort((a, b) => {
    if (a.blockNumber !== b.blockNumber) return a.blockNumber - b.blockNumber;
    return a.logIndex - b.logIndex;
  });

  console.log(
    `[FetchHistoricalByBlock] Fetched total ${normalizedSwaps.length} swaps`
  );

  return normalizedSwaps;
}
