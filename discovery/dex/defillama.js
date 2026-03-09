/**
 * DeFiLlama DEX TVL lookup — supplementary data source for pair discovery.
 *
 * NOT a DEX adapter (doesn't implement IDexAdapter). Instead, this fetches
 * aggregate pool/TVL data from the DeFiLlama yields API to provide a
 * cross-protocol liquidity overview for each discovered pair.
 *
 * The yields API returns ~19K pools across all chains and protocols.
 * We fetch once, cache for the duration of a discovery run, and filter
 * by chain + token pair.
 *
 * API: https://yields.llama.fi/pools
 * Each pool has: chain, project, symbol, tvlUsd, apy, underlyingTokens[], exposure
 */

import https from 'node:https';
import { pairKey } from './common.js';

const YIELDS_URL = 'https://yields.llama.fi/pools';

/**
 * Map internal chain names to DeFiLlama chain names.
 * DeFiLlama uses title-case chain names.
 */
const CHAIN_NAME_MAP = {
  base: 'Base',
  mainnet: 'Ethereum',
  ethereum: 'Ethereum',
  arbitrum: 'Arbitrum',
};

/**
 * Fetch JSON from a URL using native https.
 * Returns parsed JSON or throws on failure.
 *
 * @param {string} url
 * @param {number} [timeoutMs=30000]
 * @returns {Promise<Object>}
 */
