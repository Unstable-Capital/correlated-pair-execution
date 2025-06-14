// services/fetchHistoricalLido.js
const fs = require('fs');
const path = require('path');
const os = require('os');
const { lidoSubgraphUrl, fetchParams } = require('../config/historicalConfig');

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

// lazy load graphql-request
let requestFn, gqlFn;
let graphqlLoaded = false;
async function loadGraphQL() {
  if (!graphqlLoaded) {
    const mod = await import('graphql-request');
    requestFn = mod.request;
    gqlFn = mod.gql;
    graphqlLoaded = true;
  }
}

/**
 * Fetch a page of Lido transfer events
 */
async function fetchTransfers(skip, first, timestampGte) {
  await loadGraphQL();
  const query = QUERY(gqlFn);
  const vars = { first, skip, timestampGte };
  const res = await requestFn(lidoSubgraphUrl, query, vars);
  return res.lidoTransfers || [];
}

/**
 * Multi-worker fetcher for Lido transfers, writing NDJSON
 * Stops once a batch is empty or all returned items have blockTime < threshold
 * @param {string} outFile path to output ndjson file
 */
async function fetchHistoricalLido(outFile) {
  const { first, threads, timeWindowDays } = fetchParams;
  const now = Math.floor(Date.now() / 1000);
  const timestampGte = now - timeWindowDays * 24 * 3600;
  console.log(
    `Backfilling Lido transfers from last ${timeWindowDays} days ` +
    `(blockTime >= ${timestampGte}) with ${threads} workers`
  );

  let skip = 0;
  const all = [];

  async function worker(id) {
    while (true) {
      const mySkip = skip;
      skip += first;
      console.log(`Worker ${id} fetching skip=${mySkip}`);
      const batch = await fetchTransfers(mySkip, first, timestampGte);
      if (!batch.length) break;
      all.push(...batch);
    }
    console.log(`Worker ${id} done`);
  }

  await Promise.all(
    Array.from({ length: threads }, (_, i) => worker(i + 1))
  );

  // sort by blockTime
  all.sort((a, b) => a.blockTime - b.blockTime);

  // write NDJSON
  const stream = fs.createWriteStream(outFile, { flags: 'w', encoding: 'utf8' });
  all.forEach(rec => stream.write(JSON.stringify(rec) + os.EOL));
  stream.end(() => console.log(`Wrote ${all.length} records to ${outFile}`));

  return all;
}

module.exports = { fetchHistoricalLido };