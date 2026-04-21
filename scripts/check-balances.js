#!/usr/bin/env node
/**
 * Check wallet token balances, lending positions, and earning vault shares.
 * Thin display wrapper around scripts/lib/walletScanner.js.
 *
 * Usage:
 *   node scripts/check-balances.js --wallet-index 2
 *   node scripts/check-balances.js --wallet-index 2 --chain base
 *   node scripts/check-balances.js --wallet-index 0 --chain mainnet,base
 */

import { parseArgs } from 'node:util';
import { ethers } from 'ethers';
import 'dotenv/config';
import { scanWallets } from './lib/walletScanner.js';

const { values: cliArgs } = parseArgs({
  options: {
    'wallet-index': { type: 'string' },
    chain: { type: 'string', default: 'all' },
  },
  strict: true,
});

const walletIndex = parseInt(cliArgs['wallet-index'], 10);
if (isNaN(walletIndex)) {
  console.error('Usage: node scripts/check-balances.js --wallet-index <N> [--chain <mainnet|base|arbitrum|all>]');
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
const RPC_URLS = {
  mainnet: process.env.RPC_URL_MAINNET,
  base: process.env.RPC_URL_BASE,
  arbitrum: process.env.RPC_URL_ARBITRUM,
};

const chains = cliArgs.chain === 'all'
  ? ALL_CHAINS
  : cliArgs.chain.split(',').map(c => c.trim());

function fmt(value, decimals) {
  if (value === 0n) return '0.00';
  const s = ethers.formatUnits(value, decimals);
  const [int, dec] = s.split('.');
  const maxDec = Math.min(dec?.length ?? 0, decimals <= 8 ? decimals : 6);
  const trimmed = (dec || '').slice(0, maxDec).replace(/0+$/, '').padEnd(2, '0');
  return `${parseInt(int).toLocaleString()}.${trimmed}`;
}

async function displayChain(chain) {
  const rpcUrl = RPC_URLS[chain];
  if (!rpcUrl) {
    console.log(`\n  ${chain.toUpperCase()}: no RPC URL configured\n`);
    return;
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const results = await scanWallets({
    chain,
    provider,
    wallets: [{ index: walletIndex, address: walletAddress }],
    pairs: null,
  });

  const data = results.get(walletAddress.toLowerCase());
  if (!data) {
    console.log(`\n  ${chain.toUpperCase()}: scan returned no data\n`);
    return;
  }

  console.log(`\n${'═'.repeat(60)}`);
  console.log(`  ${chain.toUpperCase()}`);
  console.log(`${'═'.repeat(60)}`);
  console.log(`  Wallet ${walletIndex}: ${walletAddress}\n`);

  // Token balances
  console.log('  Token Balances');
  console.log('  ' + '─'.repeat(40));
  console.log(`  ${'Token'.padEnd(12)} Balance`);
  const ethWei = ethers.parseEther(data.gasEth.toFixed(18));
  console.log(`  ${'ETH'.padEnd(12)} ${fmt(ethWei, 18)}`);
  for (const [symbol, info] of Object.entries(data.tokenBalances)) {
    console.log(`  ${symbol.padEnd(12)} ${fmt(info.balance, info.decimals)}`);
  }

  // Aave
  if (data.aavePositions.length > 0) {
    console.log(`\n  Aave V3 Positions`);
    console.log('  ' + '─'.repeat(55));
    console.log(`  ${'Token'.padEnd(12)} ${'Collateral'.padStart(18)} ${'Debt'.padStart(18)}`);
    for (const pos of data.aavePositions) {
      console.log(`  ${pos.symbol.padEnd(12)} ${fmt(pos.collateral, pos.decimals).padStart(18)} ${fmt(pos.debt, pos.decimals).padStart(18)}`);
    }
  } else {
    console.log(`\n  Aave V3: no positions`);
  }

  // Morpho Blue
  if (data.morphoPositions.length > 0) {
    console.log(`\n  Morpho Blue Positions`);
    console.log('  ' + '─'.repeat(55));
    console.log(`  ${'Market'.padEnd(22)} ${'Collateral'.padStart(16)} ${'Borrow'.padStart(16)}`);
    for (const pos of data.morphoPositions) {
      const label = `${pos.collSymbol}/${pos.loanSymbol}`;
      console.log(`  ${label.padEnd(22)} ${fmt(pos.collateral, pos.collDecimals).padStart(16)} ${fmt(pos.borrowAssets, pos.loanDecimals).padStart(16)}`);
    }
  } else {
    console.log(`\n  Morpho Blue: no positions`);
  }

  // CompoundV3
  if (data.compoundV3Positions.length > 0) {
    console.log(`\n  CompoundV3 Positions`);
    console.log('  ' + '─'.repeat(55));
    for (const pos of data.compoundV3Positions) {
      const collStr = pos.collaterals.map(c => `${fmt(c.balance, c.decimals)} ${c.symbol}`).join(', ');
      const borrowStr = pos.borrow > 0n ? `${fmt(pos.borrow, pos.baseDecimals)} ${pos.baseSymbol}` : 'none';
      console.log(`  Comet ${pos.baseSymbol.padEnd(6)} Coll: ${collStr.padEnd(30)} Borrow: ${borrowStr}`);
    }
  } else {
    console.log(`\n  CompoundV3: no positions`);
  }

  // Euler V2
  if (data.eulerPositions.length > 0) {
    console.log(`\n  Euler V2 Positions`);
    console.log('  ' + '─'.repeat(55));
    console.log(`  ${'Market'.padEnd(22)} ${'Collateral'.padStart(18)} ${'Debt'.padStart(18)}`);
    for (const pos of data.eulerPositions) {
      const label = `${pos.collSymbol}/${pos.loanSymbol}`;
      console.log(`  ${label.padEnd(22)} ${fmt(pos.collateral, pos.collDecimals).padStart(18)} ${fmt(pos.debt, pos.loanDecimals).padStart(18)}`);
    }
  } else {
    console.log(`\n  Euler V2: no positions`);
  }

  // Fluid
  if (data.fluidPositions.length > 0) {
    console.log(`\n  Fluid Positions`);
    console.log('  ' + '─'.repeat(55));
    console.log(`  ${'Vault'.padEnd(22)} ${'Supply'.padStart(18)} ${'Borrow'.padStart(18)}`);
    for (const pos of data.fluidPositions) {
      const label = `#${pos.vaultId} ${pos.collSymbol}/${pos.loanSymbol}`;
      console.log(`  ${label.padEnd(22)} ${fmt(pos.supply, pos.collDecimals).padStart(18)} ${fmt(pos.borrow, pos.loanDecimals).padStart(18)}`);
    }
  } else {
    console.log(`\n  Fluid: no positions`);
  }

  // MetaMorpho earning vaults
  if (data.earningPositions && data.earningPositions.length > 0) {
    console.log(`\n  MetaMorpho Earning Vaults`);
    console.log('  ' + '─'.repeat(55));
    console.log(`  ${'Vault'.padEnd(28)} ${'Asset'.padEnd(8)} ${'Balance'.padStart(18)}`);
    for (const pos of data.earningPositions) {
      const name = pos.vaultName.length > 26 ? pos.vaultName.slice(0, 24) + '..' : pos.vaultName;
      console.log(`  ${name.padEnd(28)} ${pos.assetSymbol.padEnd(8)} ${fmt(pos.assets, pos.assetDecimals).padStart(18)}`);
    }
  } else {
    console.log(`\n  MetaMorpho: no earning positions`);
  }

  console.log('');
}

(async () => {
  console.log(`Balance Check — ${new Date().toISOString()}\n`);

  for (let ci = 0; ci < chains.length; ci++) {
    const chain = chains[ci];
    if (!ALL_CHAINS.includes(chain)) {
      console.error(`Unknown chain: ${chain}`);
      continue;
    }
    if (ci > 0) await new Promise(r => setTimeout(r, 1000));
    try {
      await displayChain(chain);
    } catch (err) {
      console.log(`\n  ${chain.toUpperCase()}: error — ${err.shortMessage || err.message}\n`);
    }
  }
})().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