function fetchJson(url, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume(); // drain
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
 * Cached pool data. Set once per process via fetchDefiLlamaPools().
 * @type {{ pools: Object[], fetchedAt: number } | null}
 */
let poolCache = null;

/**
 * Fetch all pools from DeFiLlama yields API.
 * Caches the result for the lifetime of the process (suitable for a single
 * discovery run). The response is ~5MB.
 *
 * @returns {Promise<Object[]>} Array of pool objects
 */
async function fetchAllPools() {
  if (poolCache !== null) {
    return poolCache.pools;
  }

  const data = await fetchJson(YIELDS_URL);

  if (!data || data.status !== 'success' || !Array.isArray(data.data)) {
    throw new Error(`Unexpected DeFiLlama response: status=${data?.status}, data type=${typeof data?.data}`);
  }

  poolCache = { pools: data.data, fetchedAt: Date.now() };
  console.log(`[DeFiLlama] Fetched ${data.data.length} pools from yields API`);
  return data.data;
}

/**
 * Build a token address lookup set from a correlated pair (lowercase).
 * @param {import('../correlation.js').CorrelatedPair} pair
 * @returns {{ addr0: string, addr1: string, sym0: string, sym1: string }}
 */
function pairTokenInfo(pair) {
  return {
    addr0: pair.token0.address.toLowerCase(),
    addr1: pair.token1.address.toLowerCase(),
    sym0: pair.token0.symbol.toUpperCase(),
    sym1: pair.token1.symbol.toUpperCase(),
  };
}

/**
 * Check if a DeFiLlama pool matches a token pair.
 *
 * Matching strategy (in order of preference):
 * 1. underlyingTokens addresses — most reliable, but not always populated
 * 2. symbol field — contains hyphen-separated token symbols (e.g., "WETH-WSTETH")
 *
 * Supports multi-coin pools (e.g., 3pool: DAI/USDC/USDT) — a pool matches
 * if BOTH pair tokens appear in its underlying tokens or symbol parts.
 * Only multi-exposure pools are considered.
 *
 * @param {Object} pool - DeFiLlama pool object
 * @param {{ addr0: string, addr1: string, sym0: string, sym1: string }} tokenInfo
 * @returns {boolean}
 */
function poolMatchesPair(pool, tokenInfo) {
  // Only consider multi-asset pools (pairs/LPs)
  if (pool.exposure !== 'multi') return false;

  // Strategy 1: Match by underlyingTokens addresses (most reliable)
  // Supports both 2-coin pools and multi-coin pools (e.g., 3pool: DAI/USDC/USDT).
  // A multi-coin pool matches if BOTH pair tokens appear in its underlying list.
  const underlying = pool.underlyingTokens;
  if (Array.isArray(underlying) && underlying.length >= 2) {
    const addrs = new Set(underlying.map((a) => a.toLowerCase()));
    if (addrs.has(tokenInfo.addr0) && addrs.has(tokenInfo.addr1)) {
      return true;
    }
  }

  // Strategy 2: Match by symbol (e.g., "WETH-WSTETH" or "DAI-USDC-USDT")
  // A pool matches if both pair token symbols appear in its symbol parts.
  const symbol = pool.symbol?.toUpperCase() ?? '';
  const parts = symbol.split('-');
  if (parts.length >= 2) {
    if (parts.includes(tokenInfo.sym0) && parts.includes(tokenInfo.sym1)) {
      return true;
    }
  }

  return false;
}

/**
 * @typedef {Object} DefiLlamaPoolInfo
 * @property {string} protocol - DeFiLlama project name (e.g., "uniswap-v3", "curve-dex")
 * @property {string} poolId - DeFiLlama pool UUID
 * @property {string} symbol - Pool symbol (e.g., "WETH-WSTETH")
 * @property {number} tvlUsd - Total value locked in USD
 * @property {number|null} apy - Pool APY (if available)
 * @property {string|null} poolMeta - Additional pool info (e.g., fee tier)
 */

/**
 * @typedef {Object} DefiLlamaComparison
 * @property {number} totalTvlUsd - Sum of TVL across all DeFiLlama pools for this pair
 * @property {number} poolCount - Number of pools found
 * @property {DefiLlamaPoolInfo[]} topPools - Top 5 pools by TVL
 * @property {string[]} uncoveredProtocols - Protocols with >$100K TVL that we don't have adapters for
 */

/**
 * Known DEX adapter protocol names mapped to their DeFiLlama project names.
 * Used to identify which DeFiLlama protocols we already cover with on-chain adapters.
 */
const ADAPTER_TO_DEFILLAMA = {
  'uniswap-v3':        ['uniswap-v3'],
  'uniswap-v2-family': ['uniswap-v2'],
  'uniswap-v4':        ['uniswap-v4'],
  'sushiswap':         ['sushiswap', 'sushiswap-v3'],
  'aerodrome':         ['aerodrome-v1', 'aerodrome-slipstream'],
  'pancakeswap-v3':    ['pancakeswap-amm-v3'],
  'camelot':           ['camelot-v3', 'camelot-v2'],
  'curve':             ['curve-dex'],
  'fluid-dex':         ['fluid-dex'],
};

/**
 * Build a set of DeFiLlama project names that our on-chain adapters cover.
 * @param {string[]} dexAdapterNames - Names from our DEX adapter results (e.g., 'uniswap-v3', 'aerodrome-stable')
 * @returns {Set<string>}
 */
function coveredProjects(dexAdapterNames) {
  const covered = new Set();
  for (const name of dexAdapterNames) {
    const mapped = ADAPTER_TO_DEFILLAMA[name];
    if (mapped) {
      for (const p of mapped) covered.add(p);
    } else {
      // Fallback: use the adapter name directly
      covered.add(name);
    }
  }
  return covered;
}

/**
 * Fetch DeFiLlama pool data for a set of correlated pairs on a given chain.
 *
 * @param {import('../correlation.js').CorrelatedPair[]} pairs - Correlated token pairs
 * @param {string} chain - Internal chain name (e.g., 'base', 'mainnet', 'arbitrum')
 * @param {string[]} dexAdapterNames - Names of on-chain DEX adapters we already used
 * @returns {Promise<Map<string, DefiLlamaComparison>>} Map from pairKey to comparison data
 */
export async function fetchDefiLlamaComparison(pairs, chain, dexAdapterNames) {
  const defillamaChain = CHAIN_NAME_MAP[chain];
  if (!defillamaChain) {
    console.warn(`[DeFiLlama] No chain mapping for "${chain}", skipping`);
    return new Map();
  }

  const allPools = await fetchAllPools();

  // Pre-filter to chain — reduces matching work significantly
  const chainPools = allPools.filter((p) => p.chain === defillamaChain);
  console.log(`[DeFiLlama] ${chainPools.length} pools on ${defillamaChain}`);

  const covered = coveredProjects(dexAdapterNames);
  const result = new Map();

  for (const pair of pairs) {
    const key = pairKey(pair);
    const tokenInfo = pairTokenInfo(pair);

    // Find all DeFiLlama pools matching this pair
    const matching = [];
    for (const pool of chainPools) {
      if (poolMatchesPair(pool, tokenInfo)) {
        matching.push(pool);
      }
    }

    if (matching.length === 0) continue;

    // Sort by TVL descending
    matching.sort((a, b) => (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0));

    const totalTvlUsd = matching.reduce((sum, p) => sum + (p.tvlUsd ?? 0), 0);

    // Top 5 pools
    const topPools = matching.slice(0, 5).map((p) => ({
      protocol: p.project,
      poolId: p.pool,
      symbol: p.symbol,
      tvlUsd: p.tvlUsd ?? 0,
      apy: p.apy ?? null,
      poolMeta: p.poolMeta ?? null,
    }));

    // Find protocols with significant TVL ($100K+) that we don't cover
    const uncoveredMap = new Map(); // project → totalTvl
    for (const pool of matching) {
      if (!covered.has(pool.project)) {
        const prev = uncoveredMap.get(pool.project) ?? 0;
        uncoveredMap.set(pool.project, prev + (pool.tvlUsd ?? 0));
      }
    }

    const uncoveredProtocols = [...uncoveredMap.entries()]
      .filter(([, tvl]) => tvl >= 100_000)
      .sort(([, a], [, b]) => b - a)
      .map(([name, tvl]) => `${name} ($${formatCompact(tvl)})`);

    result.set(key, {
      totalTvlUsd,
      poolCount: matching.length,
      topPools,
      uncoveredProtocols,
    });
  }

  console.log(`[DeFiLlama] Matched ${result.size}/${pairs.length} pairs with pool data`);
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
  poolCache = null;
}
