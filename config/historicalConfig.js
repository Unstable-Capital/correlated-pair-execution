export const uniswapSubgraphUrl = {
  base: process.env.UNISWAP_SUBGRAPH_URL_BASE,
  mainnet: process.env.UNISWAP_SUBGRAPH_URL_MAINNET,
  arbitrum: process.env.UNISWAP_SUBGRAPH_URL_ARBITRUM,
};
export const lidoSubgraphUrl = process.env.LIDO_SUBGRAPH_URL; // can remain global unless chain-specific provided later
export const fetchParams = {
  first: 1000, // batch size
  threads: 16
};
// fields to fetch from the Graph (for timestamp-based queries)
export const fields = [
  "id","timestamp","amount0","amount1","amountUSD",
  "sqrtPriceX96","tick","sender","recipient"
];

// fields for block-based queries (includes blockNumber and logIndex for proper ordering)
export const blockFields = [
  "id","timestamp","amount0","amount1","amountUSD",
  "sqrtPriceX96","tick","sender","recipient",
  "logIndex",
  "transaction { blockNumber }"
];
