#!/usr/bin/env node
/**
 * Wallet preparation script for live testing.
 *
 * Reads a config CSV, scans all test wallet positions, unwinds leveraged positions,
 * and funds underfunded wallets from a designated funding wallet.
 *
 * Usage:
 *   node scripts/prepare-wallets.js --config-csv combinedconfig_test.csv [--funding-wallet 0] [--chain mainnet] [--withdraw-supply]
 *
 * Flow:
 *   1. Parse CSV → extract unique (chain, walletIndex, token0, token1) for trade pairs
 *   2. Batch-scan all wallets (ERC20 + Aave + Morpho positions)
 *   3. Fund gas ETH to leveraged wallets, unwind positions via flashLoanDeleverage
 *   4. Withdraw supply-only positions (Aave supply, Morpho collateral/supply)
 *   5. Re-scan, determine funding tokens, check funding wallet balance
 *   6. Fund wallets below threshold (skip tokens funding wallet lacks)
 *   7. Print summary
 */

import 'dotenv/config';
import { ethers } from 'ethers';
import { rpcUrl } from '../config/urls.js';
import { parseWalletsFromEnv } from '../services/wallets.js';
import { fetchChainlinkEthUsd } from '../services/utils.js';
import { scanWallets } from './lib/walletScanner.js';
import { unwindLeveragedPositions, withdrawSupplyPositions } from './lib/positionUnwinder.js';
import { checkFundingBalance, fundWallet } from './lib/walletFunder.js';
import { loadMorphoVaults } from '../leverage/morpho.js';
import { createMulticaller } from '../services/multicall.js';
import fs from 'fs';

// ── Constants ──

const GAS_ETH = {                 // Gas ETH funding amount per wallet, by chain
  mainnet: 0.005,
  base: 0.0005,
  arbitrum: 0.0005,
};
// Default target per wallet — overridden by --target-usd CLI arg
// Thresholds are half the funded amount — top up before fully drained
// Gas check: < GAS_ETH/2, Token check: < targetUsd/2
const FUNDING_MIN_USD = 10;       // Funding wallet must have at least this per base token

// Trickle-down funding order by asset class.
// For each pair, walk the list top-to-bottom and return the first symbol that matches token0 or token1.
const FUNDING_ORDER = {
  ETH: ['WETH', 'wstETH', 'cbETH', 'rETH', 'rsETH', 'weETH', 'ezETH', 'osETH'],
  USD: ['USDC', 'USDT', 'USDS', 'USDe', 'sUSDe', 'PYUSD', 'RLUSD', 'USDtb', 'savUSD', 'syrupUSDC'],
  BTC: ['WBTC', 'cbBTC', 'LBTC'],
};

// Map token symbols to asset class
const TOKEN_CLASS = {
  WETH: 'ETH', ETH: 'ETH', wstETH: 'ETH', rETH: 'ETH', rsETH: 'ETH',
  cbETH: 'ETH', weETH: 'ETH', ezETH: 'ETH', osETH: 'ETH',
  USDC: 'USD', USDT: 'USD', USDS: 'USD', USDe: 'USD', sUSDe: 'USD',
  PYUSD: 'USD', RLUSD: 'USD', USDtb: 'USD', savUSD: 'USD', syrupUSDC: 'USD',
  WBTC: 'BTC', LBTC: 'BTC', cbBTC: 'BTC',
};

