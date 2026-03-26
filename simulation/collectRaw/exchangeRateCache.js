/**
 * Collect historical exchange rates for yield-bearing tokens via archive Multicall3.
 *
 * Batches all token rate calls at each sampled block (~2 hours apart, chain-adjusted).
 * Output: NDJSON files under simulation/snapshots/rates/mainnet_rate_{token}.ndjson
 */

import fs from 'fs';
import path from 'path';
import { multicall } from '../../services/multicall.js';
import { retry } from '../../services/retry.js';
import { avgBlockTimeMs, chainId } from '../../config/chains.js';
import { RATE_TOKENS, isYieldToken, getRateTokenConfig } from '../../config/rateTokens.js';

const RATES_DIR = path.resolve(import.meta.dirname, '../snapshots/rates');
const SAMPLE_TARGET_MS = 7_200_000; // 2 hours
const chainIds = { mainnet: chainId.ethereum, base: chainId.base, arbitrum: chainId.arbitrum };
const CHUNK_SIZE = 50; // blocks per sequential batch (avoid overwhelming archive RPC)
const RETRY_OPTS = { retries: 5, delayMs: 500, factor: 2 };

/**
 * Returns the NDJSON path for a given token symbol and chain.
 * @param {string} token
 * @param {string} [chain='mainnet']
 * @returns {string}
 */
export function rateFilePath(token, chain = 'mainnet') {
  return path.join(RATES_DIR, `${chain}_rate_${token}.ndjson`);
}

// Re-export so existing simulation consumers don't break
export { isYieldToken };

/**
 * Compute sample interval in blocks for a chain (~2 hours).
 * @param {string} chain - 'mainnet', 'base', or 'arbitrum'
 * @returns {number}
 */
function getSampleInterval(chain) {
  const blockTime = avgBlockTimeMs[chainIds[chain]];
  if (!blockTime) throw new Error(`No block time for chain ${chain}`);
  return Math.ceil(SAMPLE_TARGET_MS / blockTime);
}

/**
 * Build the list of sampled block numbers.
 */
function sampleBlocks(startBlock, endBlock, interval) {
  // Align to multiples of interval from block 0 so samples are deterministic
  // regardless of which startBlock is requested (enables cache reuse across ranges)
  const alignedStart = Math.ceil(startBlock / interval) * interval;
  const blocks = [];
  for (let b = alignedStart; b <= endBlock; b += interval) {
    blocks.push(b);
  }
  return blocks;
}

/**
 * Normalize a raw bigint rate value to a JS number.
 * For LBTC (Chainlink), extract the answer at the configured index.
 */
function normalizeRate(raw, tokenCfg) {
  let value;
  if (tokenCfg.answerIndex != null) {
    // Multicall returns a Result (tuple); extract the answer element
    value = raw[tokenCfg.answerIndex];
  } else {
    value = raw;
  }
  const rate = Number(value) / Math.pow(10, tokenCfg.decimals);
  if (!Number.isFinite(rate) || rate <= 0) return null;
  return rate;
}

/**
 * Fetch rates for on-chain tokens across a block range using Multicall3 with blockTag.
 * Processes blocks sequentially in chunks to avoid overwhelming the archive RPC.
 *
 * @param {import('ethers').Provider} provider
 * @param {string[]} onChainTokens - Token symbols (excluding wstETH)
 * @param {number[]} blocks - Sampled block numbers
 * @returns {Map<string, Array<{blockNumber: number, rate: number}>>}
 */
