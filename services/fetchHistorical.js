import fs from 'fs';
import { subgraphUrl, fetchParams, fields } from '../config/historicalConfig.js';
import { request, gql } from "graphql-request";

/**
 * Fetches a single page of swaps from The Graph,
 * filtering for swaps with timestamp >= timestampGte.
 */
async function fetchSwaps(skip, first, timestampGte, poolAddress) {
  const query = gql`
    query swaps(
      $first: Int!,
      $skip: Int!,
      $pool: String!,
      $timestampGte: Int!
    ) {
      swaps(
        first: $first,
        skip: $skip,
        orderBy: timestamp,
        orderDirection: asc,
        where: { pool: $pool, timestamp_gte: $timestampGte }
      ) {
        ${fields.join("\n        ")}
      }
    }
  `;
  const vars = { first, skip, pool: poolAddress, timestampGte };
  const { swaps } = await request(subgraphUrl, query, vars);
  return swaps;
}

/**
 * Multi-threaded historical fetcher.
 * Spawns N workers that pull in pages until exhaustion.
 * After all workers complete, sorts by timestamp and writes NDJSON to file.
 *
 * @param {string} filePath Output file path (NDJSON—one JSON object per line)
 */
export async function fetchHistorical(filePath, poolAddress, timeWindowDays) {
  const { first, threads } = fetchParams;
  const now = Math.floor(Date.now() / 1000);
  const timestampGte = now - timeWindowDays * 24 * 3600;

  console.log(
    `[FetchHistorical] Backfilling swaps from ${timeWindowDays} days ago ` +
      `(timestamp >= ${timestampGte}) with ${threads} workers`
  );

  // Shared state for workers
  let skip = 0;
  const allSwaps = [];

  async function worker(workerId) {
    while (true) {
      const mySkip = skip;
      skip += first;
      console.log(`[FetchHistorical] Worker ${workerId} fetching skip=${mySkip}`);
      const batch = await fetchSwaps(mySkip, first, timestampGte, poolAddress);
      if (!batch || batch.length === 0) break;
      allSwaps.push(...batch);
    }
    console.log(`[FetchHistorical] Worker ${workerId} done`);
  }

  // Launch and await all workers
  await Promise.all(Array.from({ length: threads }, (_, i) => worker(i + 1)));

  // Sort by timestamp ascending
  allSwaps.sort((a, b) => a.timestamp - b.timestamp);

  // Write NDJSON: one JSON object per line
  const stream = fs.createWriteStream(filePath, { flags: "w", encoding: "utf8" });
  for (const swap of allSwaps) {
    stream.write(JSON.stringify(swap) + "\n");
  }
  stream.end(() => {
    console.log(
      `[FetchHistorical] Fetched total ${allSwaps.length} swaps; data written (NDJSON) to ${filePath}`
    );
  });

  return allSwaps;
}

