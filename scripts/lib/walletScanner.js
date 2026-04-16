/**
 * Batch-scan wallet balances and lending protocol positions using Multicall3.
 *
 * One RPC call per chain for all wallets (plus a prefetch for Aave DataProvider).
 * Uses the same multicall helper and patterns as services/multicall.js and
 * scripts/check-balances.cjs.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { ethers } from 'ethers';
import { createMulticaller } from '../../services/multicall.js';
import { fetchChainlinkEthUsd } from '../../services/utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- Constants ----

const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MORPHO_BLUE = '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb';

const AAVE_ADDRESSES_PROVIDERS = {
  mainnet:  '0x2f39d218133AFaB8F2B819B1066c7E434Ad94E9e',
  base:     '0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D',
  arbitrum: '0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb',
};

// Hardcoded token lists per chain (symbol, address, decimals)
const TOKENS = {
  mainnet: [
    ['WETH',   '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', 18],
    ['wstETH', '0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0', 18],
    ['cbETH',  '0xBe9895146f7AF43049ca1c1AE358B0541Ea49704', 18],
    ['weETH',  '0xCd5fE23C85820F7B72D0926FC9b05b43E359b7ee', 18],
    ['ezETH',  '0xbf5495Efe5DB9ce00f80364C8B423567e58d2110', 18],
    ['rsETH',  '0xA1290d69c65A6Fe4DF752f95823fae25cB99e5A7', 18],
    ['rETH',   '0xae78736Cd615f374D3085123A210448E74Fc6393', 18],
    ['USDC',   '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 6],
    ['USDT',   '0xdAC17F958D2ee523a2206206994597C13D831ec7', 6],
    ['USDe',   '0x4c9EDD5852cd905f086C759E8383e09bff1E68B3', 18],
    ['sUSDe',  '0x9D39A5DE30e57443BfF2A8307A4256c8797A3497', 18],
    ['USDS',   '0xdC035D45d973E3EC169d2276DDab16f1e407384F', 18],
    ['WBTC',   '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', 8],
    ['cbBTC',  '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', 8],
    ['LBTC',   '0x8236a87084f8B84306f72007F36F2618A5634494', 8],
    ['PYUSD',    '0x6c3ea9036406852006290770BEdFcAbA0e23A0e8', 6],
    ['RLUSD',    '0x8292Bb45bf1Ee4d140127049757C2E0fF06317eD', 18],
    ['USDtb',    '0xC139190F447e929f090Edeb554D95AbB8b18aC1C', 18],
    ['savUSD',   '0xb8D89678E75a973E74698c976716308abB8a46A4', 18],
    ['syrupUSDC','0x80ac24aA929eaF5013f6436cdA2a7ba190f5Cc0b', 6],
    ['osETH',    '0xf1C9acDc66974dFB6dEcB12aA385b9cD01190E38', 18],
  ],
  base: [
    ['WETH',   '0x4200000000000000000000000000000000000006', 18],
    ['wstETH', '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452', 18],
    ['cbETH',  '0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22', 18],
    ['weETH',  '0x04C0599Ae5A44757c0af6F9eC3b93da8976c150A', 18],
    ['USDC',   '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 6],
    ['USDT',   '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2', 6],
    ['USDS',   '0x820C137fa70C8691f0e44Dc420a5e53c168921Dc', 18],
    ['cbBTC',  '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', 8],
    ['LBTC',   '0xecAc9C5F704e954931349Da37F60E39f515c11c1', 8],
  ],
  arbitrum: [
    ['WETH',   '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', 18],
    ['wstETH', '0x5979D7b546E38E414F7E9822514be443A4800529', 18],
    ['USDC',   '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 6],
    ['USDT',   '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', 6],
  ],
};

// ---- ABIs ----

const MC3_ABI = [
  'function getEthBalance(address addr) view returns (uint256 balance)',
];
const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
];
const AAVE_AP_ABI = [
  'function getPoolDataProvider() view returns (address)',
];
const AAVE_DP_ABI = [
  'function getAllReservesTokens() view returns (tuple(string symbol, address tokenAddress)[])',
  'function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebtBalance, uint256 currentVariableDebtBalance, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 stableBorrowRate, uint256 liquidityRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)',
];
const MORPHO_ABI = [
  'function position(bytes32 id, address user) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)',
  'function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)',
];

// Stablecoin symbols (always ~$1)
const STABLECOIN_SYMBOLS = new Set([
  'USDC', 'USDT', 'USDe', 'USDS', 'DAI', 'FRAX', 'LUSD', 'GHO', 'crvUSD', 'sDAI',
  'PYUSD', 'RLUSD', 'USDtb', 'savUSD', 'syrupUSDC',
]);

// BTC-denominated token symbols
const BTC_SYMBOLS = new Set(['WBTC', 'cbBTC', 'LBTC', 'tBTC']);

// ETH-denominated token symbols (including LSTs)
const ETH_SYMBOLS = new Set(['WETH', 'wstETH', 'cbETH', 'weETH', 'ezETH', 'rsETH', 'rETH', 'stETH', 'osETH']);

// ---- Morpho market loading ----

/**
 * Load known Morpho market IDs from the latest discovery snapshot.
 * @param {string} chain
 * @returns {Array<{marketId: string, collateral?: Object, loan?: Object}>}
 */
