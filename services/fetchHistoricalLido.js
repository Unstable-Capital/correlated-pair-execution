import fs from 'fs';
import os from 'os';
import { lidoSubgraphUrl, fetchParams } from '../config/historicalConfig.js';
import { request, gql }  from 'graphql-request';
import { retry } from './retry.js';

// GraphQL query for Lido transfers with time filter
const QUERY = (gql) => gql`
  query lidoTransfers(
    $first: Int!,
    $skip: Int!,
    $timestampGte: Int!
  ) {
    lidoTransfers(
      first: $first,
      skip: $skip,
      orderBy: blockTime,
      orderDirection: asc,
      where: { blockTime_gte: $timestampGte }
    ) {
      id
      from
      to
      value
      balanceAfterDecrease
      balanceAfterIncrease
      block
      blockTime
      logIndex
      shares
      sharesAfterDecrease
      sharesAfterIncrease
      sharesBeforeDecrease
      sharesBeforeIncrease
      totalPooledEther
      totalShares
      transactionHash
      transactionIndex
    }
  }
`;

/**
 * Fetch a page of Lido transfer events
 */
async function fetchTransfers(skip, first, timestampGte) {
  try {
    const query = QUERY(gql);
    const vars = { first, skip, timestampGte };
    const res = await request(lidoSubgraphUrl, query, vars);
    return res.lidoTransfers || [];
  } catch (err) {
    console.error(`[FetchHistoricalLido] Failed to fetch Lido transfers (usually because we fetched all available data and should break out the loop): ${err}`);
    throw err;
  }
}

/**
 * Multi-worker fetcher for Lido transfers, writing NDJSON
 * Stops once a batch is empty or all returned items have blockTime < threshold
 * @param {string} outFile path to output ndjson file
 */
export async function fetchHistoricalLido(outFile, timeWindowDays) {
  const { first, threads } = fetchParams;
  const now = Math.floor(Date.now() / 1000);
  const timestampGte = now - timeWindowDays * 24 * 3600;
  console.log(
    `[FetchHistoricalLido] Backfilling Lido transfers from last ${timeWindowDays} days ` +
    `(blockTime >= ${timestampGte}) with ${threads} workers`
  );

  let skip = 0;
  const all = [];

  async function worker(id) {
    while (true) {
      const mySkip = skip;
      skip += first;
      console.log(`[FetchHistoricalLido] Worker ${id} fetching skip=${mySkip}`);
      try {
        // Retry fetch on transient/network errors. If retries exhausted, let it throw to propagate.
        const batch = await retry(
          () => fetchTransfers(mySkip, first, timestampGte),
          { retries: 3, delayMs: 500, factor: 2,
            onRetry: (err, attempt) => console.error(`[FetchHistoricalLido] Worker ${id} retry ${attempt} at skip=${mySkip}:`, err)
          }
        ); // `retry` throws error if # of attempts exceeded

        // Stop this worker when there is no more data
        if (!batch || batch.length === 0) {
          console.log(`[FetchHistoricalLido] Worker ${id} reached end at skip=${mySkip}`);
          break;
        }

        all.push(...batch);
      } catch (err) {
        console.error(`[FetchHistoricalLido] Worker ${id} failed to fetch Lido transfers:`, err);
        throw err;
      }
    }
    console.log(`[FetchHistoricalLido] Worker ${id} done`);
  }

  await Promise.all(
    Array.from({ length: threads }, (_, i) => worker(i + 1))
  );

  // sort by blockTime
  all.sort((a, b) => a.blockTime - b.blockTime);

  // write NDJSON
  const stream = fs.createWriteStream(outFile, { flags: 'w', encoding: 'utf8' });
  all.forEach(rec => stream.write(JSON.stringify(rec) + os.EOL));
  stream.end(() => console.log(`[FetchHistoricalLido] Fetched total ${all.length} Lido records; data written (NDJSON) to ${outFile}`));

  return all;
}
