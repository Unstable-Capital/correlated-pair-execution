#!/usr/bin/env node
/**
 * Fetch historical exchange rates for yield-bearing tokens.
 *
 * Usage:
 *   node simulation/collectRaw/fetchExchangeRates.js --tokens wstETH,rETH,rsETH --start-block 22000000 --end-block 24700000
 *
 *   # All 7 tokens (default)
 *   node simulation/collectRaw/fetchExchangeRates.js --start-block 22000000 --end-block 24700000
 */

import 'dotenv/config';
import { parseArgs } from 'node:util';
import { ethers } from 'ethers';
import { rpcUrl } from '../../config/urls.js';
import { collectExchangeRates } from './exchangeRateCache.js';

const ALL_TOKENS = ['wstETH', 'rETH', 'rsETH', 'osETH', 'sUSDe', 'syrupUSDC', 'LBTC'];

async function main() {
  const { values: args } = parseArgs({
    options: {
      tokens:       { type: 'string' },
      'start-block': { type: 'string' },
      'end-block':   { type: 'string' },
    },
  });

  const startBlock = parseInt(args['start-block'], 10);
  const endBlock = parseInt(args['end-block'], 10);

  if (isNaN(startBlock) || isNaN(endBlock) || startBlock >= endBlock) {
    console.error('Usage: node simulation/collectRaw/fetchExchangeRates.js --tokens wstETH,rETH --start-block <N> --end-block <N>');
    console.error('  --start-block and --end-block are required (start < end)');
    process.exit(1);
  }

  const tokens = args.tokens
    ? args.tokens.split(',').map(t => t.trim()).filter(Boolean)
    : ALL_TOKENS;

  console.log(`\nFetching exchange rates`);
  console.log(`  Tokens: ${tokens.join(', ')}`);
  console.log(`  Block range: ${startBlock} - ${endBlock} (~${(endBlock - startBlock).toLocaleString()} blocks)`);

  const rpc = rpcUrl.mainnet;
  if (!rpc) {
    console.error('Set RPC_URL_MAINNET in .env');
    process.exit(1);
  }

  const provider = new ethers.JsonRpcProvider(rpc);
  const startTime = Date.now();

  await collectExchangeRates(provider, tokens, startBlock, endBlock);

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\nCompleted in ${elapsed}s`);
}

main().catch(err => {
  console.error(err.message || err);
  process.exit(1);
});