function loadMorphoMarkets(chain) {
  const rawDir = path.join(__dirname, '..', '..', 'discovery', 'snapshots', 'raw');
  try {
    const files = fs.readdirSync(rawDir)
      .filter(f => f.startsWith(`${chain}_morpho_`) && !f.includes('flash'))
      .sort()
      .reverse();
    if (files.length === 0) return [];
    const raw = JSON.parse(fs.readFileSync(path.join(rawDir, files[0])));
    return (Array.isArray(raw) ? raw : raw.markets || []).filter(m => m.marketId);
  } catch {
    return [];
  }
}

/**
 * Collect unique token addresses relevant to the provided pairs.
 * Returns a list of [symbol, address, decimals] tuples.
 *
 * @param {string} chain
 * @param {Array<{token0: string, token1: string}>} pairs
 * @returns {Array<[string, string, number]>}
 */
function collectRelevantTokens(chain, pairs) {
  const allTokens = TOKENS[chain] || [];
  if (!pairs || pairs.length === 0) return allTokens;

  const pairAddrs = new Set();
  for (const p of pairs) {
    pairAddrs.add(p.token0.toLowerCase());
    pairAddrs.add(p.token1.toLowerCase());
  }

  return allTokens.filter(([, addr]) => pairAddrs.has(addr.toLowerCase()));
}

/**
 * Filter Morpho markets to those referencing tokens in the provided pairs.
 *
 * @param {Array} morphoMarkets
 * @param {Array<{token0: string, token1: string}>} pairs
 * @returns {Array}
 */
function filterMorphoMarkets(morphoMarkets, pairs) {
  if (!pairs || pairs.length === 0) return morphoMarkets;

  const pairAddrs = new Set();
  for (const p of pairs) {
    pairAddrs.add(p.token0.toLowerCase());
    pairAddrs.add(p.token1.toLowerCase());
  }

  return morphoMarkets.filter(m => {
    const coll = (m.collateral?.address || m.collateralToken || '').toLowerCase();
    const loan = (m.loan?.address || m.loanToken || '').toLowerCase();
    return pairAddrs.has(coll) || pairAddrs.has(loan);
  });
}

/**
 * Rough USD price estimate per symbol, given an ETH/USD price.
 * BTC price approximated as ETH * 30 (order-of-magnitude; only for rough totals).
 *
 * @param {string} symbol
 * @param {number} ethPriceUsd
 * @returns {number} approximate USD per unit
 */
function approxUsdPrice(symbol, ethPriceUsd) {
  if (STABLECOIN_SYMBOLS.has(symbol)) return 1;
  if (ETH_SYMBOLS.has(symbol)) return ethPriceUsd || 0;
  if (BTC_SYMBOLS.has(symbol)) return (ethPriceUsd || 0) * 25;
  // Unknown token -- fall back to ETH price (most tokens on these chains are ETH-related)
  return ethPriceUsd || 0;
}

/**
 * Batch-scan wallet balances and lending protocol positions.
 *
 * @param {Object} opts
 * @param {string} opts.chain - 'mainnet', 'base', 'arbitrum'
 * @param {import('ethers').Provider} opts.provider
 * @param {Array<{index: number, address: string}>} opts.wallets - wallets to scan
 * @param {Array<{token0: string, token1: string}>} opts.pairs - unique token pairs from config
 * @returns {Promise<Map<string, WalletScanResult>>} address -> result
 */