// Token addresses per chain (all tokens that the funding wallet might need to hold)
const FUNDING_TOKENS = {
  mainnet: {
    WETH: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    wstETH: '0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0',
    rETH: '0xae78736Cd615f374D3085123A210448E74Fc6393',
    rsETH: '0xA1290d69c65A6Fe4DF752f95823fae25cB99e5A7',
    USDC: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    USDT: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
    sUSDe: '0x9D39A5DE30e57443BfF2A8307A4256c8797A3497',
    WBTC: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599',
    LBTC: '0x8236a87084f8B84306f72007F36F2618A5634494',
    PYUSD: '0x6c3ea9036406852006290770BEdFcAbA0e23A0e8',
    RLUSD: '0x8292Bb45bf1Ee4d140127049757C2E0fF06317eD',
    USDtb: '0xC139190F447e929f090Edeb554D95AbB8b18aC1C',
    savUSD: '0xb8D89678E75a973E74698c976716308abB8a46A4',
    syrupUSDC: '0x80ac24aA929eaF5013f6436cdA2a7ba190f5Cc0b',
    osETH: '0xf1C9acDc66974dFB6dEcB12aA385b9cD01190E38',
  },
  base: {
    WETH: '0x4200000000000000000000000000000000000006',
    wstETH: '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452',
    cbETH: '0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22',
    USDC: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    cbBTC: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf',
    LBTC: '0xecAc9C5F704e954931349Da37F60E39f515c11c1',
  },
  arbitrum: {
    WETH: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
    wstETH: '0x5979D7b546E38E414F7E9822514be443A4800529',
    USDC: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  },
};

const TOKEN_DECIMALS = {
  WETH: 18, wstETH: 18, cbETH: 18, rETH: 18, rsETH: 18, weETH: 18, ezETH: 18, osETH: 18,
  USDC: 6, USDT: 6, USDS: 18, USDe: 18, sUSDe: 18,
  PYUSD: 6, RLUSD: 18, USDtb: 18, savUSD: 18, syrupUSDC: 6,
  WBTC: 8, cbBTC: 8, LBTC: 8,
  ETH: 18,
};

// ── CLI ──

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = { configCsv: 'combinedconfig_test.csv', fundingWalletIndex: 0, chain: null, dryRun: false, withdrawSupply: false, targetUsd: 1.00 };

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--config-csv' && args[i + 1]) opts.configCsv = args[++i];
    else if (args[i] === '--funding-wallet' && args[i + 1]) opts.fundingWalletIndex = parseInt(args[++i], 10);
    else if (args[i] === '--chain' && args[i + 1]) opts.chain = args[++i];
    else if (args[i] === '--dry-run') opts.dryRun = true;
    else if (args[i] === '--withdraw-supply') opts.withdrawSupply = true;
    else if (args[i] === '--target-usd' && args[i + 1]) opts.targetUsd = parseFloat(args[++i]);
  }

  return opts;
}

/**
 * Parse config CSV to extract unique (chain, walletIndex, token0, token1) for trade pairs.
 */
function parseConfigPairs(csvPath) {
  const content = fs.readFileSync(csvPath, 'utf8');
  const lines = content.split('\n').filter(l => l.trim());
  if (lines.length < 2) throw new Error('Config CSV has no data rows');

  const headers = lines[0].split(',').map(h => h.trim());
  const col = (name) => headers.indexOf(name);

  const pairs = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split(',');
    const mode = cells[col('mode')]?.trim();
    if (mode === 'dataCollection') continue; // Skip DC pairs

    const chain = cells[col('chain')]?.trim();
    const walletIndex = parseInt(cells[col('walletIndex')]?.trim(), 10);
    const token0 = cells[col('token0')]?.trim();
    const token1 = cells[col('token1')]?.trim();

    if (!chain || isNaN(walletIndex) || !token0 || !token1) continue;
    pairs.push({ chain, walletIndex, token0, token1 });
  }

  return pairs;
}

/**
 * Find the best funding token for a pair using trickle-down order.
 * Walks the funding order for the pair's asset class, returns the first symbol
 * that matches either token0 or token1 and is available on the chain.
 *
 * @param {string} token0Symbol
 * @param {string} token1Symbol
 * @param {string} chain
 * @returns {{ symbol: string, assetClass: string } | null}
 */
function getFundingToken(token0Symbol, token1Symbol, chain) {
  // Determine asset class from either token
  const c0 = TOKEN_CLASS[token0Symbol];
  const c1 = TOKEN_CLASS[token1Symbol];
  const assetClass = c0 || c1 || null;
  if (!assetClass) return null;

  const order = FUNDING_ORDER[assetClass];
  if (!order) return null;

  const chainTokens = FUNDING_TOKENS[chain] || {};
  const pairSymbols = new Set([token0Symbol, token1Symbol]);

  // Trickle down: find first symbol in the order that matches a pair token AND is available on chain
  for (const sym of order) {
    if (pairSymbols.has(sym) && chainTokens[sym]) {
      return { symbol: sym, assetClass };
    }
  }

  // No match found
  return null;
}

