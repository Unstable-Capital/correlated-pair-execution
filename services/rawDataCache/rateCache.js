/**
 * Generic historical exchange rate cache.
 * Fetches rates via archive Multicall3 and stores as NDJSON under raw_data/.
 *
 * Uses a Set-based approach: on each run, loads all existing block numbers from
 * the NDJSON file, computes desired sample blocks, and fetches only blocks not
 * already in the Set. This eliminates false cache hits from range-based meta
 * that can mask silent fetch failures / sparse data.
 *
 * Replaces lidoCache.js with support for any token in RATE_TOKENS registry.
 */

import fs from 'fs';
import path from 'path';
import { multicall } from '../multicall.js';
import { retry } from '../retry.js';
import { RATE_TOKENS, getRateTokenConfig } from '../../config/rateTokens.js';
import { avgBlockTimeMs, chainId } from '../../config/chains.js';
import {
  RAW_DATA_DIR, loadNdjson, appendNdjson, withSerialization,
} from './helpers.js';

// ── Constants ──

/** Target sample interval: ~2 hours in milliseconds. */
const SAMPLE_TARGET_MS = 7_200_000;

/** Sequential blocks per multicall batch (avoid overwhelming archive RPC). */
const CHUNK_SIZE = 50;

const RETRY_OPTS = { retries: 5, delayMs: 500, factor: 2 };

const chainIds = { mainnet: chainId.ethereum, base: chainId.base, arbitrum: chainId.arbitrum };

/** Singleton pending promises keyed by `{chain}:{symbol}`. */
const _pending = new Map();

// ── Helpers ──

/**
 * Compute sample interval in blocks for a chain (~2 hours).
 * @param {string} chain
 * @returns {number}
 */
function getSampleInterval(chain) {
  const blockTime = avgBlockTimeMs[chainIds[chain]];
  if (!blockTime) throw new Error(`No block time for chain ${chain}`);
  return Math.ceil(SAMPLE_TARGET_MS / blockTime);
}

/**
 * Build the list of sampled block numbers between start and end.
 * @param {number} startBlock
 * @param {number} endBlock
 * @param {number} interval
 * @returns {number[]}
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
 * Handles Chainlink-style multi-return values via answerIndex.
 * @param {*} raw
 * @param {Object} tokenCfg
 * @returns {number|null}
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
 * Fetch rates for a single token across a set of sampled blocks via archive Multicall3.
 * Processes blocks sequentially in chunks to avoid overwhelming the archive RPC.
 *
 * @param {import('ethers').Provider} provider
 * @param {string} symbol
 * @param {number[]} blocks
 * @returns {Promise<Array<{blockNumber: number, rate: number}>>}
 */
async function fetchRatesForBlocks(provider, symbol, blocks, chain = 'mainnet') {
  const cfg = getRateTokenConfig(symbol, chain);
  if (!cfg) throw new Error(`Unknown rate token: ${symbol} on chain ${chain}`);

  const records = [];
  let hadSuccess = false;

  for (let i = 0; i < blocks.length; i += CHUNK_SIZE) {
    const chunk = blocks.slice(i, i + CHUNK_SIZE);

    if (i > 0 && i % (CHUNK_SIZE * 10) === 0) {
      console.log(`  [RateCache] ${symbol} progress: ${i}/${blocks.length} blocks sampled`);
    }

    for (const blockNum of chunk) {
      const calls = [{
        name: symbol,
        target: cfg.rateSource,
        abi: cfg.abi,
        method: cfg.method,
        args: cfg.args || [],
        allowFailure: true,
      }];

      try {
        const { values, errors } = await retry(
          () => multicall(provider, calls, {
            blockTag: blockNum,
            context: `RateCache@${blockNum}`,
            logErrors: false,
          }),
          { ...RETRY_OPTS, label: `[RateCache] multicall@${blockNum}` },
        );

        if (errors[symbol]) continue; // pre-deployment or reverted
        const raw = values[symbol];
        if (raw == null) continue;
        const rate = normalizeRate(raw, cfg);
        if (rate == null) continue;
        records.push({ blockNumber: blockNum, rate });
        hadSuccess = true;
      } catch (err) {
        if (hadSuccess) {
          console.warn(`[RateCache] multicall failed at block ${blockNum} after prior successes: ${err.message}`);
        }
      }
    }
  }

  return records;
}

