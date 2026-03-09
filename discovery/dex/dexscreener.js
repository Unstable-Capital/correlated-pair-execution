/**
 * DexScreener DEX liquidity lookup — supplementary data source for pair discovery.
 *
 * NOT a DEX adapter (doesn't implement IDexAdapter). Instead, this fetches
 * pool/liquidity data from the DexScreener API to provide a cross-protocol
 * liquidity overview for each discovered pair.
 *
 * API: https://api.dexscreener.com
 * Key endpoint: GET /tokens/v1/{chainId}/{tokenAddress}
 * Rate limit: 300 req/min — generous, but we add 200ms between requests.
 * No API key required.
 *
 * Response structure:
 *   { pairs: [{ chainId, dexId, pairAddress, baseToken, quoteToken,
 *               liquidity: { usd }, volume: { h24 }, priceUsd }] }
 */

import https from 'node:https';
import { pairKey } from './common.js';

const BASE_URL = 'https://api.dexscreener.com';

/**
 * Map internal chain names to DexScreener chain identifiers.
 */
const CHAIN_TO_DEXSCREENER = {
  mainnet: 'ethereum',
  ethereum: 'ethereum',
  base: 'base',
  arbitrum: 'arbitrum',
};

/**
 * Map our DEX adapter names to DexScreener dexId values.
 * DexScreener uses lowercase identifiers like 'uniswap', 'aerodrome', etc.
 */
