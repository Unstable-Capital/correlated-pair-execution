/**
 * Shared registry of yield-bearing tokens and their on-chain rate sources.
 * Used by both simulation (exchange rate collection) and production (detrending).
 *
 * Per-chain entries: some tokens have different contracts or methods on different chains.
 * e.g., cbETH uses `exchangeRate()` on mainnet but Chainlink oracle on Base.
 *
 * Fields:
 *   rateSource   — contract to call for the exchange rate (may be the token itself or an oracle)
 *   tokenAddress — the actual ERC20 token address (only needed when rateSource is an oracle, not the token)
 *   method       — view function to call
 *   abi          — ABI for the method
 *   decimals     — decimals of the returned rate value
 *   args         — optional call arguments (e.g., for convertToAssets)
 *   answerIndex  — optional tuple index for Chainlink latestRoundData
 */

/**
 * Token registry. Keyed by symbol, each entry maps chain → rate source config.
 */
export const RATE_TOKENS = {
  wstETH: {
    // REDEMPTION RATE. stEthPerToken() = stETH.getPooledEthByShares(1e18) = totalPooledEther/totalShares.
    // Pure on-chain accounting from Lido. Monotonically increasing. Updated daily at ~12:00 UTC (oracle report).
    // Base: Chainlink "wstETH-stETH Exchange Rate" feed relays the exact mainnet value (identical at wei level).
    mainnet: {
      rateSource: '0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0',
      method: 'stEthPerToken',
      abi: ['function stEthPerToken() view returns (uint256)'],
      decimals: 18,
    },
    base: {
      // Chainlink exchange rate feed — relays mainnet redemption rate. NOT a market price feed.
      // Base wstETH is a bridged ERC20 without stEthPerToken().
      rateSource: '0xB88BAc61a4Ca37C43a3725912B1f472c9A5bc061',
      tokenAddress: '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452',
      method: 'latestRoundData',
      abi: ['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)'],
      decimals: 18,
      answerIndex: 1,
    },
  },
  rETH: {
    // REDEMPTION RATE. getExchangeRate() = getEthValue(1e18) = totalETHBalance / rethSupply.
    // Pure on-chain accounting from Rocket Pool. Monotonically increasing. Updated daily (oDAO submitBalances).
    mainnet: {
      rateSource: '0xae78736Cd615f374D3085123A210448E74Fc6393',
      method: 'getExchangeRate',
      abi: ['function getExchangeRate() view returns (uint256)'],
      decimals: 18,
    },
  },
  rsETH: {
    // ⚠ MARKET PRICE (NOT redemption rate). Chainlink feed aggregates DEX spot prices.
    // Can deviate from Kelp DAO's internal rate during depegs. Kelp's LRTOracle.getRSETHPrice()
    // gives the true redemption rate but reverts as of March 2026.
    // TODO: Find a reliable rsETH redemption rate source. Pending further study.
    mainnet: {
      rateSource: '0x03c68933f7a3F76875C0bc670a58e69294cDFD01',
      tokenAddress: '0xA1290d69c65A6Fe4DF752f95823fae25cB99e5A7',
      method: 'latestRoundData',
      abi: ['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)'],
      decimals: 18,
      answerIndex: 1,
    },
  },
  osETH: {
    // REDEMPTION RATE (ERC-4626). convertToAssets(1e18) returns underlying ETH per 1 osETH.
    // On-chain accounting from StakeWise V3 OsTokenVaultController. Monotonically increasing.
    mainnet: {
      rateSource: '0x2A261e60FB14586B474C208b1B7AC6D0f5000306',
      method: 'convertToAssets',
      abi: ['function convertToAssets(uint256) view returns (uint256)'],
      args: [BigInt('1000000000000000000')],
      decimals: 18,
    },
  },
  weETH: {
    // REDEMPTION RATE. getRate() = amountForShare(1e18) = totalPooledEther / totalShares.
    // Pure on-chain accounting from EtherFi LiquidityPool. Monotonically increasing.
    // Updates every ~8.5h on mainnet (MembershipManager.rebase). Base: Chainlink relay (~24h heartbeat).
    mainnet: {
      rateSource: '0xCd5fE23C85820F7B72D0926FC9b05b43E359b7ee',
      method: 'getRate',
      abi: ['function getRate() view returns (uint256)'],
      decimals: 18,
    },
    base: {
      rateSource: '0x35e9D7001819Ea3B39Da906aE6b06A62cfe2c181',
      tokenAddress: '0x04C0599Ae5A44757c0af6F9eC3b93da8976c150A',
      method: 'latestRoundData',
      abi: ['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)'],
      decimals: 18,
      answerIndex: 1,
    },
  },
  cbETH: {
    // REDEMPTION RATE. exchangeRate() returns ETH per cbETH from Coinbase internal accounting.
    // Base: Chainlink "cbETH-ETH Exchange Rate" feed relays the mainnet redemption rate.
    mainnet: {
      rateSource: '0xBe9895146f7AF43049ca1c1AE358B0541Ea49704',
      method: 'exchangeRate',
      abi: ['function exchangeRate() view returns (uint256)'],
      decimals: 18,
    },
    base: {
      // Chainlink exchange rate feed — relays mainnet redemption rate. NOT a market price feed.
      rateSource: '0x868a501e68F3D1E89CfC0D22F6b22E8dabce5F04',
      tokenAddress: '0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22',
      method: 'latestRoundData',
      abi: ['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)'],
      decimals: 18,
      answerIndex: 1,
    },
  },
  sUSDe: {
    // REDEMPTION RATE (ERC-4626). convertToAssets(1e18) returns underlying USDe per 1 sUSDe.
    // On-chain accounting from Ethena. Step-function updates every ~8 hours (RewardsReceived events).
    mainnet: {
      rateSource: '0x9D39A5DE30e57443BfF2A8307A4256c8797A3497',
      method: 'convertToAssets',
      abi: ['function convertToAssets(uint256) view returns (uint256)'],
      args: [BigInt('1000000000000000000')],
      decimals: 18,
    },
  },
  syrupUSDC: {
    // REDEMPTION RATE (ERC-4626). convertToAssets(1e6) returns underlying USDC per 1 syrupUSDC.
    // On-chain accounting from Maple Finance. Continuous linear accrual via issuanceRate.
    // Base: bridged CCIP ERC677 — no vault methods. Uses mainnet rate via sourceChain override.
    mainnet: {
      rateSource: '0x80ac24aA929eaF5013f6436cdA2a7ba190f5Cc0b',
      method: 'convertToAssets',
      abi: ['function convertToAssets(uint256) view returns (uint256)'],
      args: [BigInt('1000000')],
      decimals: 6,
    },
    base: {
      rateSource: '0x80ac24aA929eaF5013f6436cdA2a7ba190f5Cc0b',
      tokenAddress: '0x660975730059246a68521a3e2fbd4740173100f5',
      method: 'convertToAssets',
      abi: ['function convertToAssets(uint256) view returns (uint256)'],
      args: [BigInt('1000000')],
      decimals: 6,
      sourceChain: 'mainnet',
    },
  },
  savUSD: {
    // REDEMPTION RATE. Chainlink "SAVUSD / AVUSD Exchange Rate" relays the Avalanche
    // StakedAvUSDV2 vault rate (fork of Ethena's StakedUSDeV2). avUSD ≈ USDC (1:1 redeemable).
    // Ethereum savUSD is a bridged CCIP ERC-20 — no vault methods on-chain.
    mainnet: {
      rateSource: '0x9fBb7D07ae32B3F75c2a5805C2153243A2532589',
      tokenAddress: '0xb8D89678E75a973E74698c976716308abB8a46A4',
      method: 'latestRoundData',
      abi: ['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)'],
      decimals: 18,
      answerIndex: 1,
    },
  },
  LBTC: {
    // REDEMPTION RATE. StakedLBTCOracle getRate() = BTC per LBTC (consortium-attested).
    // Same contract address on mainnet and Base. ~0.5-1% APY from Babylon staking.
    mainnet: {
      rateSource: '0x1De9fcfeDF3E51266c188ee422fbA1c7860DA0eF',
      tokenAddress: '0x8236a87084f8B84306f72007F36F2618A5634494',
      method: 'getRate',
      abi: ['function getRate() view returns (uint256)'],
      decimals: 18,
    },
    base: {
      rateSource: '0x1De9fcfeDF3E51266c188ee422fbA1c7860DA0eF',
      tokenAddress: '0xecAc9C5F704e954931349Da37F60E39f515c11c1',
      method: 'getRate',
      abi: ['function getRate() view returns (uint256)'],
      decimals: 18,
    },
  },
};

/** Returns true if the symbol is a known yield-bearing token (chain-agnostic). */
export function isYieldToken(symbol) {
  return symbol in RATE_TOKENS;
}

/**
 * Returns the chain-specific config for a yield-bearing token, or null.
 * @param {string} symbol
 * @param {string} [chain='mainnet']
 * @returns {{ rateSource: string, tokenAddress?: string, method: string, abi: string[], decimals: number, args?: bigint[], answerIndex?: number } | null}
 */
export function getRateTokenConfig(symbol, chain = 'mainnet') {
  const entry = RATE_TOKENS[symbol];
  if (!entry) return null;
  return entry[chain] ?? null;
}

/**
 * Returns the actual ERC20 token address for a yield-bearing token on a given chain.
 * Uses `tokenAddress` if set (for oracle-based entries), otherwise `address` (token is its own rate source).
 * @param {string} symbol
 * @param {string} [chain='mainnet']
 * @returns {string|null}
 */
export function getYieldTokenAddress(symbol, chain = 'mainnet') {
  const cfg = getRateTokenConfig(symbol, chain);
  if (!cfg) return null;
  return cfg.tokenAddress ?? cfg.rateSource;
}
