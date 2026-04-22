export const ETH_SYMBOLS = new Set([
  'WETH', 'wstETH', 'cbETH', 'weETH', 'ezETH', 'rsETH', 'rETH', 'stETH', 'osETH',
]);

export const BTC_SYMBOLS = new Set(['WBTC', 'cbBTC', 'LBTC', 'tBTC']);

export const STABLECOIN_SYMBOLS = new Set([
  'USDC', 'USDT', 'USDe', 'sUSDe', 'USDS', 'DAI', 'FRAX', 'LUSD', 'GHO', 'crvUSD', 'sDAI',
  'PYUSD', 'RLUSD', 'USDtb', 'savUSD', 'syrupUSDC',
]);

export function getTokenCategory(symbol) {
  if (ETH_SYMBOLS.has(symbol)) return 'eth';
  if (BTC_SYMBOLS.has(symbol)) return 'btc';
  if (STABLECOIN_SYMBOLS.has(symbol)) return 'stablecoin';
  return null;
}

export function estimateUsdPrice(symbol, { ethPriceUsd, btcPriceUsd, detrendRate = 1.0 }) {
  const category = getTokenCategory(symbol);
  if (category === 'eth') return ethPriceUsd > 0 ? detrendRate * ethPriceUsd : null;
  if (category === 'btc') return btcPriceUsd > 0 ? detrendRate * btcPriceUsd : null;
  if (category === 'stablecoin') return detrendRate * 1.0;
  return null;
}
