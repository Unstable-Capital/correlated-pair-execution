// Historical data fetch parameters
export const fetchParams = {
  first: 1000, // batch size
  threads: 16
};

// Fields to fetch from the Graph (for timestamp-based queries)
export const fields = [
  "id","timestamp","amount0","amount1","amountUSD",
  "sqrtPriceX96","tick","sender","recipient"
];

// Fields for block-based queries (includes blockNumber and logIndex for proper ordering)
export const blockFields = [
  "id","timestamp","amount0","amount1","amountUSD",
  "sqrtPriceX96","tick","sender","recipient",
  "logIndex",
  "transaction { blockNumber }"
];