export async function scanWallets({ chain, provider, wallets, pairs, ethPriceUsd: ethPriceUsdOpt }) {
  if (!wallets || wallets.length === 0) {
    return new Map();
  }

  const tokens = collectRelevantTokens(chain, pairs);
  const morphoMarketsAll = loadMorphoMarkets(chain);
  const morphoMarkets = filterMorphoMarkets(morphoMarketsAll, pairs);
  const aaveAP = AAVE_ADDRESSES_PROVIDERS[chain];

  // Build a known-decimals map for fast lookup
  const knownDecimals = new Map();
  for (const [, addr, dec] of tokens) {
    knownDecimals.set(addr.toLowerCase(), dec);
  }

  // ---- Prefetch: resolve Aave DataProvider ----

  let aaveDP = null;
  let aaveReserves = [];

  if (aaveAP) {
    const prefetch = createMulticaller(provider, { context: `WalletScanner:prefetch:${chain}` });
    prefetch.add('aaveDP', aaveAP, AAVE_AP_ABI, 'getPoolDataProvider');
    const pfResult = await prefetch.execute();
    aaveDP = pfResult.values.aaveDP || null;
  }

  // Fetch Aave reserve list so we can filter to relevant reserves
  if (aaveDP) {
    try {
      const reserveFetch = createMulticaller(provider, { context: `WalletScanner:reserves:${chain}` });
      reserveFetch.add('reserves', aaveDP, AAVE_DP_ABI, 'getAllReservesTokens');
      const rResult = await reserveFetch.execute();
      if (rResult.values.reserves) {
        const allReserves = rResult.values.reserves.map(r => ({
          symbol: r.symbol,
          address: r.tokenAddress,
        }));

        // Filter to reserves matching the pair tokens (if pairs provided)
        if (pairs && pairs.length > 0) {
          const pairAddrs = new Set();
          for (const p of pairs) {
            pairAddrs.add(p.token0.toLowerCase());
            pairAddrs.add(p.token1.toLowerCase());
          }
          aaveReserves = allReserves.filter(r => pairAddrs.has(r.address.toLowerCase()));
        } else {
          aaveReserves = allReserves;
        }
      }
    } catch {
      // DataProvider not available, proceed without Aave
    }
  }

  // ---- Main multicall: all wallets in one batch ----

  const mc = createMulticaller(provider, { context: `WalletScanner:main:${chain}` });

  for (const w of wallets) {
    const addr = w.address;

    // ETH balance
    mc.add(`${addr}:ethBalance`, MULTICALL3, MC3_ABI, 'getEthBalance', [addr]);

    // ERC20 balances for relevant tokens
    for (const [symbol, tokenAddr, decimals] of tokens) {
      mc.add(`${addr}:erc20:${symbol}`, tokenAddr, ERC20_ABI, 'balanceOf', [addr]);
    }

    // Aave positions
    if (aaveDP) {
      for (const reserve of aaveReserves) {
        mc.add(`${addr}:aave:${reserve.symbol}`, aaveDP, AAVE_DP_ABI, 'getUserReserveData', [reserve.address, addr]);
        // Fetch decimals for reserves not in our hardcoded list
        if (!knownDecimals.has(reserve.address.toLowerCase())) {
          mc.add(`${addr}:aaveDecimals:${reserve.symbol}`, reserve.address, ERC20_ABI, 'decimals');
        }
      }
    }

    // Morpho positions + market data
    for (const m of morphoMarkets) {
      mc.add(`${addr}:morphoPos:${m.marketId}`, MORPHO_BLUE, MORPHO_ABI, 'position', [m.marketId, addr]);
    }
  }

  // Market data is per-market, not per-wallet; add once
  for (const m of morphoMarkets) {
    mc.add(`morphoMkt:${m.marketId}`, MORPHO_BLUE, MORPHO_ABI, 'market', [m.marketId]);
  }

  // Fetch ETH/USD price for USD estimates (use provided value if available)
  const [mcResult, fetchedEthPrice] = await Promise.all([
    mc.execute(),
    ethPriceUsdOpt ? Promise.resolve(null) : fetchChainlinkEthUsd(provider, chain),
  ]);
  const ethPriceUsd = ethPriceUsdOpt || fetchedEthPrice;

  const { values } = mcResult;

  // ---- Pre-parse morpho market data (shared across wallets) ----

  const morphoMktData = new Map();
  for (const m of morphoMarkets) {
    const mkt = values[`morphoMkt:${m.marketId}`];
    if (mkt) {
      morphoMktData.set(m.marketId, mkt);
    }
  }

  // ---- Resolve per-reserve decimals (for Aave reserves not in hardcoded list) ----

  const aaveDecimalsMap = new Map();
  for (const reserve of aaveReserves) {
    const addrLower = reserve.address.toLowerCase();
    if (knownDecimals.has(addrLower)) {
      aaveDecimalsMap.set(addrLower, knownDecimals.get(addrLower));
    } else {
      // Check if any wallet's decimals call succeeded (only need one)
      for (const w of wallets) {
        const decVal = values[`${w.address}:aaveDecimals:${reserve.symbol}`];
        if (decVal != null) {
          aaveDecimalsMap.set(addrLower, Number(decVal));
          break;
        }
      }
    }
  }

  // ---- Decode per-wallet results ----

  const results = new Map();

  for (const w of wallets) {
    const addr = w.address;

    // ETH balance
    const ethBalRaw = values[`${addr}:ethBalance`] ?? 0n;
    const gasEth = Number(ethers.formatEther(ethBalRaw));

    // Token balances
    const tokenBalances = {};
    for (const [symbol, tokenAddr, decimals] of tokens) {
      const bal = values[`${addr}:erc20:${symbol}`];
      if (bal != null) {
        tokenBalances[symbol] = {
          balance: BigInt(bal),
          decimals,
          address: tokenAddr,
        };
      }
    }

    // Aave positions
    const aavePositions = [];
    for (const reserve of aaveReserves) {
      const data = values[`${addr}:aave:${reserve.symbol}`];
      if (!data) continue;

      // getUserReserveData returns a tuple: [currentATokenBalance, stableDebt, variableDebt, ...]
      const collateral = BigInt(data[0]);
      const variableDebt = BigInt(data[2]);
      if (collateral > 0n || variableDebt > 0n) {
        aavePositions.push({
          reserve: reserve.address,
          symbol: reserve.symbol,
          collateral,
          debt: variableDebt,
        });
      }
    }

    // Morpho positions
    const morphoPositions = [];
    for (const m of morphoMarkets) {
      const pos = values[`${addr}:morphoPos:${m.marketId}`];
      if (!pos) continue;

      const supplyShares = BigInt(pos[0]);
      const borrowShares = BigInt(pos[1]);
      const collateral = BigInt(pos[2]);
      const hasPosition = supplyShares > 0n || borrowShares > 0n || collateral > 0n;
      if (!hasPosition) continue;

      morphoPositions.push({
        marketId: m.marketId,
        collateral,
        borrowShares,
        supplyShares,
        collSymbol: m.collateral?.symbol,
        collDecimals: m.collateral?.decimals ?? 18,
        loanSymbol: m.loan?.symbol,
        loanDecimals: m.loan?.decimals ?? 18,
      });
    }

    // Detect isLeveraged
    const isLeveraged = detectLeveraged(aavePositions, morphoPositions, morphoMktData, pairs);

    // USD estimate
    const totalUsdEstimate = estimateUsd({
      gasEth,
      tokenBalances,
      aavePositions,
      morphoPositions,
      morphoMktData,
      aaveDecimalsMap,
      knownDecimals,
      ethPriceUsd: ethPriceUsd || 0,
    });

    results.set(addr.toLowerCase(), {
      address: addr,
      gasEth,
      tokenBalances,
      aavePositions,
      morphoPositions,
      isLeveraged,
      totalUsdEstimate,
    });
  }

  return results;
}

