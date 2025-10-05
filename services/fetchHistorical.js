import fs from 'fs';
import { uniswapSubgraphUrl, fetchParams, fields } from '../config/historicalConfig.js';
import { request, gql } from "graphql-request";
import { retry } from './retry.js';

/**
 * Fetches a single page of swaps from The Graph,
 * filtering for swaps with timestamp >= timestampGte.
 */
async function fetchSwaps(skip, first, timestampGte, poolAddress, chain) {
  try {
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
    // Pool address must be lower case for subgraph to recognize
    const vars = { first, skip, pool: poolAddress.toLowerCase(), timestampGte };
    const { swaps } = await request(uniswapSubgraphUrl[chain], query, vars);
    return swaps;
  } catch (err) {
    console.error(`[FetchHistorical] Failed to fetch swaps (usually because we fetched all available data and should break out the loop): ${err}`);
    throw err;
  }
}

/**
 * Multi-threaded historical fetcher.
 * Spawns N workers that pull in pages until exhaustion.
 * After all workers complete, sorts by timestamp and writes NDJSON to file.
 *
 * @param {string} filePath Output file path (NDJSON—one JSON object per line)
 */
export async function fetchHistorical(filePath, poolAddress, timeWindowDays, chain) {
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
      try {
        // Retry fetch on transient/network errors. If retries exhausted, propagate by breaking out.
        const batch = await retry(
          () => fetchSwaps(mySkip, first, timestampGte, poolAddress, chain),
          { retries: 3, delayMs: 500, factor: 2,
            onRetry: (err, attempt) => console.error(`[FetchHistorical] Worker ${workerId} retry ${attempt} at skip=${mySkip}:`, err)
          }
        ); // `retry` throws error if # of attempts exceeded

        // Stop this worker when there is no more data
        if (!batch || batch.length === 0) {
          console.log(`[FetchHistorical] Worker ${workerId} reached end at skip=${mySkip}`);
          break;
        }

        allSwaps.push(...batch);
      } catch (err) {
        // If fetch failed 3 times, throw the error upwards
        console.error(`[FetchHistorical] Worker ${workerId} failed to fetch swaps:`, err);
        throw err;
      }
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

