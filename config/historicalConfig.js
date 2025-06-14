export const subgraphUrl = process.env.SUBGRAPH_URL;
export const lidoSubgraphUrl = process.env.LIDO_SUBGRAPH_URL;
export const poolAddress = process.env.POOL_ADDRESS;
export const fetchParams = {
  first: 1000, // batch size
  timeWindowDays: 7, // how many days back on a cold start
  threads: 16
};
// fields to fetch from the Graph
export const fields = [
  "id","timestamp","amount0","amount1","amountUSD",
  "sqrtPriceX96","tick","sender","recipient"
];
