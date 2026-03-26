#!/usr/bin/env node
/**
 * Generate test wallet private keys from an HD mnemonic.
 *
 * Uses BIP-39 mnemonic + BIP-44 derivation (m/44'/60'/0'/0/{index}).
 * All derived keys work on any EVM chain (mainnet, Base, Arbitrum, etc.).
 *
 * The funding wallet is whatever is already at WALLETS_JSON index 0 in your .env.
 * This script derives additional test wallets and appends them.
 *
 * Usage:
 *   node scripts/generate-test-wallets.js --count 7
 *   node scripts/generate-test-wallets.js --count 7 --write-env
 */

import 'dotenv/config';
import { HDNodeWallet, Mnemonic, Wallet, randomBytes } from 'ethers';
import fs from 'fs';
import path from 'path';

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = { count: 7, writeEnv: false, startIndex: 0 };

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--count' && args[i + 1]) opts.count = parseInt(args[++i], 10);
    else if (args[i] === '--write-env') opts.writeEnv = true;
    else if (args[i] === '--start-index' && args[i + 1]) opts.startIndex = parseInt(args[++i], 10);
    else if (args[i] === '--help' || args[i] === '-h') {
      console.log(`
Usage: node scripts/generate-test-wallets.js [options]

Options:
  --count N         Number of test wallets to derive (default: 7)
  --write-env       Write WALLETS_JSON and TEST_MNEMONIC to .env
  --start-index N   Start derivation at this BIP-44 index (default: 0)
  --help            Show this help

Reads funding wallet from existing WALLETS_JSON[0] in .env.
Derives test wallets from TEST_MNEMONIC (generates new one if not set).
      `.trim());
      process.exit(0);
    }
  }

  return opts;
}

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return '';
  return fs.readFileSync(envPath, 'utf8');
}

function updateEnvVar(envContent, key, value) {
  const escaped = value.replace(/'/g, "\\'");
  const line = `${key}='${escaped}'`;
  const regex = new RegExp(`^${key}=.*$`, 'm');
  if (regex.test(envContent)) {
    return envContent.replace(regex, line);
  }
  return envContent.trimEnd() + '\n' + line + '\n';
}

async function main() {
  const opts = parseArgs();
  const envPath = path.resolve(process.cwd(), '.env');

  console.log('='.repeat(60));
  console.log('Test Wallet Generator (HD Derivation)');
  console.log('='.repeat(60));

  // 1. Load existing funding wallet from WALLETS_JSON[0]
  let fundingEntry = null;
  try {
    const existing = JSON.parse(process.env.WALLETS_JSON || '[]');
    if (existing.length > 0 && existing[0].sk) {
      const sk = existing[0].sk.startsWith('0x') ? existing[0].sk : `0x${existing[0].sk}`;
      const w = new Wallet(sk);
      fundingEntry = { sk, pk: w.address };
      console.log(`Funding wallet (WALLETS_JSON[0]): ${w.address}`);
    }
  } catch { /* ignore */ }

  if (!fundingEntry) {
    console.error('No funding wallet found. Set WALLETS_JSON in .env with at least one entry.');
    process.exit(1);
  }

  // 2. Resolve or generate mnemonic
  let mnemonic;
  const existingMnemonic = process.env.TEST_MNEMONIC;

  if (existingMnemonic) {
    console.log('Using existing mnemonic from TEST_MNEMONIC');
    mnemonic = Mnemonic.fromPhrase(existingMnemonic);
  } else {
    console.log('Generating new 12-word mnemonic...');
    const entropy = randomBytes(16);
    mnemonic = Mnemonic.fromEntropy(entropy);
    console.log('\n  *** SAVE THIS MNEMONIC — it is the master key for all test wallets ***');
    console.log(`  ${mnemonic.phrase}\n`);
  }

  // 3. Derive test wallets
  console.log(`Deriving ${opts.count} test wallets (m/44'/60'/0'/0/{i})...\n`);

  const walletEntries = [fundingEntry];

  for (let i = opts.startIndex; i < opts.startIndex + opts.count; i++) {
    const derivationPath = `m/44'/60'/0'/0/${i}`;
    const hdWallet = HDNodeWallet.fromMnemonic(mnemonic, derivationPath);
    walletEntries.push({ sk: hdWallet.privateKey, pk: hdWallet.address });
    console.log(`  Wallet ${walletEntries.length - 1} (path ${i}): ${hdWallet.address}`);
  }

  // 4. Output
  const walletsJson = JSON.stringify(walletEntries.map(e => ({ sk: e.sk, pk: e.pk })));

  console.log(`\n${'─'.repeat(60)}`);
  console.log(`WALLETS_JSON='${walletsJson}'`);
  console.log('─'.repeat(60));

  if (!existingMnemonic) {
    console.log(`TEST_MNEMONIC='${mnemonic.phrase}'`);
  }

  // 5. Write to .env if requested
  if (opts.writeEnv) {
    let envContent = loadEnvFile(envPath);
    envContent = updateEnvVar(envContent, 'WALLETS_JSON', walletsJson);
    envContent = updateEnvVar(envContent, 'TEST_MNEMONIC', mnemonic.phrase);
    fs.writeFileSync(envPath, envContent);
    console.log(`\nWritten to ${envPath}`);
  }

  console.log(`\n${'='.repeat(60)}`);
  console.log(`Funding wallet (index 0): ${fundingEntry.pk}`);
  console.log(`Test wallets: ${opts.count} (indices 1-${opts.count})`);
  console.log(`All keys work on mainnet, Base, Arbitrum, and all EVM chains`);
  console.log('='.repeat(60));
}

main().catch(err => {
  console.error(err.message || err);
  process.exit(1);
});
