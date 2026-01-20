// Chain ID mappings
export const chainId = {
  ethereum: 1,
  arbitrum: 42161,
  optimism: 10,
  base: 8453,
  polygon: 137,
  avax: 43114,
  bsc: 56,
  fantom: 250,
  zksync: 324,
  linea: 59144,
  scroll: 534352,
  sonic: 146,
  unichain: 130
};

// Average block time in milliseconds per chain
export const avgBlockTimeMs = {
  [chainId.ethereum]: 12000,
  [chainId.arbitrum]: 250,
  [chainId.optimism]: 2000,
  [chainId.base]: 2000,
  [chainId.polygon]: 2000,
  [chainId.avax]: 2000,
  [chainId.bsc]: 3000,
  [chainId.fantom]: 1000,
  [chainId.zksync]: 1000,
  [chainId.linea]: 2000,
  [chainId.scroll]: 3000,
  [chainId.sonic]: 1000,
  [chainId.unichain]: 1000,
};

// Default block time for unknown chains
export const DEFAULT_BLOCK_TIME_MS = 2000;