/**
 * Detect if a wallet has a leveraged position.
 * For Aave: collateral on one token AND debt on another (complementary tokens within a pair).
 * For Morpho: collateral > 0 AND borrowShares > 0 on any market.
 *
 * @param {Array} aavePositions
 * @param {Array} morphoPositions
 * @param {Map} morphoMktData
 * @param {Array<{token0: string, token1: string}>} pairs
 * @returns {boolean}
 */
function detectLeveraged(aavePositions, morphoPositions, morphoMktData, pairs) {
  // Morpho: straightforward -- collateral + borrow on same market
  for (const pos of morphoPositions) {
    if (pos.collateral > 0n && pos.borrowShares > 0n) {
      return true;
    }
  }

  // Aave: check if any pair has collateral on one side and debt on the other
  if (aavePositions.length >= 2) {
    const collateralAddrs = new Set();
    const debtAddrs = new Set();
    for (const pos of aavePositions) {
      if (pos.collateral > 0n) collateralAddrs.add(pos.reserve.toLowerCase());
      if (pos.debt > 0n) debtAddrs.add(pos.reserve.toLowerCase());
    }

    if (pairs && pairs.length > 0) {
      for (const p of pairs) {
        const t0 = p.token0.toLowerCase();
        const t1 = p.token1.toLowerCase();
        if ((collateralAddrs.has(t0) && debtAddrs.has(t1)) ||
            (collateralAddrs.has(t1) && debtAddrs.has(t0))) {
          return true;
        }
      }
    } else {
      // No pairs specified -- any collateral+debt combo counts
      if (collateralAddrs.size > 0 && debtAddrs.size > 0) {
        // Check they are on different tokens
        for (const c of collateralAddrs) {
          for (const d of debtAddrs) {
            if (c !== d) return true;
          }
        }
      }
    }
  }

  return false;
}

