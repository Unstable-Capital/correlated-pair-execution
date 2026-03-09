/**
 * GeckoTerminal DEX liquidity lookup — supplementary data source for pair discovery.
 *
 * NOT a DEX adapter (doesn't implement IDexAdapter). Instead, this fetches
 * per-token pool data from the GeckoTerminal API to provide a cross-protocol
 * liquidity overview for each discovered pair.
 *
 * API: https://api.geckoterminal.com/api/v2
 * Key endpoint: GET /networks/{network}/tokens/{address}/pools
 * Rate limit: 30 req/min per IP — we add delays between requests.
 * No API key needed.
 *
 * Multi-IP support: Set BIND_ADDRS=ip1,ip2 to round-robin requests across
 * multiple outbound IPs (each gets its own rate limiter at 30 req/min).
 * This requires LD_PRELOAD=/usr/local/lib/bind.so for syscall-level binding.
 * If not set, uses default outbound IP with a single rate limiter.
 */

import https from 'node:https';
import { pairKey } from './common.js';

const BASE_URL = 'https://api.geckoterminal.com/api/v2';

/**
 * Map internal chain names to GeckoTerminal network identifiers.
 */
const CHAIN_TO_NETWORK = {
  mainnet: 'eth',
  ethereum: 'eth',
  base: 'base',
  arbitrum: 'arbitrum',
};

/**
 * Map our DEX adapter names to GeckoTerminal DEX IDs.
 * GeckoTerminal uses IDs like "uniswap_v3_base", "uniswap_v3_eth", etc.
 * We map to base prefixes and match with startsWith().
 */
const ADAPTER_TO_GECKO = {
  'uniswap-v3':        ['uniswap_v3'],
  'uniswap-v2-family': ['uniswap_v2'],
  'uniswap-v4':        ['uniswap_v4'],
  'sushiswap':         ['sushiswap', 'sushiswap_v3'],
  'aerodrome':         ['aerodrome', 'aerodrome_slipstream'],
  'pancakeswap-v3':    ['pancakeswap_v3'],
  'camelot':           ['camelot_v3', 'camelot_v2', 'camelot'],
  'curve':             ['curve'],
  'fluid-dex':         ['fluid'],
};

/**
 * Rate limiter: ensures at least `intervalMs` between calls.
 */
class RateLimiter {
  constructor(intervalMs) {
    this.intervalMs = intervalMs;
    this.lastCall = 0;
  }

  async wait() {
    const now = Date.now();
    const elapsed = now - this.lastCall;
    if (elapsed < this.intervalMs) {
      await new Promise((resolve) => setTimeout(resolve, this.intervalMs - elapsed));
    }
    this.lastCall = Date.now();
  }
}

/**
 * Round-robin IP slot: pairs an IP label with its own rate limiter.
 * Each IP gets 30 req/min independently.
 */
class IpSlot {
  constructor(label) {
    this.label = label;
    this.limiter = new RateLimiter(2000); // 30 req/min per IP
  }
}

/**
 * Build IP slots from BIND_ADDRS env var (comma-separated IPs).
 * Falls back to a single default slot if not set.
 */
function buildIpSlots() {
  const addrs = process.env.BIND_ADDRS;
  if (addrs) {
    const ips = addrs.split(',').map((s) => s.trim()).filter(Boolean);
    if (ips.length > 0) {
      console.log(`[GeckoTerminal] Round-robin across ${ips.length} IPs: ${ips.join(', ')}`);
      return ips.map((ip) => new IpSlot(ip));
    }
  }
  return [new IpSlot('default')];
}

const ipSlots = buildIpSlots();
let nextSlotIdx = 0;

/** Get the next IP slot in round-robin order. */
function nextSlot() {
  const slot = ipSlots[nextSlotIdx];
  nextSlotIdx = (nextSlotIdx + 1) % ipSlots.length;
  return slot;
}

/**
 * Fetch JSON from a URL using native https.
 * Handles GeckoTerminal rate limiting with retries.
 *
 * @param {string} url
 * @param {number} [timeoutMs=30000]
 * @returns {Promise<Object>}
 */
function fetchJson(url, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      timeout: timeoutMs,
      headers: { 'Accept': 'application/json' },
    }, (res) => {
      if (res.statusCode === 429) {
        res.resume();
        reject(new Error('RATE_LIMITED'));
        return;
      }

      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} from ${url}`));
        return;
      }

      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString()));
        } catch (err) {
          reject(new Error(`Failed to parse JSON from ${url}: ${err.message}`));
        }
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Timeout fetching ${url}`));
    });
  });
}

/**
 * Fetch JSON with per-IP rate limiting and retry on 429.
 * Round-robins across available IPs for maximum throughput.
 *
 * @param {string} url
 * @param {number} [maxRetries=4]
 * @returns {Promise<Object>}
 */