// ── Main ──

async function main() {
  const opts = parseArgs();
  const targetUsd = opts.targetUsd;
  console.log('='.repeat(60));
  console.log('Wallet Preparation Script');
  console.log(`Config: ${opts.configCsv}`);
  console.log(`Funding wallet index: ${opts.fundingWalletIndex}`);
  console.log(`Target balance per wallet: $${targetUsd.toFixed(2)}`);
  if (opts.dryRun) console.log('DRY RUN — no transactions will be sent');
  console.log('='.repeat(60));

  // Parse wallets from env
  const walletConfigs = parseWalletsFromEnv();
  console.log(`Found ${walletConfigs.length} wallets in WALLETS_JSON`);

  // Parse config CSV
  const configPairs = parseConfigPairs(opts.configCsv);
  console.log(`Found ${configPairs.length} trade pairs in config`);

  // Group by chain
  const chainGroups = new Map();
  for (const pair of configPairs) {
    if (opts.chain && pair.chain !== opts.chain) continue;
    if (!chainGroups.has(pair.chain)) chainGroups.set(pair.chain, []);
    chainGroups.get(pair.chain).push(pair);
  }

  // Process each chain
  for (const [chain, pairs] of chainGroups) {
    console.log(`\n${'─'.repeat(60)}`);
    console.log(`Chain: ${chain}`);
    console.log('─'.repeat(60));

    const rpc = rpcUrl[chain];
    if (!rpc) {
      console.warn(`No RPC URL for ${chain}, skipping`);
      continue;
    }
    const provider = new ethers.JsonRpcProvider(rpc);

    // Get unique wallets and their pairs on this chain
    const walletPairs = new Map(); // walletIndex → [{token0, token1}]
    for (const pair of pairs) {
      if (!walletPairs.has(pair.walletIndex)) walletPairs.set(pair.walletIndex, []);
      walletPairs.get(pair.walletIndex).push({ token0: pair.token0, token1: pair.token1 });
    }

    // Resolve wallet addresses and create signers
    const wallets = [];
    for (const [idx, tokenPairs] of walletPairs) {
      if (idx >= walletConfigs.length) {
        console.warn(`  Wallet index ${idx} out of range (have ${walletConfigs.length}), skipping`);
        continue;
      }
      const signer = new ethers.Wallet(walletConfigs[idx].sk, provider);
      wallets.push({ index: idx, address: signer.address, signer, tokenPairs });
    }

    // Funding wallet
    const fundIdx = opts.fundingWalletIndex;
    if (fundIdx >= walletConfigs.length) {
      console.error(`Funding wallet index ${fundIdx} out of range`);
      process.exit(1);
    }
    const fundingSigner = new ethers.Wallet(walletConfigs[fundIdx].sk, provider);

    // Get ETH price for USD estimates
    let ethPriceUsd;
    try {
      ethPriceUsd = await fetchChainlinkEthUsd(provider, chain);
      console.log(`  ETH/USD: $${ethPriceUsd.toFixed(2)}`);
    } catch {
      ethPriceUsd = 3000; // fallback
      console.warn(`  Could not fetch ETH/USD, using fallback $${ethPriceUsd}`);
    }

    // Step 1: Scan all wallets
    console.log(`\n  Scanning ${wallets.length} wallets...`);
    const uniquePairs = [];
    const seenPairs = new Set();
    for (const w of wallets) {
      for (const p of w.tokenPairs) {
        const key = `${p.token0}-${p.token1}`;
        if (!seenPairs.has(key)) {
          seenPairs.add(key);
          uniquePairs.push(p);
        }
      }
    }

    const scanResults = await scanWallets({
      chain,
      provider,
      wallets: wallets.map(w => ({ index: w.index, address: w.address })),
      pairs: uniquePairs,
      ethPriceUsd,
    });

    // Display scan results
    for (const w of wallets) {
      const result = scanResults.get(w.address.toLowerCase());
      if (!result) { console.log(`  Wallet ${w.index} (${w.address.slice(0, 10)}): no scan data`); continue; }
      const leverageStatus = result.isLeveraged ? '⚠ LEVERAGED' : '✓ No leverage';
      console.log(`  Wallet ${w.index} (${w.address.slice(0, 10)}): ${leverageStatus}, ~$${result.totalUsdEstimate.toFixed(2)}, gas=${result.gasEth.toFixed(4)} ETH`);
    }

    // ── Phase 1: Unwind/withdraw before funding check ──
    const fundingTokens = FUNDING_TOKENS[chain] || {};
    const gasAmount = GAS_ETH[chain] ?? 0.005;
    const gasThreshold = gasAmount / 2;

    // Step 2: Fund gas ETH to leveraged wallets (before deleverage)
    for (const w of wallets) {
      if (w.index === fundIdx) continue;
      const result = scanResults.get(w.address.toLowerCase());
      if (!result || !result.isLeveraged) continue;
      if (result.gasEth >= gasThreshold) continue;

      const gasWei = ethers.parseEther(String(gasAmount));
      console.log(`  Funding gas ETH to wallet ${w.index} for deleverage...`);
      if (!opts.dryRun) {
        try {
          await fundWallet(fundingSigner, w.address, 'ETH', gasWei, fundingTokens);
        } catch (err) {
          console.error(`    ✗ Gas funding for deleverage failed: ${err.message}`);
        }
      } else {
        console.log(`  [DRY RUN] Would send ${gasAmount} ETH → ${w.address.slice(0, 10)}`);
      }
    }

    // Step 3: Unwind leveraged positions
    for (const w of wallets) {
      if (w.index === fundIdx) continue; // Skip funding wallet
      const result = scanResults.get(w.address.toLowerCase());
      if (!result || !result.isLeveraged) continue;

      console.log(`  Unwinding leverage for wallet ${w.index}...`);
      for (const pair of w.tokenPairs) {
        if (opts.dryRun) {
          console.log(`  [DRY RUN] Would unwind ${pair.token0.slice(0, 10)}/${pair.token1.slice(0, 10)}`);
          continue;
        }
        // Retry up to 3 times — flash loan swaps can go stale between quote and execution
        let unwound = false;
        for (let attempt = 1; attempt <= 3 && !unwound; attempt++) {
          try {
            const res = await unwindLeveragedPositions({
              chain,
              wallet: w.signer,
              token0: pair.token0,
              token1: pair.token1,
              walletIndex: w.index,
            });
            if (res.unwound) {
              console.log(`    ✓ Unwound ${pair.token0.slice(0, 10)}/${pair.token1.slice(0, 10)}`);
              unwound = true;
            } else if (res.error) {
              // positionUnwinder catches errors internally — treat as retryable
              throw new Error(res.error);
            } else {
              console.log(`    ○ No leverage found for ${pair.token0.slice(0, 10)}/${pair.token1.slice(0, 10)}`);
              break; // no position to unwind, no need to retry
            }
          } catch (err) {
            if (attempt < 3) {
              console.warn(`    ⚠ Unwind attempt ${attempt}/3 failed, retrying...`);
            } else {
              console.error(`    ✗ Unwind failed after 3 attempts: ${err.message}`);
            }
          }
        }
      }
    }

    // Step 4: Withdraw supply-only positions (Aave supply, Morpho collateral/supply)
    // Only runs with --withdraw-supply flag
    if (opts.withdrawSupply) for (const w of wallets) {
      if (w.index === fundIdx) continue;
      const result = scanResults.get(w.address.toLowerCase());
      if (!result) continue;

      // Check if wallet has any supply-only positions
      const hasAaveSupply = (result.aavePositions || []).some(
        pos => pos.collateral > 0n && pos.debt === 0n
      );
      const hasMorphoSupply = (result.morphoPositions || []).some(
        pos => (pos.collateral > 0n || pos.supplyShares > 0n) && pos.borrowShares === 0n
      );

      const hasCompV3Supply = (result.compoundV3Positions || []).some(
        pos => pos.collaterals.length > 0 && pos.borrow === 0n
      );
      const hasEulerSupply = (result.eulerPositions || []).some(
        pos => pos.collateral > 0n && pos.debt === 0n
      );
      const hasFluidSupply = (result.fluidPositions || []).some(
        pos => pos.supply > 0n && pos.borrow === 0n
      );

      if (!hasAaveSupply && !hasMorphoSupply && !hasCompV3Supply && !hasEulerSupply && !hasFluidSupply) continue;

      if (hasCompV3Supply || hasEulerSupply || hasFluidSupply) {
        const protos = [hasCompV3Supply && 'CompoundV3', hasEulerSupply && 'Euler', hasFluidSupply && 'Fluid'].filter(Boolean);
        console.log(`  Wallet ${w.index}: detected supply on ${protos.join(', ')} — withdrawal not yet implemented, skipping`);
      }

      if (!hasAaveSupply && !hasMorphoSupply) continue;

      console.log(`  Withdrawing supply positions for wallet ${w.index}...`);
      try {
        const res = await withdrawSupplyPositions({
          chain,
          provider,
          signer: w.signer,
          result,
          dryRun: opts.dryRun,
          walletIndex: w.index,
        });
        if (res.withdrawn > 0) {
          console.log(`    ✓ Withdrew ${res.withdrawn} supply position(s)`);
        }
        if (res.errors.length > 0) {
          for (const e of res.errors) console.error(`    ✗ ${e}`);
        }
      } catch (err) {
        console.error(`    ✗ Supply withdrawal failed: ${err.message}`);
      }
    }

    // Step 4b: Scan and redeem Morpho earning vault shares (ERC4626)
    // Only runs with --withdraw-supply flag
    if (opts.withdrawSupply)
    // The wallet scanner checks Morpho Blue market positions but NOT MetaMorpho vault shares.
    // Discover vaults via GraphQL for all pair tokens, then check balanceOf for each wallet.
    {
      const pairTokenAddrs = new Set();
      for (const p of pairs) {
        pairTokenAddrs.add(p.token0.toLowerCase());
        pairTokenAddrs.add(p.token1.toLowerCase());
      }

      // Discover vaults for each unique token
      const vaultsByAsset = new Map(); // assetAddr → [{address, symbol, asset}]
      for (const tokenAddr of pairTokenAddrs) {
        try {
          const vaults = await loadMorphoVaults(tokenAddr, chain);
          if (vaults.length > 0) vaultsByAsset.set(tokenAddr, vaults);
        } catch (err) {
          console.warn(`  ⚠ Failed to load Morpho vaults for ${tokenAddr.slice(0, 10)} on ${chain}: ${err.message}`);
        }
      }

      const allVaults = [...vaultsByAsset.values()].flat();
      if (allVaults.length > 0) {
        // Batch-query balanceOf for all wallets × all vaults via multicall
        const vaultAbi = [
          'function balanceOf(address) view returns (uint256)',
          'function maxRedeem(address) view returns (uint256)',
          'function redeem(uint256 shares, address receiver, address owner) returns (uint256)',
          'function asset() view returns (address)',
        ];
        const mc = createMulticaller(provider, { context: `PrepareWallets:vaultScan:${chain}` });
        for (const w of wallets) {
          if (w.index === fundIdx) continue;
          for (const v of allVaults) {
            mc.add(`${w.address}:vault:${v.address}`, v.address, vaultAbi, 'balanceOf', [w.address]);
          }
        }
        const mcResult = await mc.execute();

        // For each wallet, collect non-zero vault shares
        for (const w of wallets) {
          if (w.index === fundIdx) continue;
          const nonZeroVaults = [];
          for (const v of allVaults) {
            const shares = mcResult.values[`${w.address}:vault:${v.address}`];
            if (shares != null && BigInt(shares) > 0n) {
              nonZeroVaults.push({ vault: v, shares: BigInt(shares) });
            }
          }
          if (nonZeroVaults.length === 0) continue;

          for (const { vault, shares } of nonZeroVaults) {
            const assetDecimals = Number(vault.asset?.decimals ?? 18);
            const sharesFormatted = ethers.formatUnits(shares, assetDecimals);
            console.log(`  Wallet ${w.index}: Morpho vault ${vault.symbol || vault.address.slice(0, 10)} shares=${sharesFormatted}`);

            if (opts.dryRun) {
              console.log(`    [DRY RUN] Would redeem ${sharesFormatted} shares from vault ${vault.symbol || vault.address.slice(0, 10)}`);
              continue;
            }

            try {
              const vaultContract = new ethers.Contract(vault.address, vaultAbi, w.signer);
              // Use balanceOf (not maxRedeem) to redeem ALL shares including dust.
              // maxRedeem can return shares-1 due to ERC4626 rounding, leaving dust.
              const tx = await vaultContract.redeem(shares, w.address, w.address);
              console.log(`    Redeem tx sent: ${tx.hash.slice(0, 14)}`);
              const receipt = await tx.wait();
              console.log(`    ✓ Redeemed from vault ${vault.symbol || vault.address.slice(0, 10)} block=${receipt.blockNumber}`);
            } catch (err) {
              console.error(`    ✗ Vault redeem failed: ${err.message}`);
            }
          }
        }
      }
    }

    // ── Phase 2: Re-scan, determine funding, fund ──
    console.log(`\n  Re-scanning wallets after unwind/withdraw...`);
    const rescanResults = await scanWallets({
      chain,
      provider,
      wallets: wallets.map(w => ({ index: w.index, address: w.address })),
      pairs: uniquePairs,
      ethPriceUsd,
    });

    // Determine funding token per wallet (trickle-down matching, uses post-unwind balances)
    const walletFundingTokens = new Map(); // walletIndex → { symbol, assetClass }
    const neededFundingSymbols = new Set();
    for (const w of wallets) {
      if (w.index === fundIdx) continue;
      const result = rescanResults.get(w.address.toLowerCase());
      // Use first pair's tokens to determine funding token
      const p = w.tokenPairs[0];
      const t0Sym = result ? Object.entries(result.tokenBalances).find(([, v]) => v.address?.toLowerCase() === p.token0.toLowerCase())?.[0] : null;
      const t1Sym = result ? Object.entries(result.tokenBalances).find(([, v]) => v.address?.toLowerCase() === p.token1.toLowerCase())?.[0] : null;
      const funding = getFundingToken(t0Sym || '', t1Sym || '', chain);
      if (!funding) {
        console.error(`  ✗ Cannot determine funding token for wallet ${w.index} pair ${t0Sym || p.token0.slice(0,10)}/${t1Sym || p.token1.slice(0,10)} on ${chain}`);
        continue;
      }
      walletFundingTokens.set(w.index, funding);
      neededFundingSymbols.add(funding.symbol);
    }

    // Check funding wallet has enough of each needed token
    const requiredFunding = {};
    const walletsNeedingGas = wallets.filter(w => {
      if (w.index === fundIdx) return false;
      const result = rescanResults.get(w.address.toLowerCase());
      if (!result) return false;
      return result.gasEth < gasThreshold;
    });
    const gasReserve = walletsNeedingGas.length > 0
      ? ethers.parseEther((gasAmount * walletsNeedingGas.length + 0.001).toFixed(18))
      : 0n;
    const minEthForFunding = ethers.parseEther((FUNDING_MIN_USD / ethPriceUsd).toFixed(18));
    requiredFunding.ETH = gasReserve > minEthForFunding ? gasReserve : minEthForFunding;

    for (const sym of neededFundingSymbols) {
      if (!fundingTokens[sym]) {
        console.error(`  ✗ No address for funding token ${sym} on ${chain}`);
        continue;
      }
      const dec = TOKEN_DECIMALS[sym] ?? 18;
      const assetClass = TOKEN_CLASS[sym];
      if (assetClass === 'USD') {
        requiredFunding[sym] = ethers.parseUnits(String(FUNDING_MIN_USD), dec);
      } else if (assetClass === 'BTC') {
        const btcPrice = ethPriceUsd * 25;
        requiredFunding[sym] = ethers.parseUnits((FUNDING_MIN_USD / btcPrice).toFixed(dec > 8 ? 18 : 8), dec);
      } else {
        // ETH class — use ETH price
        requiredFunding[sym] = ethers.parseUnits((FUNDING_MIN_USD / ethPriceUsd).toFixed(18), dec);
      }
    }

    // Auto-wrap ETH→WETH if funding wallet has insufficient WETH but enough ETH
    if (requiredFunding.WETH && fundingTokens.WETH) {
      const wethContract = new ethers.Contract(fundingTokens.WETH, ['function balanceOf(address) view returns (uint256)', 'function deposit() payable'], fundingSigner);
      const wethBal = await wethContract.balanceOf(fundingSigner.address);
      if (wethBal < requiredFunding.WETH) {
        const deficit = requiredFunding.WETH - wethBal;
        const ethBal = await provider.getBalance(fundingSigner.address);
        const ethReserve = requiredFunding.ETH ?? 0n;
        const available = ethBal - ethReserve;
        if (available >= deficit) {
          console.log(`  Auto-wrapping ${ethers.formatEther(deficit)} ETH → WETH...`);
          if (!opts.dryRun) {
            const tx = await wethContract.deposit({ value: deficit });
            await tx.wait();
            console.log(`    ✓ Wrapped (tx: ${tx.hash.slice(0, 14)})`);
          } else {
            console.log(`    [DRY RUN] Would wrap ${ethers.formatEther(deficit)} ETH → WETH`);
          }
        } else {
          console.log(`  ⚠ Need ${ethers.formatEther(deficit)} more WETH but only ${ethers.formatEther(available > 0n ? available : 0n)} ETH available after gas reserve`);
        }
      }
    }

    const fundCheck = await checkFundingBalance(fundingSigner, requiredFunding, fundingTokens);
    const shortTokens = new Set();
    if (!fundCheck.sufficient) {
      console.warn(`\n  ⚠ Funding wallet ${fundIdx} (${fundingSigner.address.slice(0, 10)}) insufficient for some tokens:`);
      for (const s of fundCheck.shortfalls) {
        console.warn(`    ${s}`);
        // Extract token symbol from shortfall format "SYMBOL: have X, need Y"
        const sym = s.split(':')[0].trim();
        shortTokens.add(sym);
      }
      console.warn(`  Will skip wallets needing unavailable tokens and fund the rest.`);
    } else {
      console.log(`  ✓ Funding wallet ${fundIdx} balance sufficient`);
    }

    // Step 6: Fund underfunded wallets (skip if funding token unavailable)
    for (const w of wallets) {
      if (w.index === fundIdx) continue;
      const result = rescanResults.get(w.address.toLowerCase());
      if (!result) continue;

      if (result.isLeveraged) {
        console.warn(`  Wallet ${w.index}: still leveraged after unwind attempt`);
        continue;
      }

      // Fund gas ETH if below threshold
      if (result.gasEth < gasThreshold) {
        if (shortTokens.has('ETH')) {
          console.warn(`  Wallet ${w.index}: ⚠ needs gas but funding wallet ETH insufficient, skipping`);
        } else {
          const gasWei = ethers.parseEther(String(gasAmount));
          console.log(`  Wallet ${w.index}: gas ${result.gasEth.toFixed(6)} < ${gasThreshold} ETH, funding ${gasAmount} ETH...`);
          if (!opts.dryRun) {
            try {
              await fundWallet(fundingSigner, w.address, 'ETH', gasWei, fundingTokens);
            } catch (err) {
              console.error(`    ✗ Gas funding failed: ${err.message}`);
            }
          } else {
            console.log(`  [DRY RUN] Would send ${gasAmount} ETH → ${w.address.slice(0, 10)}`);
          }
        }
      }

      // Fund token (skip if funding token unavailable)
      const funding = walletFundingTokens.get(w.index);
      if (!funding) {
        console.warn(`  Wallet ${w.index}: no funding token resolved, skipping`);
        continue;
      }
      if (shortTokens.has(funding.symbol)) {
        console.warn(`  Wallet ${w.index}: ⚠ skipping ${funding.symbol} funding — wallet 0 has insufficient ${funding.symbol}`);
        continue;
      }
      const { symbol: fundToken, assetClass } = funding;
      const dec = TOKEN_DECIMALS[fundToken] ?? 18;

      // Check balance of the SPECIFIC funding token: wallet + Aave supply + Morpho supply
      const pricePerUnit = assetClass === 'USD' ? 1 : assetClass === 'BTC' ? ethPriceUsd * 25 : ethPriceUsd;

      // Wallet ERC20 balance
      const tokenBal = result.tokenBalances[fundToken];
      const walletUsd = tokenBal ? Number(tokenBal.balance) / Math.pow(10, tokenBal.decimals || dec) * pricePerUnit : 0;

      // Aave supply balance (collateral)
      let aaveUsd = 0;
      for (const pos of (result.aavePositions || [])) {
        if (pos.symbol === fundToken && pos.collateral > 0n) {
          const posDec = TOKEN_DECIMALS[pos.symbol] ?? dec;
          aaveUsd = Number(pos.collateral) / Math.pow(10, posDec) * pricePerUnit;
        }
      }

      // Morpho supply (collateral position)
      let morphoUsd = 0;
      for (const pos of (result.morphoPositions || [])) {
        if (pos.collateral > 0n && pos.collSymbol === fundToken) {
          morphoUsd += Number(pos.collateral) / Math.pow(10, pos.collDecimals || dec) * pricePerUnit;
        }
      }

      const tokenBalUsd = walletUsd + aaveUsd + morphoUsd;

      if (tokenBalUsd >= targetUsd / 2) {
        const parts = [];
        if (walletUsd > 0.01) parts.push(`wallet=$${walletUsd.toFixed(2)}`);
        if (aaveUsd > 0.01) parts.push(`aave=$${aaveUsd.toFixed(2)}`);
        if (morphoUsd > 0.01) parts.push(`morpho=$${morphoUsd.toFixed(2)}`);
        const detail = parts.length ? parts.join('+') : 'sufficient';
        console.log(`  Wallet ${w.index}: ✓ ${fundToken} ~$${tokenBalUsd.toFixed(2)} (${detail})`);
        continue;
      }

      const deficit = targetUsd;

      let amount;
      if (assetClass === 'USD') {
        amount = ethers.parseUnits(deficit.toFixed(Math.min(dec, 6)), dec);
      } else if (assetClass === 'BTC') {
        const btcPrice = ethPriceUsd * 25;
        amount = ethers.parseUnits((deficit / btcPrice).toFixed(Math.min(dec, 8)), dec);
      } else {
        amount = ethers.parseUnits((deficit / ethPriceUsd).toFixed(Math.min(dec, 18)), dec);
      }

      console.log(`  Wallet ${w.index}: ${fundToken} ~$${tokenBalUsd.toFixed(2)} < $${(targetUsd / 2).toFixed(2)}, funding $${deficit.toFixed(2)} as ${fundToken}...`);
      if (!opts.dryRun) {
        try {
          await fundWallet(fundingSigner, w.address, fundToken, amount, fundingTokens);
        } catch (err) {
          console.error(`    ✗ Funding failed: ${err.message}`);
        }
      } else {
        console.log(`  [DRY RUN] Would send ${ethers.formatUnits(amount, dec)} ${fundToken} → ${w.address.slice(0, 10)}`);
      }
    }
  }

  console.log(`\n${'='.repeat(60)}`);
  console.log('Wallet preparation complete.');
  console.log('='.repeat(60));
}

main().catch(err => {
  console.error('Wallet preparation failed:', err);
  process.exit(1);
});
