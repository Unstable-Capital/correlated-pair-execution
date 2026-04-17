#!/usr/bin/env node
/**
 * Check wallet token balances and lending protocol positions.
 *
 * Uses 2 Multicall3 aggregate3 calls per chain:
 *   1. Fetch Aave getAllReservesTokens() to get full token list
 *   2. Batch all balance + position queries
 *
 * RPC cost: 2 calls × 26 CU = 52 CU per chain (vs 500+ individual calls)
 *
 * Usage:
 *   node scripts/check-balances.cjs --wallet-index 2
 *   node scripts/check-balances.cjs --wallet-index 2 --chain base
 *   node scripts/check-balances.cjs --wallet-index 0 --chain mainnet,base
 */

'use strict';

const { parseArgs } = require('node:util');
const { ethers } = require('ethers');
const fs = require('fs');
const path = require('path');

require('dotenv').config();

// ─── CLI ──────────────────────────────────────────────────────

const { values: args } = parseArgs({
  options: {
    'wallet-index': { type: 'string' },
    chain: { type: 'string', default: 'all' },
  },
  strict: true,
});

const walletIndex = parseInt(args['wallet-index'], 10);
if (isNaN(walletIndex)) {
  console.error('Usage: node scripts/check-balances.cjs --wallet-index <N> [--chain <mainnet|base|arbitrum|all>]');
  process.exit(1);
}

const wallets = JSON.parse(process.env.WALLETS_JSON);
if (walletIndex >= wallets.length) {
  console.error(`Wallet index ${walletIndex} out of range (${wallets.length} wallets available)`);
  process.exit(1);
}

const wallet = wallets[walletIndex];
const walletAddress = wallet.pk || new ethers.Wallet(wallet.sk).address;

const ALL_CHAINS = ['mainnet', 'base', 'arbitrum'];
const chains = args.chain === 'all' ? ALL_CHAINS : args.chain.split(',');

// ─── Constants ────────────────────────────────────────────────

const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MORPHO_BLUE = '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb';

const RPC_URLS = {
  mainnet: process.env.RPC_URL_MAINNET,
  base: process.env.RPC_URL_BASE,
  arbitrum: process.env.RPC_URL_ARBITRUM,
};

