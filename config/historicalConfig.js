module.exports = {
  subgraphUrl: process.env.SUBGRAPH_URL,
  lidoSubgraphUrl: process.env.LIDO_SUBGRAPH_URL,
  poolAddress: process.env.POOL_ADDRESS,
  fetchParams: {
    first: 1000,          // batch size
    timeWindowDays: 7,   // how many days back on a cold start
    threads: 16
  },
  // fields to fetch from the Graph
  fields: [
    "id",
    "timestamp",
    "amount0",
    "amount1",
    "amountUSD",
    "sqrtPriceX96",
    "tick",
    "sender",
    "recipient"
  ]
};
