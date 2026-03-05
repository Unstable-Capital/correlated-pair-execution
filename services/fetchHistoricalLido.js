import { ensureLidoCached, readCachedLido } from './rawDataCache/lidoCache.js';

/**
 * Fetch historical Lido transfers using persistent cache.
 * Returns data in memory — does NOT write to per-run files.
 *
 * @param {number} timeWindowDays
 * @returns {Promise<Array>}
 */
export async function fetchHistoricalLido(timeWindowDays) {
  console.log(
    `[FetchHistoricalLido] Backfilling Lido transfers from last ${timeWindowDays} days via cache`
  );

  await ensureLidoCached(timeWindowDays);
  const records = await readCachedLido(timeWindowDays);

  // Sort by blockTime ascending
  records.sort((a, b) => a.blockTime - b.blockTime);

  console.log(`[FetchHistoricalLido] Fetched total ${records.length} Lido records`);

  return records;
}
