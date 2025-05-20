const fs = require("fs");
const {
  subgraphUrl,
  poolAddress,
  fetchParams,
  fields
} = require("../config/historicalConfig");

// Lazy-loaded graphql-request client
let request, gql;
let graphqlLoaded = false;
async function loadGraphQL() {
  if (!graphqlLoaded) {
    const mod = await import('graphql-request');
    request = mod.request;
    gql = mod.gql;
    graphqlLoaded = true;
  }
}

/**
 * Fetches a single page of swaps from The Graph,
 * filtering for swaps with timestamp >= timestampGte.
 */
async function fetchSwaps(skip, first, timestampGte) {
  await loadGraphQL();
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
async function fetchHistorical(filePath) {
  const { first, timeWindowDays, threads } = fetchParams;
  const now = Math.floor(Date.now() / 1000);
  const timestampGte = now - timeWindowDays * 24 * 3600;

  console.log(
    `Backfilling swaps from ${timeWindowDays} days ago ` +
      `(timestamp >= ${timestampGte}) with ${threads} workers`
  );

  // Shared state for workers
  let skip = 0;
  const allSwaps = [];

  async function worker(workerId) {
    while (true) {
      const mySkip = skip;
      skip += first;
      console.log(`Worker ${workerId} fetching skip=${mySkip}`);
      const batch = await fetchSwaps(mySkip, first, timestampGte);
      if (!batch || batch.length === 0) break;
      allSwaps.push(...batch);
    }
    console.log(`Worker ${workerId} done`);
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
      `Fetched total ${allSwaps.length} swaps; data written (NDJSON) to ${filePath}`
    );
  });

  return allSwaps;
}

module.exports = { fetchHistorical };