async function fetchOnChainRates(provider, onChainTokens, blocks, chain = 'mainnet') {
  const results = new Map();
  for (const token of onChainTokens) {
    results.set(token, []);
  }
  let hadSuccess = false;

  for (let i = 0; i < blocks.length; i += CHUNK_SIZE) {
    const chunk = blocks.slice(i, i + CHUNK_SIZE);

    if (i > 0 && i % (CHUNK_SIZE * 10) === 0) {
      console.log(`  [ExchangeRateCache] Progress: ${i}/${blocks.length} blocks sampled`);
    }

    for (const blockNum of chunk) {
      // Build multicall calls for all on-chain tokens at this block
      const calls = onChainTokens.map(token => {
        const cfg = getRateTokenConfig(token, chain);
        return {
          name: token,
          target: cfg.rateSource,
          abi: cfg.abi,
          method: cfg.method,
          args: cfg.args || [],
          allowFailure: true,
        };
      });

      try {
        const { values, errors } = await retry(
          () => multicall(provider, calls, {
            blockTag: blockNum,
            context: `RateCache@${blockNum}`,
            logErrors: false,
          }),
          { ...RETRY_OPTS, label: `[ExchangeRateCache] multicall@${blockNum}` },
        );

        for (const token of onChainTokens) {
          if (errors[token]) continue; // pre-deployment or reverted
          const raw = values[token];
          if (raw == null) continue;
          const rate = normalizeRate(raw, getRateTokenConfig(token, chain));
          if (rate == null) continue;
          results.get(token).push({ blockNumber: blockNum, rate });
          hadSuccess = true;
        }
      } catch (err) {
        if (hadSuccess) {
          console.warn(`[ExchangeRateCache] multicall failed at block ${blockNum} after prior successes: ${err.message}`);
        }
      }
    }
  }

  return results;
}

/**
 * Write rate records to NDJSON file for a single token.
 * @param {string} token
 * @param {Array<{blockNumber: number, rate: number}>} records
 */
function writeRateFile(token, records, chain = 'mainnet') {
  if (records.length === 0) return;

  fs.mkdirSync(RATES_DIR, { recursive: true });
  const filePath = rateFilePath(token, chain);

  const lines = records.map(r => JSON.stringify(r)).join('\n') + '\n';
  fs.writeFileSync(filePath, lines);
  console.log(`[ExchangeRateCache] Wrote ${records.length} records to ${path.basename(filePath)}`);
}

/**
 * Collect historical exchange rates for yield-bearing tokens.
 *
 * @param {import('ethers').Provider} provider - Ethers JSON-RPC provider (archive node)
 * @param {string[]} tokens - Token symbols from RATE_TOKENS (e.g., ['wstETH', 'rETH'])
 * @param {number} startBlock - Start of block range
 * @param {number} endBlock - End of block range
 * @param {Object} [opts]
 * @param {string} [opts.chain='mainnet'] - Chain name for sample interval calculation
 */
export async function collectExchangeRates(provider, tokens, startBlock, endBlock, opts = {}) {
  const chain = opts.chain || 'mainnet';
  // Validate tokens exist for this chain
  const invalid = tokens.filter(t => !getRateTokenConfig(t, chain));
  if (invalid.length > 0) {
    throw new Error(`Unknown tokens for chain ${chain}: ${invalid.join(', ')}. Valid: ${Object.keys(RATE_TOKENS).join(', ')}`);
  }

  const sampleInterval = getSampleInterval(chain);
  const sampledBlocks = sampleBlocks(startBlock, endBlock, sampleInterval);
  console.log(`[ExchangeRateCache] Block range ${startBlock} - ${endBlock}, ${sampledBlocks.length} samples (every ${sampleInterval} blocks, ~2h)`);
  console.log(`[ExchangeRateCache] Tokens: ${tokens.join(', ')}`);

  // Fetch on-chain rates via multicall
  console.log(`[ExchangeRateCache] Fetching on-chain rates for: ${tokens.join(', ')}`);
  const results = await fetchOnChainRates(provider, tokens, sampledBlocks, chain);

  // Write results
  for (const token of tokens) {
    writeRateFile(token, results.get(token) || [], chain);
  }

  // Summary
  const summary = tokens.map(t => {
    const count = results.get(t)?.length || 0;
    return `${t}: ${count}`;
  });
  console.log(`[ExchangeRateCache] Done. ${summary.join(', ')}`);
}