// ── Public API ──

/**
 * Path to rate NDJSON file for a given chain and symbol.
 * @param {string} chain
 * @param {string} symbol
 * @returns {string} e.g., 'raw_data/mainnet_rate_wstETH.ndjson'
 */
export function rateCachePath(chain, symbol) {
  fs.mkdirSync(RAW_DATA_DIR, { recursive: true });
  return path.join(RAW_DATA_DIR, `${chain}_rate_${symbol}.ndjson`);
}

/**
 * Ensure historical rate data is cached for a given token.
 * Fetches missing block ranges via archive Multicall3.
 * Serialized: concurrent calls for the same chain+symbol await the pending operation.
 *
 * @param {string} symbol - Token symbol from RATE_TOKENS
 * @param {number} startBlock - Desired start block
 * @param {number} endBlock - Desired end block
 * @param {string} chain - Chain name (default 'mainnet')
 * @param {import('ethers').Provider} provider - Archive-capable provider
 * @returns {Promise<void>}
 */
export async function ensureRateCached(symbol, startBlock, endBlock, chain = 'mainnet', provider) {
  const key = `${chain}:${symbol}`;
  await withSerialization(_pending, key, () =>
    _ensureRateCachedInner(symbol, startBlock, endBlock, chain, provider),
  );
}

async function _ensureRateCachedInner(symbol, startBlock, endBlock, chain, provider) {
  if (!getRateTokenConfig(symbol, chain)) {
    throw new Error(`Unknown rate token: ${symbol} on chain ${chain}. Valid: ${Object.keys(RATE_TOKENS).join(', ')}`);
  }

  const ndjsonPath = rateCachePath(chain, symbol);
  const sampleInterval = getSampleInterval(chain);

  // Build Set of block numbers that already have data on disk
  const existingBlocks = new Set();
  for (const r of await loadNdjson(ndjsonPath)) existingBlocks.add(r.blockNumber);

  // Compute desired sample blocks and subtract those already cached
  const desiredBlocks = sampleBlocks(startBlock, endBlock, sampleInterval);
  const missingBlocks = desiredBlocks.filter(b => !existingBlocks.has(b));

  if (missingBlocks.length === 0) {
    console.log(`[RateCache] Cache hit for ${symbol} on ${chain} (${existingBlocks.size} records, ${desiredBlocks.length} desired, 0 missing)`);
    return;
  }

  console.log(`[RateCache] ${symbol} on ${chain}: ${desiredBlocks.length} desired, ${existingBlocks.size} cached, ${missingBlocks.length} to fetch (every ${sampleInterval} blocks)`);

  const records = await fetchRatesForBlocks(provider, symbol, missingBlocks, chain);

  if (records.length > 0) {
    appendNdjson(ndjsonPath, records);
  }

  const totalRecords = existingBlocks.size + records.length;
  const fetchedButFailed = missingBlocks.length - records.length;
  if (fetchedButFailed > 0) {
    console.warn(`[RateCache] ${symbol} on ${chain}: ${fetchedButFailed}/${missingBlocks.length} blocks returned no data (pre-deployment or RPC errors)`);
  }

  console.log(`[RateCache] Done: ${symbol} on ${chain}, ${totalRecords} total records (${records.length} new)`);
}

/**
 * Read cached rate data for a token within a block range.
 * Returns sorted array of { blockNumber, rate } records.
 *
 * @param {string} symbol
 * @param {number} startBlock
 * @param {number} endBlock
 * @param {string} chain
 * @returns {Promise<Array<{blockNumber: number, rate: number}>>}
 */
export async function readCachedRate(symbol, startBlock, endBlock, chain = 'mainnet') {
  const ndjsonPath = rateCachePath(chain, symbol);
  const all = await loadNdjson(ndjsonPath);
  return all
    .filter(r => r.blockNumber >= startBlock && r.blockNumber <= endBlock)
    .sort((a, b) => a.blockNumber - b.blockNumber);
}