// Tokens to check wallet balances for (ERC20 balanceOf)
const TOKENS = {
  mainnet: [
    ['WETH',   '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', 18],
    ['wstETH', '0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0', 18],
    ['cbETH',  '0xBe9895146f7AF43049ca1c1AE358B0541Ea49704', 18],
    ['weETH',  '0xCd5fE23C85820F7B72D0926FC9b05b43E359b7ee', 18],
    ['ezETH',  '0xbf5495Efe5DB9ce00f80364C8B423567e58d2110', 18],
    ['rsETH',  '0xA1290d69c65A6Fe4DF752f95823fae25cB99e5A7', 18],
    ['USDC',   '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 6],
    ['USDT',   '0xdAC17F958D2ee523a2206206994597C13D831ec7', 6],
    ['USDe',   '0x4c9EDD5852cd905f086C759E8383e09bff1E68B3', 18],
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
    ['rETH',     '0xae78736Cd615f374D3085123A210448E74Fc6393', 18],
    ['sUSDe',    '0x9D39A5DE30e57443BfF2A8307A4256c8797A3497', 18],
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
  ],
  arbitrum: [
    ['WETH',   '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', 18],
    ['wstETH', '0x5979D7b546E38E414F7E9822514be443A4800529', 18],
    ['USDC',   '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 6],
    ['USDT',   '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', 6],
  ],
};

// Aave V3 AddressesProvider — used to dynamically resolve DataProvider
const AAVE_ADDRESSES_PROVIDERS = {
  mainnet:  '0x2f39d218133AFaB8F2B819B1066c7E434Ad94E9e',
  base:     '0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D',
  arbitrum: '0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb',
};

// ─── ABIs ─────────────────────────────────────────────────────

const MC3_ABI = [
  'function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) view returns (tuple(bool success, bytes returnData)[])',
  'function getEthBalance(address addr) view returns (uint256 balance)',
  'function getBlockNumber() view returns (uint256 blockNumber)',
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

const COMET_ABI = [
  'function userCollateral(address account, address asset) view returns (uint128 balance, uint128 _reserved)',
  'function borrowBalanceOf(address account) view returns (uint256)',
];

const EVAULT_ABI = [
  'function balanceOf(address account) view returns (uint256)',
  'function debtOf(address account) view returns (uint256)',
  'function convertToAssets(uint256 shares) view returns (uint256)',
];

const FLUID_POSITIONS_RESOLVER_ABI = [
  'function getAllVaultPositions(address vault_) view returns (tuple(uint256 nftId, address owner, uint256 supply, uint256 borrow)[])',
];

const FLUID_POSITIONS_RESOLVER_ADDRESS = '0xaA21a86030EAa16546A759d2d10fd3bF9D053Bc7';

const mc3Iface = new ethers.Interface(MC3_ABI);
const erc20Iface = new ethers.Interface(ERC20_ABI);
const aaveApIface = new ethers.Interface(AAVE_AP_ABI);
const aaveDpIface = new ethers.Interface(AAVE_DP_ABI);
const morphoIface = new ethers.Interface(MORPHO_ABI);
const cometIface = new ethers.Interface(COMET_ABI);
const evaultIface = new ethers.Interface(EVAULT_ABI);
const fluidPosIface = new ethers.Interface(FLUID_POSITIONS_RESOLVER_ABI);

// ─── Morpho market loading ────────────────────────────────────

function loadMorphoMarkets(chain) {
  const rawDir = path.join(__dirname, '..', 'discovery', 'snapshots', 'raw');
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

// ─── CompoundV3 / Euler / Fluid discovery loading ────────────

function loadCompoundV3Comets(chain) {
  const rawDir = path.join(__dirname, '..', 'discovery', 'snapshots', 'raw');
  try {
    const files = fs.readdirSync(rawDir)
      .filter(f => f.startsWith(`${chain}_compound-v3_`))
      .sort()
      .reverse();
    if (files.length === 0) return [];
    const raw = JSON.parse(fs.readFileSync(path.join(rawDir, files[0])));
    const markets = (Array.isArray(raw) ? raw : raw.markets || []).filter(m => m.collateral && m.collateral.address);
    const cometMap = new Map();
    for (const m of markets) {
      const addr = m.raw.cometAddress;
      if (!cometMap.has(addr)) {
        cometMap.set(addr, {
          cometAddress: addr,
          baseToken: { address: m.loan.address, symbol: m.loan.symbol, decimals: m.loan.decimals },
          collaterals: [],
        });
      }
      cometMap.get(addr).collaterals.push({
        address: m.collateral.address,
        symbol: m.collateral.symbol,
        decimals: m.collateral.decimals,
      });
    }
    return Array.from(cometMap.values());
  } catch {
    return [];
  }
}

function loadEulerVaults(chain) {
  const rawDir = path.join(__dirname, '..', 'discovery', 'snapshots', 'raw');
  try {
    const files = fs.readdirSync(rawDir)
      .filter(f => f.startsWith(`${chain}_euler_`))
      .sort()
      .reverse();
    if (files.length === 0) return [];
    const raw = JSON.parse(fs.readFileSync(path.join(rawDir, files[0])));
    return (Array.isArray(raw) ? raw : raw.markets || [])
      .filter(m => m.raw && m.raw.borrowVault && m.raw.collateralVault)
      .map(m => ({
        borrowVault: m.raw.borrowVault,
        collateralVault: m.raw.collateralVault,
        collateral: { address: m.collateral.address, symbol: m.collateral.symbol, decimals: m.collateral.decimals },
        loan: { address: m.loan.address, symbol: m.loan.symbol, decimals: m.loan.decimals },
        ltv: m.ltv || 0,
      }));
  } catch {
    return [];
  }
}

const MAX_EULER_VAULTS_PER_PAIR = 5;

function filterEulerVaultsByTokens(vaults, chain) {
  const tokenAddrs = new Set((TOKENS[chain] || []).map(function(t) { return t[1].toLowerCase(); }));

  // Require BOTH collateral and loan to be known tokens, then cap per pair
  const byPair = new Map();
  for (const v of vaults) {
    const c = v.collateral.address.toLowerCase();
    const l = v.loan.address.toLowerCase();
    if (!tokenAddrs.has(c) || !tokenAddrs.has(l)) continue;
    const key = [c, l].sort().join(':');
    if (!byPair.has(key)) byPair.set(key, []);
    byPair.get(key).push(v);
  }

  const result = [];
  for (const group of byPair.values()) {
    group.sort(function(a, b) { return (b.ltv || 0) - (a.ltv || 0); });
    result.push(...group.slice(0, MAX_EULER_VAULTS_PER_PAIR));
  }
  return result;
}

function loadFluidVaults(chain) {
  const rawDir = path.join(__dirname, '..', 'discovery', 'snapshots', 'raw');
  const meta = new Map();
  try {
    const files = fs.readdirSync(rawDir)
      .filter(f => f.startsWith(`${chain}_fluid_`) && !f.includes('dex'))
      .sort()
      .reverse();
    if (files.length === 0) return meta;
    const raw = JSON.parse(fs.readFileSync(path.join(rawDir, files[0])));
    const markets = (Array.isArray(raw) ? raw : raw.markets || []);
    for (const m of markets) {
      if (!m.raw || !m.raw.vaultAddress) continue;
      meta.set(m.raw.vaultAddress.toLowerCase(), {
        collateral: { address: m.collateral.address, symbol: m.collateral.symbol, decimals: m.collateral.decimals },
        loan: { address: m.loan.address, symbol: m.loan.symbol, decimals: m.loan.decimals },
        vaultId: m.raw.vaultId,
      });
    }
  } catch {
    // No snapshot available
  }
  return meta;
}

// ─── Main ─────────────────────────────────────────────────────

function fmt(value, decimals) {
  const s = ethers.formatUnits(value, decimals);
  const [int, dec] = s.split('.');
  const maxDec = Math.min(dec?.length ?? 0, decimals <= 8 ? decimals : 6);
  const trimmed = (dec || '').slice(0, maxDec).replace(/0+$/, '').padEnd(2, '0');
  const intFormatted = parseInt(int).toLocaleString();
  return `${intFormatted}.${trimmed}`;
}

async function checkChain(chain) {
  const rpcUrl = RPC_URLS[chain];
  if (!rpcUrl) {
    console.log(`\n  ${chain}: no RPC URL configured (RPC_URL_${chain.toUpperCase()})\n`);
    return { rpcCalls: 0, subCalls: 0 };
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const tokens = TOKENS[chain] || [];
  const morphoMarkets = loadMorphoMarkets(chain);
  const compoundV3Comets = loadCompoundV3Comets(chain);
  const eulerVaults = filterEulerVaultsByTokens(loadEulerVaults(chain), chain);
  const fluidVaultMeta = loadFluidVaults(chain);
  const aaveAP = AAVE_ADDRESSES_PROVIDERS[chain];

  const mc3 = new ethers.Contract(MULTICALL3, mc3Iface, provider);

  // ── Multicall 1: Resolve Aave DataProvider + get reserve list ──
  const prefetchCalls = [];
  const prefetchMeta = [];

  prefetchCalls.push({ target: MULTICALL3, allowFailure: false, callData: mc3Iface.encodeFunctionData('getBlockNumber') });
  prefetchMeta.push({ type: 'blockNumber' });

  if (aaveAP) {
    prefetchCalls.push({ target: aaveAP, allowFailure: true, callData: aaveApIface.encodeFunctionData('getPoolDataProvider') });
    prefetchMeta.push({ type: 'aaveDataProvider' });
  }

  const prefetchResults = await mc3.aggregate3(prefetchCalls);

  let blockNumber = 0;
  let aaveDP = null;
  let aaveReserves = [];

  for (let i = 0; i < prefetchResults.length; i++) {
    const { success, returnData } = prefetchResults[i];
    if (!success) continue;
    const meta = prefetchMeta[i];
    if (meta.type === 'blockNumber') {
      blockNumber = Number(mc3Iface.decodeFunctionResult('getBlockNumber', returnData)[0]);
    } else if (meta.type === 'aaveDataProvider') {
      aaveDP = aaveApIface.decodeFunctionResult('getPoolDataProvider', returnData)[0];
    }
  }

  // Fetch Aave reserve list if we resolved the DataProvider
  if (aaveDP) {
    try {
      const reserveCalls = [
        { target: aaveDP, allowFailure: true, callData: aaveDpIface.encodeFunctionData('getAllReservesTokens') },
      ];
      const reserveResults = await mc3.aggregate3(reserveCalls);
      if (reserveResults[0].success) {
        aaveReserves = aaveDpIface.decodeFunctionResult('getAllReservesTokens', reserveResults[0].returnData)[0]
          .map(r => ({ symbol: r.symbol, address: r.tokenAddress }));
      }
    } catch { /* DataProvider not available */ }
  }

  // ── Multicall 2: All balances + positions ──
  const calls = [];
  const callMeta = [];

  // ETH balance
  calls.push({ target: MULTICALL3, allowFailure: true, callData: mc3Iface.encodeFunctionData('getEthBalance', [walletAddress]) });
  callMeta.push({ type: 'ethBalance' });

  // ERC20 balances (hardcoded token list)
  for (const [symbol, addr, decimals] of tokens) {
    calls.push({ target: addr, allowFailure: true, callData: erc20Iface.encodeFunctionData('balanceOf', [walletAddress]) });
    callMeta.push({ type: 'erc20', symbol, decimals });
  }

  // Aave getUserReserveData for ALL reserves + decimals for each
  for (const reserve of aaveReserves) {
    calls.push({ target: aaveDP, allowFailure: true, callData: aaveDpIface.encodeFunctionData('getUserReserveData', [reserve.address, walletAddress]) });
    callMeta.push({ type: 'aave', symbol: reserve.symbol, address: reserve.address });
    // Also fetch decimals for reserves not in our hardcoded list
    calls.push({ target: reserve.address, allowFailure: true, callData: erc20Iface.encodeFunctionData('decimals') });
    callMeta.push({ type: 'aaveDecimals', symbol: reserve.symbol, address: reserve.address });
  }

  // Morpho position + market for each known market
  for (const m of morphoMarkets) {
    calls.push({ target: MORPHO_BLUE, allowFailure: true, callData: morphoIface.encodeFunctionData('position', [m.marketId, walletAddress]) });
    callMeta.push({
      type: 'morphoPosition', marketId: m.marketId,
      collSymbol: m.collateral?.symbol, collDecimals: m.collateral?.decimals ?? 18,
      loanSymbol: m.loan?.symbol, loanDecimals: m.loan?.decimals ?? 18,
    });
    calls.push({ target: MORPHO_BLUE, allowFailure: true, callData: morphoIface.encodeFunctionData('market', [m.marketId]) });
    callMeta.push({ type: 'morphoMarket', marketId: m.marketId });
  }

  // CompoundV3 positions
  for (const comet of compoundV3Comets) {
    calls.push({ target: comet.cometAddress, allowFailure: true, callData: cometIface.encodeFunctionData('borrowBalanceOf', [walletAddress]) });
    callMeta.push({ type: 'compV3Borrow', cometAddress: comet.cometAddress, baseSymbol: comet.baseToken.symbol, baseDecimals: comet.baseToken.decimals });
    for (const coll of comet.collaterals) {
      calls.push({ target: comet.cometAddress, allowFailure: true, callData: cometIface.encodeFunctionData('userCollateral', [walletAddress, coll.address]) });
      callMeta.push({ type: 'compV3Coll', cometAddress: comet.cometAddress, symbol: coll.symbol, decimals: coll.decimals });
    }
  }

  // Euler V2 positions
  const seenCollVaults = new Set();
  const seenBorrowVaults = new Set();
  for (const vault of eulerVaults) {
    if (!seenCollVaults.has(vault.collateralVault)) {
      seenCollVaults.add(vault.collateralVault);
      calls.push({ target: vault.collateralVault, allowFailure: true, callData: evaultIface.encodeFunctionData('balanceOf', [walletAddress]) });
      callMeta.push({ type: 'eulerColl', collateralVault: vault.collateralVault, symbol: vault.collateral.symbol, decimals: vault.collateral.decimals });
      calls.push({ target: vault.collateralVault, allowFailure: true, callData: evaultIface.encodeFunctionData('convertToAssets', [ethers.parseEther('1')]) });
      callMeta.push({ type: 'eulerShareRatio', collateralVault: vault.collateralVault });
    }
    if (!seenBorrowVaults.has(vault.borrowVault)) {
      seenBorrowVaults.add(vault.borrowVault);
      calls.push({ target: vault.borrowVault, allowFailure: true, callData: evaultIface.encodeFunctionData('debtOf', [walletAddress]) });
      callMeta.push({ type: 'eulerDebt', borrowVault: vault.borrowVault, symbol: vault.loan.symbol, decimals: vault.loan.decimals });
    }
  }

  // Fluid positions — one call per known vault
  for (const [vaultAddr] of fluidVaultMeta) {
    calls.push({ target: FLUID_POSITIONS_RESOLVER_ADDRESS, allowFailure: true, callData: fluidPosIface.encodeFunctionData('getAllVaultPositions', [vaultAddr]) });
    callMeta.push({ type: 'fluidPositions', vaultAddr });
  }

  const results = await mc3.aggregate3(calls);

  // ── Decode results ──
  let ethBalance = 0n;
  const tokenBalances = [];
  const aavePositions = [];
  const aaveDecimalsMap = new Map(); // address -> decimals
  const morphoPositions = new Map();
  const compV3BorrowMap = new Map(); // cometAddress -> { borrow, baseSymbol, baseDecimals }
  const compV3CollMap = new Map();   // cometAddress -> [{ symbol, decimals, balance }]
  const eulerCollMap = new Map();    // collateralVault -> { shares, symbol, decimals }
  const eulerShareRatioMap = new Map(); // collateralVault -> shareRatio (BigInt)
  const eulerDebtMap = new Map();    // borrowVault -> { debt, symbol, decimals }
  const fluidVaultResults = new Map();

  // Known decimals from our token list
  const knownDecimals = new Map();
  for (const [, addr, dec] of tokens) {
    knownDecimals.set(addr.toLowerCase(), dec);
  }

  for (let i = 0; i < results.length; i++) {
    const meta = callMeta[i];
    const { success, returnData } = results[i];
    if (!success) continue;

    try {
      if (meta.type === 'ethBalance') {
        ethBalance = mc3Iface.decodeFunctionResult('getEthBalance', returnData)[0];
      } else if (meta.type === 'erc20') {
        const bal = erc20Iface.decodeFunctionResult('balanceOf', returnData)[0];
        tokenBalances.push({ symbol: meta.symbol, balance: bal, decimals: meta.decimals });
      } else if (meta.type === 'aaveDecimals') {
        const dec = Number(erc20Iface.decodeFunctionResult('decimals', returnData)[0]);
        aaveDecimalsMap.set(meta.address.toLowerCase(), dec);
      } else if (meta.type === 'aave') {
        const decoded = aaveDpIface.decodeFunctionResult('getUserReserveData', returnData);
        const supply = decoded[0];
        const borrow = decoded[2];
        if (supply > 0n || borrow > 0n) {
          const decimals = knownDecimals.get(meta.address?.toLowerCase())
            ?? aaveDecimalsMap.get(meta.address?.toLowerCase())
            ?? 18;
          aavePositions.push({ symbol: meta.symbol, supply, borrow, decimals });
        }
      } else if (meta.type === 'morphoPosition') {
        const decoded = morphoIface.decodeFunctionResult('position', returnData);
        if (!morphoPositions.has(meta.marketId)) morphoPositions.set(meta.marketId, { meta });
        morphoPositions.get(meta.marketId).position = decoded;
      } else if (meta.type === 'morphoMarket') {
        const decoded = morphoIface.decodeFunctionResult('market', returnData);
        if (!morphoPositions.has(meta.marketId)) morphoPositions.set(meta.marketId, {});
        morphoPositions.get(meta.marketId).market = decoded;
      } else if (meta.type === 'compV3Borrow') {
        const borrow = cometIface.decodeFunctionResult('borrowBalanceOf', returnData)[0];
        compV3BorrowMap.set(meta.cometAddress, { borrow, baseSymbol: meta.baseSymbol, baseDecimals: meta.baseDecimals });
      } else if (meta.type === 'compV3Coll') {
        const decoded = cometIface.decodeFunctionResult('userCollateral', returnData);
        const balance = BigInt(decoded[0]);
        if (balance > 0n) {
          if (!compV3CollMap.has(meta.cometAddress)) compV3CollMap.set(meta.cometAddress, []);
          compV3CollMap.get(meta.cometAddress).push({ symbol: meta.symbol, decimals: meta.decimals, balance });
        }
      } else if (meta.type === 'eulerColl') {
        const shares = evaultIface.decodeFunctionResult('balanceOf', returnData)[0];
        eulerCollMap.set(meta.collateralVault, { shares: BigInt(shares), symbol: meta.symbol, decimals: meta.decimals });
      } else if (meta.type === 'eulerShareRatio') {
        const ratio = evaultIface.decodeFunctionResult('convertToAssets', returnData)[0];
        eulerShareRatioMap.set(meta.collateralVault, BigInt(ratio));
      } else if (meta.type === 'eulerDebt') {
        const debt = evaultIface.decodeFunctionResult('debtOf', returnData)[0];
        eulerDebtMap.set(meta.borrowVault, { debt: BigInt(debt), symbol: meta.symbol, decimals: meta.decimals });
      } else if (meta.type === 'fluidPositions') {
        const allPositions = fluidPosIface.decodeFunctionResult('getAllVaultPositions', returnData)[0];
        fluidVaultResults.set(meta.vaultAddr, allPositions);
      }
    } catch {
      // Decode failure — skip
    }
  }

  // ── Format output ──
  const totalRpc = aaveDP ? 3 : 1; // prefetch + reserves + main (or just main if no Aave)
  const totalSub = prefetchCalls.length + (aaveDP ? 1 : 0) + calls.length;

  console.log(`\n${'═'.repeat(60)}`);
  console.log(`  ${chain.toUpperCase()}  (block ${blockNumber.toLocaleString()})  [${totalRpc} RPC calls, ${totalSub} sub-calls]`);
  console.log(`${'═'.repeat(60)}`);
  console.log(`  Wallet ${walletIndex}: ${walletAddress}\n`);

  // Token balances
  console.log('  Token Balances');
  console.log('  ' + '─'.repeat(40));
  console.log(`  ${'Token'.padEnd(10)} Balance`);
  console.log(`  ${'ETH'.padEnd(10)} ${fmt(ethBalance, 18)}`);
  for (const { symbol, balance, decimals } of tokenBalances) {
    console.log(`  ${symbol.padEnd(10)} ${fmt(balance, decimals)}`);
  }

  // Aave positions
  if (aavePositions.length > 0) {
    console.log(`\n  Aave V3 Positions (${aaveReserves.length} reserves scanned)`);
    console.log('  ' + '─'.repeat(55));
    console.log(`  ${'Token'.padEnd(10)} ${'Supply'.padStart(20)} ${'Borrow'.padStart(20)}`);
    for (const { symbol, supply, borrow, decimals } of aavePositions) {
      console.log(`  ${symbol.padEnd(10)} ${fmt(supply, decimals).padStart(20)} ${fmt(borrow, decimals).padStart(20)}`);
    }
  } else {
    console.log(`\n  Aave V3: no positions (${aaveReserves.length} reserves scanned)`);
  }

  // Morpho positions
  const activeMorpho = [];
  for (const [marketId, entry] of morphoPositions) {
    const pos = entry.position;
    const mkt = entry.market;
    const meta = entry.meta;
    if (!pos || !meta) continue;

    const hasPosition = pos.supplyShares > 0n || pos.borrowShares > 0n || pos.collateral > 0n;
    if (!hasPosition) continue;

    let borrowAssets = 0n;
    if (pos.borrowShares > 0n && mkt && mkt.totalBorrowShares > 0n) {
      borrowAssets = (BigInt(pos.borrowShares) * BigInt(mkt.totalBorrowAssets)) / BigInt(mkt.totalBorrowShares);
    }

    let supplyAssets = 0n;
    if (pos.supplyShares > 0n && mkt && mkt.totalSupplyShares > 0n) {
      supplyAssets = (pos.supplyShares * BigInt(mkt.totalSupplyAssets)) / BigInt(mkt.totalSupplyShares);
    }

    activeMorpho.push({
      label: `${meta.collSymbol}/${meta.loanSymbol}`,
      marketId: marketId.slice(0, 10) + '…',
      collateral: pos.collateral,
      collDecimals: meta.collDecimals,
      supplyAssets,
      borrowAssets,
      loanDecimals: meta.loanDecimals,
    });
  }

  if (activeMorpho.length > 0) {
    console.log(`\n  Morpho Blue Positions`);
    console.log('  ' + '─'.repeat(70));
    console.log(`  ${'Market'.padEnd(22)} ${'Collateral'.padStart(18)} ${'Supply (loan)'.padStart(18)} ${'Borrow'.padStart(18)}`);
    for (const m of activeMorpho) {
      console.log(`  ${m.label.padEnd(22)} ${fmt(m.collateral, m.collDecimals).padStart(18)} ${fmt(m.supplyAssets, m.loanDecimals).padStart(18)} ${fmt(m.borrowAssets, m.loanDecimals).padStart(18)}`);
    }
  } else {
    console.log(`\n  Morpho Blue: no positions (checked ${morphoMarkets.length} markets)`);
  }

  // CompoundV3 positions
  const activeCompV3 = [];
  for (const [cometAddr, borrowInfo] of compV3BorrowMap) {
    const collaterals = compV3CollMap.get(cometAddr) || [];
    if (borrowInfo.borrow > 0n || collaterals.length > 0) {
      activeCompV3.push({ cometAddress: cometAddr, ...borrowInfo, collaterals });
    }
  }
  if (activeCompV3.length > 0) {
    console.log(`\n  CompoundV3 Positions (${compoundV3Comets.length} comets scanned)`);
    console.log('  ' + '─'.repeat(55));
    for (const pos of activeCompV3) {
      const collStr = pos.collaterals.map(c => `${fmt(c.balance, c.decimals)} ${c.symbol}`).join(', ');
      const borrowStr = pos.borrow > 0n ? `${fmt(pos.borrow, pos.baseDecimals)} ${pos.baseSymbol}` : 'none';
      console.log(`  Comet ${pos.baseSymbol.padEnd(6)} Coll: ${collStr.padEnd(30)} Borrow: ${borrowStr}`);
    }
  } else {
    console.log(`\n  CompoundV3: no positions (checked ${compoundV3Comets.length} comets)`);
  }

  // Euler V2 positions
  const activeEuler = [];
  const seenEulerPairs = new Set();
  for (const vault of eulerVaults) {
    const pairKey = `${vault.borrowVault}:${vault.collateralVault}`;
    if (seenEulerPairs.has(pairKey)) continue;
    seenEulerPairs.add(pairKey);

    const collInfo = eulerCollMap.get(vault.collateralVault);
    const debtInfo = eulerDebtMap.get(vault.borrowVault);
    const shares = collInfo ? collInfo.shares : 0n;
    const debt = debtInfo ? debtInfo.debt : 0n;

    const shareRatio = eulerShareRatioMap.get(vault.collateralVault);
    const collateral = (shares > 0n && shareRatio != null) ? (shares * shareRatio) / (10n ** 18n) : 0n;

    if (collateral > 0n || debt > 0n) {
      activeEuler.push({
        collSymbol: vault.collateral.symbol,
        collDecimals: vault.collateral.decimals,
        loanSymbol: vault.loan.symbol,
        loanDecimals: vault.loan.decimals,
        collateral,
        debt,
      });
    }
  }

  if (activeEuler.length > 0) {
    console.log(`\n  Euler V2 Positions (${eulerVaults.length} vaults scanned)`);
    console.log('  ' + '─'.repeat(55));
    console.log(`  ${'Market'.padEnd(22)} ${'Collateral'.padStart(18)} ${'Debt'.padStart(18)}`);
    for (const pos of activeEuler) {
      const label = `${pos.collSymbol}/${pos.loanSymbol}`;
      console.log(`  ${label.padEnd(22)} ${fmt(pos.collateral, pos.collDecimals).padStart(18)} ${fmt(pos.debt, pos.loanDecimals).padStart(18)}`);
    }
  } else {
    console.log(`\n  Euler V2: no positions (checked ${eulerVaults.length} vaults)`);
  }

  // Fluid positions — filter per-vault results by wallet address
  const activeFluid = [];
  const walletLower = walletAddress.toLowerCase();
  for (const [vaultAddr, positions] of fluidVaultResults) {
    if (!Array.isArray(positions)) continue;
    const meta = fluidVaultMeta.get(vaultAddr.toLowerCase());
    for (const pos of positions) {
      const owner = (pos.owner ?? pos[1])?.toLowerCase?.();
      if (owner !== walletLower) continue;
      const supply = BigInt(pos.supply ?? pos[2] ?? 0);
      const borrow = BigInt(pos.borrow ?? pos[3] ?? 0);
      if (supply === 0n && borrow === 0n) continue;
      activeFluid.push({
        vaultId: meta ? meta.vaultId : 0,
        collSymbol: meta ? meta.collateral.symbol : 'unknown',
        collDecimals: meta ? meta.collateral.decimals : 18,
        loanSymbol: meta ? meta.loan.symbol : 'unknown',
        loanDecimals: meta ? meta.loan.decimals : 18,
        supply,
        borrow,
      });
    }
  }

  if (activeFluid.length > 0) {
    console.log(`\n  Fluid Positions`);
    console.log('  ' + '─'.repeat(55));
    console.log(`  ${'Vault'.padEnd(22)} ${'Supply'.padStart(18)} ${'Borrow'.padStart(18)}`);
    for (const pos of activeFluid) {
      const label = `#${pos.vaultId} ${pos.collSymbol}/${pos.loanSymbol}`;
      console.log(`  ${label.padEnd(22)} ${fmt(pos.supply, pos.collDecimals).padStart(18)} ${fmt(pos.borrow, pos.loanDecimals).padStart(18)}`);
    }
  } else {
    console.log(`\n  Fluid: no positions`);
  }

  console.log('');
  return { rpcCalls: totalRpc, subCalls: totalSub };
}

(async () => {
  console.log(`\nBalance Check — ${new Date().toISOString()}`);

  let totalRpc = 0;
  let totalSub = 0;
  for (let ci = 0; ci < chains.length; ci++) {
    const chain = chains[ci];
    if (!ALL_CHAINS.includes(chain)) {
      console.error(`Unknown chain: ${chain}`);
      continue;
    }
    // Delay between chains to avoid RPC rate limits (Infura free tier)
    if (ci > 0) await new Promise(r => setTimeout(r, 2000));
    try {
      const { rpcCalls, subCalls } = await checkChain(chain);
      totalRpc += rpcCalls;
      totalSub += subCalls;
    } catch (err) {
      console.log(`\n  ${chain.toUpperCase()}: RPC error — ${err.shortMessage || err.message}\n`);
    }
  }

  console.log('─'.repeat(60));
  console.log(`RPC cost: ${totalRpc} calls × 26 CU = ${totalRpc * 26} CU total`);
  console.log(`Without multicall: ${totalSub} calls × 26 CU = ${totalSub * 26} CU`);
  if (totalSub > 0) console.log(`Savings: ${Math.round((1 - totalRpc / totalSub) * 100)}%`);
  console.log('');
})().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
