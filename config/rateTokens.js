/**
 * Shared registry of yield-bearing tokens and their on-chain rate sources.
 * Used by both simulation (exchange rate collection) and production (detrending).
 */

/** Token registry (mainnet). All fetched via archive Multicall3. */
export const RATE_TOKENS = {
  wstETH: {
    address: '0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0',
    method: 'stEthPerToken',
    abi: ['function stEthPerToken() view returns (uint256)'],
    decimals: 18,
  },
  rETH: {
    address: '0xae78736Cd615f374D3085123A210448E74Fc6393',
    method: 'getExchangeRate',
    abi: ['function getExchangeRate() view returns (uint256)'],
    decimals: 18,
  },
  rsETH: {
    address: '0x03c68933f7a3F76875C0bc670a58e69294cDFD01',
    method: 'latestRoundData',
    abi: ['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)'],
    decimals: 18,
    answerIndex: 1,
  },
  osETH: {
    address: '0x2A261e60FB14586B474C208b1B7AC6D0f5000306',
    method: 'convertToAssets',
    abi: ['function convertToAssets(uint256) view returns (uint256)'],
    args: [BigInt('1000000000000000000')],
    decimals: 18,
  },
  sUSDe: {
    address: '0x9D39A5DE30e57443BfF2A8307A4256c8797A3497',
    method: 'convertToAssets',
    abi: ['function convertToAssets(uint256) view returns (uint256)'],
    args: [BigInt('1000000000000000000')],
    decimals: 18,
  },
  syrupUSDC: {
    address: '0x80ac24aA929eaF5013f6436cdA2a7ba190f5Cc0b',
    method: 'convertToAssets',
    abi: ['function convertToAssets(uint256) view returns (uint256)'],
    args: [BigInt('1000000')],
    decimals: 6,
  },
  LBTC: {
    address: '0xb415eAA355D8440ac7eCB602D3fb67ccC1f0bc81',
    method: 'latestRoundData',
    abi: ['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)'],
    decimals: 8,
    answerIndex: 1,
  },
};

/** Returns true if the symbol is a known yield-bearing token that requires detrending. */
export function isYieldToken(symbol) {
  return symbol in RATE_TOKENS;
}

/** Returns the config entry for a yield-bearing token, or null if not found. */
export function getRateTokenConfig(symbol) {
  return RATE_TOKENS[symbol] ?? null;
}
