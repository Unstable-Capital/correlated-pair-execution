import { uniswapSubgraphUrl } from '../config/urls.js';
import { chainId, avgBlockTimeMs } from '../config/chains.js';
import { ensureSwapsCached, readCachedSwaps } from './rawDataCache/swapCache.js';
import { getIndexerBlock } from './rawDataCache/cursorFetch.js';

// Chain name → numeric chain ID
const chainIds = { base: chainId.base, mainnet: chainId.ethereum, arbitrum: chainId.arbitrum };

/**
 * Normalize a swap from block-based query (cache stores raw subgraph format).
 * Flattens transaction.blockNumber to blockNumber.
 * @param {Object} swap - Raw swap from The Graph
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
 * @param {string} poolAddress Uniswap pool address
 * @param {number} timeWindowDays Number of days to look back
 * @param {string} chain Chain name (e.g., 'base', 'mainnet')
 * @returns {Promise<Array>} Fetched and sorted swaps
 */
export async function fetchHistorical(poolAddress, timeWindowDays, chain) {
  console.log(
    `[FetchHistorical] Backfilling swaps from ${timeWindowDays} days ago via cache`
  );

  // Convert time to blocks with 1.2x buffer
  const numericId = chainIds[chain];
  const blockTimeMs = avgBlockTimeMs[numericId];
  if (!blockTimeMs) throw new Error(`No block time for chain ${chain}`);
  const windowBlocks = Math.ceil(timeWindowDays * 86400 * 1000 / blockTimeMs * 1.2);
  const indexerBlock = await getIndexerBlock(uniswapSubgraphUrl[chain]);
  const blockGte = indexerBlock - windowBlocks;

  await ensureSwapsCached(chain, poolAddress, blockGte, indexerBlock, indexerBlock);
  const rawRecords = await readCachedSwaps(chain, poolAddress, blockGte, indexerBlock);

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
 * @param {string} poolAddress - Uniswap pool address
 * @param {number} windowBlocks - Number of blocks to look back
 * @param {string} chain - Chain name (e.g., 'base', 'mainnet')
 * @param {number} currentBlock - Current block number
 * @returns {Promise<Array>} - Fetched and sorted swaps
 */
export async function fetchHistoricalByBlock(poolAddress, windowBlocks, chain, currentBlock) {
  const blockGte = currentBlock - windowBlocks;

  console.log(
    `[FetchHistoricalByBlock] Backfilling swaps from block ${blockGte} ` +
      `(${windowBlocks} blocks ago) via cache`
  );

  await ensureSwapsCached(chain, poolAddress, blockGte, currentBlock);
  const rawRecords = await readCachedSwaps(chain, poolAddress, blockGte, currentBlock);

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