/**
 * Rough USD estimate of all holdings.
 *
 * @param {Object} opts
 * @returns {number}
 */
function estimateUsd({
  gasEth,
  tokenBalances,
  aavePositions,
  morphoPositions,
  morphoMktData,
  aaveDecimalsMap,
  knownDecimals,
  ethPriceUsd,
}) {
  let total = 0;

  // Native ETH
  total += gasEth * ethPriceUsd;

  // ERC20 balances
  for (const [symbol, info] of Object.entries(tokenBalances)) {
    if (info.balance <= 0n) continue;
    const amount = Number(ethers.formatUnits(info.balance, info.decimals));
    total += amount * approxUsdPrice(symbol, ethPriceUsd);
  }

  // Aave: net = collateral - debt
  for (const pos of aavePositions) {
    const decimals = knownDecimals.get(pos.reserve.toLowerCase())
      ?? aaveDecimalsMap.get(pos.reserve.toLowerCase())
      ?? 18;
    const collAmt = Number(ethers.formatUnits(pos.collateral, decimals));
    const debtAmt = Number(ethers.formatUnits(pos.debt, decimals));
    const net = collAmt - debtAmt;
    total += net * approxUsdPrice(pos.symbol, ethPriceUsd);
  }

  // Morpho: collateral net of borrow
  for (const pos of morphoPositions) {
    const collAmt = Number(ethers.formatUnits(pos.collateral, pos.collDecimals));
    total += collAmt * approxUsdPrice(pos.collSymbol || '', ethPriceUsd);

    // Convert borrowShares to assets
    const mkt = morphoMktData.get(pos.marketId);
    if (mkt && pos.borrowShares > 0n) {
      const totalBorrowShares = BigInt(mkt[3]);
      const totalBorrowAssets = BigInt(mkt[2]);
      if (totalBorrowShares > 0n) {
        const borrowAssets = (pos.borrowShares * totalBorrowAssets) / totalBorrowShares;
        const borrowAmt = Number(ethers.formatUnits(borrowAssets, pos.loanDecimals));
        total -= borrowAmt * approxUsdPrice(pos.loanSymbol || '', ethPriceUsd);
      }
    }

    // Supply shares (earning)
    if (mkt && pos.supplyShares > 0n) {
      const totalSupplyShares = BigInt(mkt[1]);
      const totalSupplyAssets = BigInt(mkt[0]);
      if (totalSupplyShares > 0n) {
        const supplyAssets = (pos.supplyShares * totalSupplyAssets) / totalSupplyShares;
        const supplyAmt = Number(ethers.formatUnits(supplyAssets, pos.loanDecimals));
        total += supplyAmt * approxUsdPrice(pos.loanSymbol || '', ethPriceUsd);
      }
    }
  }

  return total;
}
