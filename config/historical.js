// Fields for block-based queries (includes blockNumber and logIndex for proper ordering)
export const blockFields = [
  "id","timestamp","amount0","amount1","amountUSD",
  "sqrtPriceX96","tick","sender","recipient",
  "logIndex",
  "transaction { blockNumber }"
];