// Contract addresses by chain
export const address = {
  base: {
    wsteth: '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452',
    weth: '0x4200000000000000000000000000000000000006',
    cbeth: "0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22",
    weeth: "0x04C0599Ae5A44757c0af6F9eC3b93da8976c150A",

    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    usdt: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", // bridged USDT
    usds: "0x820C137fa70C8691f0e44Dc420a5e53c168921Dc",

    cbbtc: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf",

    aave: {
      poolProxy: "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5"
    }
  },
  mainnet: {
    weth: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
    wsteth: "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0",
    cbeth: "0xBe9895146f7AF43049ca1c1AE358B0541Ea49704",
    ezeth: "0xbf5495Efe5DB9ce00f80364C8B423567e58d2110",
    rseth: "0xA1290d69c65A6Fe4DF752f95823fae25cB99e5A7",
    weeth: "0xCd5fE23C85820F7B72D0926FC9b05b43E359b7ee",

    usdc: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", // 6 decimals
    usdt: "0xdAC17F958D2ee523a2206206994597C13D831ec7", // 6 decimals
    usde: "0x4c9EDD5852cd905f086C759E8383e09bff1E68B3", // 18 decimals
    usds: "0xdC035D45d973E3EC169d2276DDab16f1e407384F", // 18 decimals

    wbtc: "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599", // 8 decimals
    cbbtc: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", // 8 decimals
    lbtc: "0x8236a87084f8B84306f72007F36F2618A5634494", // 8 decimals, borrow disabled on AAVE
    tbbtc: "0x18084fbA666a33d37592fA2633fD49a74DD93a88", // 18 decimals

    aave: {
      poolProxy: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2"
    }
  },
  arbitrum: {
    weth: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
    wsteth: "0x5979D7b546E38E414F7E9822514be443A4800529",
    usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", // Native USDC

    aave: {
      poolProxy: "0x794a61358D6845594F94dc1DB02A252b5b4814aD"
    }
  }
};

// Chainlink ETH/USD Price Feed addresses
// Used by: morphoLendingProvider (USD conversion for position display),
//          aggregator quote ranking (net-of-gas comparison)
// NOT used for execution — Aave/Morpho on-chain oracles handle that.
export const chainlinkEthUsdFeed = {
  ethereum: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419',
  mainnet: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419',
  arbitrum: '0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612',
  optimism: '0x13e3Ee699D1909E989722E753853AE30b17e08c5',
  base: '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70',
  polygon: '0xAB594600376Ec9fD91F8e885dADF0CE036862dE0',
  avax: '0x0A77230d17318075983913bC2145DB16C7366156',
  bsc: '0x0567F2323251f0Aab15c8dFb1967E4e8A7D42aeE',
};

export const chainlinkBtcUsdFeed = {
  ethereum: '0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c',
  mainnet: '0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c',
  arbitrum: '0x6ce185860a4963106506C203335A2910413708e9',
  base: '0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D',
};

// Chainlink-compatible asset price feeds for Morpho earning vault USD display.
// Used by: morphoEarningProvider (position USD value display ONLY)
// NOT used for execution — earning vaults are passive, no LTV/leverage decisions.
// Price = feed1 * feed2 (if feed2 exists, else just feed1)
// Token addresses are lowercase for lookup.
// Chainlink feed decimals: USD feeds are 8, cross-asset ratio feeds are 18
export const chainlinkAssetFeeds = {
  base: {
    // WETH: ETH/USD direct (8 dec)
    '0x4200000000000000000000000000000000000006': {
      feed1: '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70', decimals1: 8,
    },
    // wstETH: wstETH/ETH (18 dec) * ETH/USD (8 dec)
    '0xc1cba3fcea344f92d9239c08c0568f6f2f0ee452': {
      feed1: '0xB88BAc61a4Ca37C43a3725912B1f472c9A5bc061', decimals1: 18,
      feed2: '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70', decimals2: 8,
    },
    // cbETH: cbETH/ETH (18 dec) * ETH/USD (8 dec)
    '0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22': {
      feed1: '0xd7818272B9e248357d13057AAb0B417aF31E817d', decimals1: 18,
      feed2: '0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70', decimals2: 8,
    },
    // USDC: USDC/USD direct (8 dec)
    '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': {
      feed1: '0x7e860098F58bBFC8648a4311b374B1D669a2bc6B', decimals1: 8,
    },
    // cbBTC: BTC/USD direct (8 dec)
    '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf': {
      feed1: '0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D', decimals1: 8,
    },
    // LBTC: BTC/USD direct (8 dec)
    '0xecac9c5f704e954931349da37f60e39f515c11c1': {
      feed1: '0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D', decimals1: 8,
    },
  },
  mainnet: {
    // WETH: ETH/USD direct (8 dec)
    '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': {
      feed1: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419', decimals1: 8,
    },
    // wstETH: wstETH/ETH (18 dec) * ETH/USD (8 dec)
    '0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0': {
      feed1: '0x4F67e4d9BD67eFa28236013288737D39AeF48e79', decimals1: 18,
      feed2: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419', decimals2: 8,
    },
    // USDC: USDC/USD direct (8 dec)
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': {
      feed1: '0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6', decimals1: 8,
    },
    // WBTC: BTC/USD direct (8 dec)
    '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599': {
      feed1: '0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c', decimals1: 8,
    },
    // LBTC: BTC/USD direct (8 dec)
    '0x8236a87084f8b84306f72007f36f2618a5634494': {
      feed1: '0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c', decimals1: 8,
    },
  },
  arbitrum: {
    // WETH: ETH/USD direct (8 dec)
    '0x82af49447d8a07e3bd95bd0d56f35241523fbab1': {
      feed1: '0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612', decimals1: 8,
    },
    // wstETH: wstETH/ETH (18 dec) * ETH/USD (8 dec)
    '0x5979d7b546e38e414f7e9822514be443a4800529': {
      feed1: '0xB1552C5e96B312d0Bf8b554186F846C40614a540', decimals1: 18,
      feed2: '0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612', decimals2: 8,
    },
    // USDC: USDC/USD direct (8 dec)
    '0xaf88d065e77c8cc2239327c5edb3a432268e5831': {
      feed1: '0x50834F3163758fcC1Df9973b6e91f0F0F0434aD3', decimals1: 8,
    },
  },
};

// Known wstETH addresses per chain (lowercase for comparison)
export const wstethAddresses = {
  base: address.base.wsteth.toLowerCase(),
  mainnet: address.mainnet.wsteth.toLowerCase(),
  ethereum: address.mainnet.wsteth.toLowerCase(),
  arbitrum: address.arbitrum.wsteth.toLowerCase(),
};

