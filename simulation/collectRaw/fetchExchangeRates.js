#!/usr/bin/env node
/**
 * Fetch historical exchange rates for yield-bearing tokens.
 *
 * Usage:
 *   node simulation/collectRaw/fetchExchangeRates.js --start-block 22000000 --end-block 24700000
 *   node simulation/collectRaw/fetchExchangeRates.js --chain base --tokens wstETH,cbETH --start-block 10000000 --end-block 25000000
 *
 *   # All tokens for chain (default: mainnet, all tokens with entries for that chain)
 *   node simulation/collectRaw/fetchExchangeRates.js --start-block 22000000 --end-block 24700000
 */

import 'dotenv/config';
import { parseArgs } from 'node:util';
import { ethers } from 'ethers';
import { rpcUrl } from '../../config/urls.js';
import { collectExchangeRates } from './exchangeRateCache.js';
import { RATE_TOKENS } from '../../config/rateTokens.js';

/**
 * Get all token symbols that have a config entry for the given chain.
 */
function getTokensForChain(chain) {
  return Object.entries(RATE_TOKENS)
    .filter(([, entry]) => entry[chain] != null)
    .map(([symbol]) => symbol);
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      tokens:       { type: 'string' },
      chain:        { type: 'string' },
      'start-block': { type: 'string' },
      'end-block':   { type: 'string' },
    },
  });

  const chain = args.chain || 'mainnet';
  const startBlock = parseInt(args['start-block'], 10);
  const endBlock = parseInt(args['end-block'], 10);

  if (isNaN(startBlock) || isNaN(endBlock) || startBlock >= endBlock) {
    console.error('Usage: node simulation/collectRaw/fetchExchangeRates.js [--chain <chain>] --tokens wstETH,rETH --start-block <N> --end-block <N>');
    console.error('  --start-block and --end-block are required (start < end)');
    process.exit(1);
  }

  const tokens = args.tokens
    ? args.tokens.split(',').map(t => t.trim()).filter(Boolean)
    : getTokensForChain(chain);

  if (tokens.length === 0) {
    console.error(`No yield tokens configured for chain '${chain}' in RATE_TOKENS registry`);
    process.exit(1);
  }

  console.log(`\nFetching exchange rates`);
  console.log(`  Chain: ${chain}`);
  console.log(`  Tokens: ${tokens.join(', ')}`);
  console.log(`  Block range: ${startBlock} - ${endBlock} (~${(endBlock - startBlock).toLocaleString()} blocks)`);

  const rpc = rpcUrl[chain];
  if (!rpc) {
    console.error(`Set RPC_URL_${chain.toUpperCase()} in .env`);
    process.exit(1);
  }

  const provider = new ethers.JsonRpcProvider(rpc);
  const startTime = Date.now();

  await collectExchangeRates(provider, tokens, startBlock, endBlock, { chain });

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\nCompleted in ${elapsed}s`);
}

main().catch(err => {
  console.error(err.message || err);
  process.exit(1);
});