async function fetchWithRateLimit(url, maxRetries = 4) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const slot = nextSlot();
    await slot.limiter.wait();
    try {
      return await fetchJson(url);
    } catch (err) {
      if (err.message === 'RATE_LIMITED' && attempt < maxRetries) {
        const backoffMs = 5000 + attempt * 3000; // 5s, 8s, 11s, 14s
        console.warn(`[GeckoTerminal] Rate limited (IP: ${slot.label}), waiting ${backoffMs / 1000}s before retry ${attempt + 1}/${maxRetries}...`);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        continue;
      }
      throw err;
    }
  }
}

/**
 * Per-token pool cache. Keyed by `${network}:${address}`.
 * @type {Map<string, Object[]>}
 */
const poolCache = new Map();

/**
 * Fetch all pools for a given token on a network.
 * Follows pagination to get all pages (GeckoTerminal returns 20 per page).
 * Results are cached per token to avoid duplicate fetches (many pairs share WETH, etc.).
 *
 * @param {string} network - GeckoTerminal network ID (e.g., 'base', 'eth')
 * @param {string} tokenAddress - Token contract address
 * @returns {Promise<Object[]>} Array of pool objects from GeckoTerminal
 */
async function fetchTokenPools(network, tokenAddress) {
  const cacheKey = `${network}:${tokenAddress.toLowerCase()}`;
  if (poolCache.has(cacheKey)) {
    return poolCache.get(cacheKey);
  }

  const allPools = [];
  let page = 1;
  const maxPages = 5; // Cap pagination to avoid excessive requests

  while (page <= maxPages) {
    const url = `${BASE_URL}/networks/${network}/tokens/${tokenAddress}/pools?page=${page}`;
    try {
      const data = await fetchWithRateLimit(url);

      if (!data || !Array.isArray(data.data)) {
        break;
      }

      allPools.push(...data.data);

      // Check if there are more pages
      if (data.data.length < 20) break; // Less than a full page means no more
      page++;
    } catch (err) {
      if (page === 1) {
        console.warn(`[GeckoTerminal] Failed to fetch pools for ${tokenAddress}: ${err.message}`);
      }
      break;
    }
  }

  poolCache.set(cacheKey, allPools);
  return allPools;
}

/**
 * Extract pool info from a GeckoTerminal pool object.
 *
 * @param {Object} pool - GeckoTerminal pool data item
 * @returns {Object} Normalized pool info
 */
function extractPoolInfo(pool) {
  const attrs = pool.attributes ?? {};
  const dexId = pool.relationships?.dex?.data?.id ?? 'unknown';

  return {
    protocol: dexId,
    address: attrs.address ?? null,
    name: attrs.name ?? null,
    tvlUsd: parseFloat(attrs.reserve_in_usd) || 0,
    volume24h: parseFloat(attrs.volume_usd?.h24) || 0,
    poolCreatedAt: attrs.pool_created_at ?? null,
  };
}

/**
 * Check if a GeckoTerminal pool contains both tokens of a pair.
 * Uses the pool's token addresses from the relationships field.
 *
 * @param {Object} pool - GeckoTerminal pool data item
 * @param {string} addr0 - Lowercase token0 address
 * @param {string} addr1 - Lowercase token1 address
 * @returns {boolean}
 */
function poolContainsBothTokens(pool, addr0, addr1) {
  // GeckoTerminal pool IDs are formatted as "network_poolAddress"
  // Token addresses are in relationships or can be derived from the name
  // The most reliable approach: check the pool's token addresses from attributes
  const baseToken = pool.relationships?.base_token?.data?.id ?? '';
  const quoteToken = pool.relationships?.quote_token?.data?.id ?? '';

  // GeckoTerminal token IDs are formatted as "network_tokenAddress"
  const baseAddr = baseToken.split('_').slice(1).join('_').toLowerCase();
  const quoteAddr = quoteToken.split('_').slice(1).join('_').toLowerCase();

  return (baseAddr === addr0 && quoteAddr === addr1) ||
         (baseAddr === addr1 && quoteAddr === addr0);
}

/**
 * Build a set of GeckoTerminal DEX ID prefixes that our on-chain adapters cover.
 *
 * @param {string[]} dexAdapterNames - Names from our DEX adapter results
 * @returns {string[]} Array of GeckoTerminal DEX ID prefixes we cover
 */
function coveredDexPrefixes(dexAdapterNames) {
  const prefixes = [];
  for (const name of dexAdapterNames) {
    const mapped = ADAPTER_TO_GECKO[name];
    if (mapped) {
      prefixes.push(...mapped);
    } else {
      // Fallback: convert adapter name (e.g., "uniswap-v3" → "uniswap_v3")
      prefixes.push(name.replace(/-/g, '_'));
    }
  }
  return prefixes;
}

/**
 * Check if a GeckoTerminal DEX ID is covered by our adapters.
 *
 * @param {string} dexId - GeckoTerminal DEX ID (e.g., "uniswap_v3_base")
 * @param {string[]} prefixes - Covered DEX ID prefixes
 * @returns {boolean}
 */
function isDexCovered(dexId, prefixes) {
  return prefixes.some((prefix) => dexId.startsWith(prefix));
}

