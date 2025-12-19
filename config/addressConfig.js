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
  },
  arbitrum: {
    weth: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
    wsteth: "0x5979D7b546E38E414F7E9822514be443A4800529",
    usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", // Native USDC

    aave: {
      poolProxy: "0x794a61358D6845594F94dc1DB02A252b5b4814aD"
    }
  }
}

// univ3 base usdt usdc 0xD56da2B74bA826f19015E6B7Dd9Dae1903E85DA1
// univ3 base weth wsteth 0x20E068D76f9E90b90604500B84c7e19dCB923e7e