const ADAPTER_TO_DEXSCREENER = {
  'uniswap-v3':        ['uniswap'],
  'uniswap-v2-family': ['uniswap'],
  'uniswap-v4':        ['uniswap'],
  'sushiswap':         ['sushiswap'],
  'aerodrome':         ['aerodrome'],
  'pancakeswap-v3':    ['pancakeswap'],
  'camelot':           ['camelot'],
  'curve':             ['curve'],
  'fluid-dex':         ['fluid'],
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
 * Sleep for a given number of milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Per-token response cache. Many pairs share WETH, USDC, etc.
 * Key: `${chainId}:${tokenAddress}`, value: array of pair objects.
 * @type {Map<string, Object[]>}
 */
const tokenCache = new Map();

/**
 * Fetch all pairs for a token on a given DexScreener chain.
 * Results are cached per token+chain for the lifetime of the process.
 *
 * @param {string} dexScreenerChain - DexScreener chain identifier (e.g., 'base', 'ethereum')
 * @param {string} tokenAddress - Token contract address
 * @returns {Promise<Object[]>} Array of pair objects from DexScreener
 */
async function fetchTokenPairs(dexScreenerChain, tokenAddress) {
  const cacheKey = `${dexScreenerChain}:${tokenAddress.toLowerCase()}`;
  if (tokenCache.has(cacheKey)) {
    return tokenCache.get(cacheKey);
  }

  const url = `${BASE_URL}/tokens/v1/${dexScreenerChain}/${tokenAddress}`;
  const data = await fetchJson(url);

  // DexScreener returns an array of pairs directly at top level
  const pairs = Array.isArray(data) ? data : (data?.pairs ?? []);
  tokenCache.set(cacheKey, pairs);
  return pairs;
}

/**
 * @typedef {Object} DexScreenerPoolInfo
 * @property {string} dexId - DexScreener DEX identifier (e.g., 'uniswap', 'aerodrome')
 * @property {string} pairAddress - Pool/pair contract address
 * @property {Object} baseToken - { address, symbol, name }
 * @property {Object} quoteToken - { address, symbol, name }
 * @property {number|null} liquidityUsd - Liquidity in USD
 * @property {number|null} volumeH24 - 24h volume in USD
 * @property {string|null} priceUsd - Current price in USD
 * @property {string|null} url - DexScreener URL for the pair
 */

/**
 * @typedef {Object} DexScreenerComparison
 * @property {number} totalTvlUsd - Total liquidity across all pools
 * @property {number} poolCount - Number of pools found
 * @property {DexScreenerPoolInfo[]} pools - ALL pools with full data
 * @property {string[]} uncoveredProtocols - DEXes we don't have adapters for
 */

/**
 * Build a set of DexScreener dexId values that our on-chain adapters cover.
 * @param {string[]} dexAdapterNames - Names from our DEX adapter results
 * @returns {Set<string>}
 */
function coveredDexIds(dexAdapterNames) {
  const covered = new Set();
  for (const name of dexAdapterNames) {
    const mapped = ADAPTER_TO_DEXSCREENER[name];
    if (mapped) {
      for (const id of mapped) covered.add(id);
    } else {
      // Fallback: use the adapter name directly
      covered.add(name);
    }
  }
  return covered;
}

/**
 * Check if a DexScreener pair matches a specific token pair.
 * Both tokens must appear in the pair's baseToken/quoteToken.
 *
 * @param {Object} dsPair - DexScreener pair object
 * @param {string} addr0 - Lowercase address of token0
 * @param {string} addr1 - Lowercase address of token1
 * @returns {boolean}
 */
function pairMatchesTokens(dsPair, addr0, addr1) {
  const base = dsPair.baseToken?.address?.toLowerCase();
  const quote = dsPair.quoteToken?.address?.toLowerCase();
  if (!base || !quote) return false;

  return (base === addr0 && quote === addr1) ||
         (base === addr1 && quote === addr0);
}

/**
 * Fetch DexScreener pool data for a set of correlated pairs on a given chain.
 *
 * For each correlated pair, fetches pools for token0, then filters to those
 * paired with token1. Caches per-token responses so shared tokens (WETH, USDC)
 * are only fetched once.
 *
 * @param {import('../correlation.js').CorrelatedPair[]} pairs - Correlated token pairs
 * @param {string} chain - Internal chain name (e.g., 'base', 'mainnet', 'arbitrum')
 * @param {string[]} dexAdapterNames - Names of on-chain DEX adapters we already used
 * @returns {Promise<Map<string, DexScreenerComparison>>} Map from pairKey to comparison data
 */
export async function fetchDexScreenerComparison(pairs, chain, dexAdapterNames) {
  const dexScreenerChain = CHAIN_TO_DEXSCREENER[chain];
  if (!dexScreenerChain) {
    console.warn(`[DexScreener] No chain mapping for "${chain}", skipping`);
    return new Map();
  }

  // Collect unique token addresses to fetch
  const uniqueTokens = new Set();
  for (const pair of pairs) {
    uniqueTokens.add(pair.token0.address.toLowerCase());
    uniqueTokens.add(pair.token1.address.toLowerCase());
  }

  // Fetch all unique tokens with rate-limiting (200ms between requests)
  let fetchCount = 0;
  for (const tokenAddr of uniqueTokens) {
    const cacheKey = `${dexScreenerChain}:${tokenAddr}`;
    if (tokenCache.has(cacheKey)) continue;

    try {
      if (fetchCount > 0) await sleep(200);
      await fetchTokenPairs(dexScreenerChain, tokenAddr);
      fetchCount++;
    } catch (err) {
      console.warn(`[DexScreener] Failed to fetch token ${tokenAddr}: ${err.message}`);
      // Cache empty result to avoid retrying
      tokenCache.set(cacheKey, []);
      fetchCount++;
    }
  }

  console.log(`[DexScreener] Fetched ${fetchCount} token endpoints (${tokenCache.size} cached)`);

  const covered = coveredDexIds(dexAdapterNames);
  const result = new Map();

  for (const pair of pairs) {
    const key = pairKey(pair);
    const addr0 = pair.token0.address.toLowerCase();
    const addr1 = pair.token1.address.toLowerCase();

    // Get all pairs for token0 and filter to those matching token1
    const token0Pairs = tokenCache.get(`${dexScreenerChain}:${addr0}`) ?? [];
    const token1Pairs = tokenCache.get(`${dexScreenerChain}:${addr1}`) ?? [];

    // Combine and deduplicate by pairAddress
    const seen = new Set();
    const matching = [];

    for (const dsPair of [...token0Pairs, ...token1Pairs]) {
      if (!pairMatchesTokens(dsPair, addr0, addr1)) continue;
      const pa = dsPair.pairAddress?.toLowerCase();
      if (!pa || seen.has(pa)) continue;
      seen.add(pa);
      matching.push(dsPair);
    }

    if (matching.length === 0) continue;

    // Sort by liquidity descending
    matching.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));

    const totalTvlUsd = matching.reduce((sum, p) => sum + (p.liquidity?.usd ?? 0), 0);

    // Build full pool list with all relevant data
    const pools = matching.map((p) => ({
      dexId: p.dexId,
      pairAddress: p.pairAddress,
      baseToken: {
        address: p.baseToken?.address ?? null,
        symbol: p.baseToken?.symbol ?? null,
        name: p.baseToken?.name ?? null,
      },
      quoteToken: {
        address: p.quoteToken?.address ?? null,
        symbol: p.quoteToken?.symbol ?? null,
        name: p.quoteToken?.name ?? null,
      },
      liquidityUsd: p.liquidity?.usd ?? null,
      volumeH24: p.volume?.h24 ?? null,
      priceUsd: p.priceUsd ?? null,
      url: p.url ?? null,
    }));

    // Find DEXes with significant liquidity ($100K+) that we don't cover
    const uncoveredMap = new Map(); // dexId -> totalLiquidity
    for (const p of matching) {
      if (!covered.has(p.dexId)) {
        const prev = uncoveredMap.get(p.dexId) ?? 0;
        uncoveredMap.set(p.dexId, prev + (p.liquidity?.usd ?? 0));
      }
    }

    const uncoveredProtocols = [...uncoveredMap.entries()]
      .filter(([, tvl]) => tvl >= 100_000)
      .sort(([, a], [, b]) => b - a)
      .map(([name, tvl]) => `${name} ($${formatCompact(tvl)})`);

    result.set(key, {
      totalTvlUsd,
      poolCount: matching.length,
      pools,
      uncoveredProtocols,
    });
  }

  console.log(`[DexScreener] Matched ${result.size}/${pairs.length} pairs with pool data`);
  return result;
}

/**
 * Format a USD value compactly (e.g., 1234567 -> "1.23M").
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
 * Clear the token cache. Useful for testing.
 */
export function clearCache() {
  tokenCache.clear();
}