/**
 * @typedef {Object} GeckoTerminalPoolInfo
 * @property {string} protocol - GeckoTerminal DEX ID (e.g., "uniswap_v3_base")
 * @property {string|null} address - Pool contract address
 * @property {string|null} name - Pool name (e.g., "WETH / USDC 0.05%")
 * @property {number} tvlUsd - Reserve in USD
 * @property {number} volume24h - 24h volume in USD
 * @property {string|null} poolCreatedAt - ISO timestamp of pool creation
 */

/**
 * @typedef {Object} GeckoTerminalComparison
 * @property {number} totalTvlUsd - Sum of TVL across all GeckoTerminal pools for this pair
 * @property {number} poolCount - Number of pools found
 * @property {GeckoTerminalPoolInfo[]} pools - All pools with full data
 * @property {string[]} uncoveredProtocols - DEXes with >$100K TVL that we don't have adapters for
 */

/**
 * Fetch GeckoTerminal pool data for a set of correlated pairs on a given chain.
 *
 * Strategy: for each pair, fetch pools for token0, then filter to those
 * containing both token0 and token1. Token responses are cached so shared
 * tokens (e.g., WETH) are only fetched once.
 *
 * @param {import('../correlation.js').CorrelatedPair[]} pairs - Correlated token pairs
 * @param {string} chain - Internal chain name (e.g., 'base', 'mainnet', 'arbitrum')
 * @param {string[]} dexAdapterNames - Names of on-chain DEX adapters we already used
 * @returns {Promise<Map<string, GeckoTerminalComparison>>} Map from pairKey to comparison data
 */
export async function fetchGeckoTerminalComparison(pairs, chain, dexAdapterNames) {
  const network = CHAIN_TO_NETWORK[chain];
  if (!network) {
    console.warn(`[GeckoTerminal] No network mapping for "${chain}", skipping`);
    return new Map();
  }

  // Collect unique token addresses to fetch
  const uniqueTokens = new Set();
  for (const pair of pairs) {
    uniqueTokens.add(pair.token0.address.toLowerCase());
    uniqueTokens.add(pair.token1.address.toLowerCase());
  }

  console.log(`[GeckoTerminal] Fetching pools for ${uniqueTokens.size} unique tokens on ${network}...`);

  // Fetch pools for all unique tokens (cached per token)
  for (const tokenAddr of uniqueTokens) {
    await fetchTokenPools(network, tokenAddr);
  }

  console.log(`[GeckoTerminal] Token pool fetch complete (${poolCache.size} tokens cached)`);

  const coveredPrefixes = coveredDexPrefixes(dexAdapterNames);
  const result = new Map();

  for (const pair of pairs) {
    const key = pairKey(pair);
    const addr0 = pair.token0.address.toLowerCase();
    const addr1 = pair.token1.address.toLowerCase();

    // Get pools for token0 (smaller set to iterate), filter to those with both tokens
    const token0Pools = poolCache.get(`${network}:${addr0}`) ?? [];
    const matchingPools = [];

    for (const pool of token0Pools) {
      if (poolContainsBothTokens(pool, addr0, addr1)) {
        matchingPools.push(extractPoolInfo(pool));
      }
    }

    // Also check token1 pools for any we missed (pool might list token1 first)
    const token1Pools = poolCache.get(`${network}:${addr1}`) ?? [];
    const seenAddresses = new Set(matchingPools.map((p) => p.address?.toLowerCase()));

    for (const pool of token1Pools) {
      const info = extractPoolInfo(pool);
      if (info.address && seenAddresses.has(info.address.toLowerCase())) continue;
      if (poolContainsBothTokens(pool, addr0, addr1)) {
        matchingPools.push(info);
      }
    }

    if (matchingPools.length === 0) continue;

    // Sort by TVL descending
    matchingPools.sort((a, b) => b.tvlUsd - a.tvlUsd);

    const totalTvlUsd = matchingPools.reduce((sum, p) => sum + p.tvlUsd, 0);

    // Find protocols with significant TVL ($100K+) that we don't cover
    const uncoveredMap = new Map(); // dexId → totalTvl
    for (const pool of matchingPools) {
      if (!isDexCovered(pool.protocol, coveredPrefixes)) {
        const prev = uncoveredMap.get(pool.protocol) ?? 0;
        uncoveredMap.set(pool.protocol, prev + pool.tvlUsd);
      }
    }

    const uncoveredProtocols = [...uncoveredMap.entries()]
      .filter(([, tvl]) => tvl >= 100_000)
      .sort(([, a], [, b]) => b - a)
      .map(([name, tvl]) => `${name} ($${formatCompact(tvl)})`);

    result.set(key, {
      totalTvlUsd,
      poolCount: matchingPools.length,
      pools: matchingPools,
      uncoveredProtocols,
    });
  }

  console.log(`[GeckoTerminal] Matched ${result.size}/${pairs.length} pairs with pool data`);
  return result;
}

/**
 * Format a USD value compactly (e.g., 1234567 → "1.23M").
 * @param {number} value
 * @returns {string}
 */
function formatCompact(value) {
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(0)}K`;
  return value.toFixed(0);
}

/**
 * Clear the pool cache. Useful for testing.
 */
export function clearCache() {
  poolCache.clear();
}
