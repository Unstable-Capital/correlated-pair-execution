/**
 * Unified Balancer DEX adapter — handles both V2 and V3 pools.
 *
 * Makes a SINGLE Balancer API call per chain (no protocolVersion filter),
 * then splits results into V2 and V3 pools:
 *   - V2: poolId is bytes32 (66-char hex) → fetch on-chain reserves via Vault.getPoolTokens
 *   - V3: poolId is an address (42-char hex) → use API totalLiquidity + on-chain enrichment
 *
 * This avoids the rate-limit issue that occurred when V2 and V3 were separate
 * adapters hitting the same API concurrently.
 *
 * Vault addresses:
 *   V2: 0xBA12222222228d8Ba445958a75a0704d566BF2C8
 *   V3: 0xbA1333333333a1BA1108E8412f11850A5C319bA9
 */

import { ethers } from 'ethers';
import https from 'node:https';
import { multicall } from '../../services/multicall.js';
import { IDexAdapter } from './IDexAdapter.js';
import { pairKey } from './common.js';

const V2_VAULT = '0xBA12222222228d8Ba445958a75a0704d566BF2C8';
const V3_VAULT = '0xbA1333333333a1BA1108E8412f11850A5C319bA9';

const SUPPORTED_CHAINS = ['mainnet', 'ethereum', 'arbitrum', 'base'];

const CHAIN_TO_API = {
  mainnet: 'MAINNET',
  ethereum: 'MAINNET',
  arbitrum: 'ARBITRUM',
  base: 'BASE',
};

const API_URL = 'https://api-v3.balancer.fi/graphql';
const API_TIMEOUT_MS = 30000;

const V2_VAULT_ABI = [
  'function getPoolTokens(bytes32 poolId) view returns (address[] tokens, uint256[] balances, uint256 lastChangeBlock)',
];

const ERC20_ABI = ['function balanceOf(address account) view returns (uint256)'];

// ── Helpers ──────────────────────────────────────────────────────────────────

function swapFeeToBps(swapFee) {
  return Math.round(Number(swapFee) * 10000);
}

function bpsToPercent(bps) {
  const pct = bps / 100;
  return `${parseFloat(pct.toFixed(4))}%`;
}

/**
 * Execute a GraphQL query against the Balancer API using node:https.
 */
function balancerGraphQL(query, variables = {}) {
  const body = JSON.stringify({ query, variables });

  return new Promise((resolve, reject) => {
    const url = new URL(API_URL);
    const options = {
      hostname: url.hostname,
      path: url.pathname,
      method: 'POST',
      timeout: API_TIMEOUT_MS,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    };

    const req = https.request(options, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error(`Balancer API HTTP ${res.statusCode}`));
        return;
      }

      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString());
          if (parsed.errors?.length > 0) {
            reject(new Error(`Balancer API GraphQL error: ${parsed.errors[0].message}`));
            return;
          }
          resolve(parsed.data);
        } catch (err) {
          reject(new Error(`Failed to parse Balancer API response: ${err.message}`));
        }
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Timeout fetching Balancer API'));
    });

    req.write(body);
    req.end();
  });
}

/**
 * Fetch ALL Balancer pools (V2 + V3) for a set of token addresses on a chain.
 * Single API call with no protocolVersion filter.
 */
async function fetchAllBalancerPools(tokenAddresses, apiChain) {
  const query = `
    query GetBalancerPools($tokensIn: [String!]!, $chain: [GqlChain!]!) {
      poolGetPools(
        where: {
          chainIn: $chain
          tokensIn: $tokensIn
        }
        first: 1000
      ) {
        id
        address
        type
        protocolVersion
        dynamicData {
          totalLiquidity
          swapFee
        }
        poolTokens {
          address
          symbol
          decimals
        }
      }
    }
  `;

  const variables = {
    tokensIn: tokenAddresses,
    chain: [apiChain],
  };

  const data = await balancerGraphQL(query, variables);
  return data?.poolGetPools ?? [];
}

/**
 * Match API pools to correlated pairs — pool must contain BOTH tokens.
 */
function matchPoolsToPairs(apiPools, pairs) {
  const poolTokenSets = new Map();
  for (const pool of apiPools) {
    const tokenSet = new Set(
      (pool.poolTokens ?? []).map((t) => t.address.toLowerCase()),
    );
    poolTokenSets.set((pool.address ?? pool.id).toLowerCase(), tokenSet);
  }

  const matched = new Map(); // pairKey → [{ pool, pair }]

  for (const pair of pairs) {
    const key = pairKey(pair);
    const t0 = pair.token0.address.toLowerCase();
    const t1 = pair.token1.address.toLowerCase();

    for (const pool of apiPools) {
      const poolAddr = (pool.address ?? pool.id).toLowerCase();
      const tokenSet = poolTokenSets.get(poolAddr);
      if (!tokenSet || !tokenSet.has(t0) || !tokenSet.has(t1)) continue;

      if (!matched.has(key)) matched.set(key, []);
      matched.get(key).push({ pool, pair });
    }
  }

  return matched;
}

/**
 * Determine if a pool is V2 (bytes32 poolId, 66 chars) or V3 (address, 42 chars).
 */
function isV2Pool(pool) {
  return pool.id && pool.id.length === 66;
}

// ── V2 on-chain enrichment ──────────────────────────────────────────────────

/**
 * Fetch on-chain reserves for V2 pools via vault.getPoolTokens(poolId).
 * Returns a map of poolId → { tokens, balances }.
 */
async function fetchV2Reserves(v2Candidates, provider) {
  if (v2Candidates.length === 0) return new Map();

  const calls = v2Candidates.map((c) => ({
    name: c.poolId,
    target: V2_VAULT,
    abi: V2_VAULT_ABI,
    method: 'getPoolTokens',
    args: [c.poolId],
  }));

  const { values } = await multicall(provider, calls, {
    allowFailure: true,
    context: 'Balancer-V2-PoolTokens',
    logErrors: false,
  });

  return values;
}

/**
 * Build DexPool objects for V2 pools from on-chain reserves.
 */
function buildV2Pools(v2Candidates, reserveMap, tokenPrices) {
  const result = new Map(); // pairKey → DexPool[]

  for (const candidate of v2Candidates) {
    const poolTokensResult = reserveMap[candidate.poolId];
    if (!poolTokensResult) continue;

    const [tokens, balances] = poolTokensResult;
    if (!Array.isArray(tokens) || !Array.isArray(balances)) continue;

    const addr0 = candidate.pair.token0.address.toLowerCase();
    const addr1 = candidate.pair.token1.address.toLowerCase();
    const idx0 = tokens.findIndex((t) => t.toLowerCase() === addr0);
    const idx1 = tokens.findIndex((t) => t.toLowerCase() === addr1);
    if (idx0 === -1 || idx1 === -1) continue;

    const raw0 = balances[idx0] ?? 0n;
    const raw1 = balances[idx1] ?? 0n;
    const reserve0 = ethers.formatUnits(raw0, candidate.pair.token0.decimals);
    const reserve1 = ethers.formatUnits(raw1, candidate.pair.token1.decimals);

    const price0 = tokenPrices.get(addr0) ?? 0;
    const price1 = tokenPrices.get(addr1) ?? 0;
    const tvlUsd = Number(reserve0) * price0 + Number(reserve1) * price1;

    const dexPool = {
      dex: 'balancer-v2',
      address: candidate.poolAddress,
      fee: candidate.feeBps,
      feePercent: bpsToPercent(candidate.feeBps),
      tvlUsd,
      token0Reserve: reserve0,
      token1Reserve: reserve1,
      isActive: raw0 > 0n && raw1 > 0n,
    };

    if (!result.has(candidate.key)) result.set(candidate.key, []);
    result.get(candidate.key).push(dexPool);
  }

  return result;
}

// ── V3 on-chain enrichment ──────────────────────────────────────────────────

/**
 * Build DexPool objects for V3 pools (uses API totalLiquidity for TVL).
 * Optionally enriches single-pool pairs with on-chain Vault balances.
 */
async function buildV3Pools(matched, pairs, provider, tokenPrices) {
  const result = new Map(); // pairKey → DexPool[]

  for (const [key, poolMatches] of matched) {
    const dexPools = [];

    for (const { pool } of poolMatches) {
      const swapFee = pool.dynamicData?.swapFee ?? '0';
      const feeBps = swapFeeToBps(swapFee);
      const totalLiquidity = parseFloat(pool.dynamicData?.totalLiquidity ?? '0');

      dexPools.push({
        dex: 'balancer-v3',
        address: ethers.getAddress(pool.address),
        fee: feeBps,
        feePercent: bpsToPercent(feeBps),
        tvlUsd: totalLiquidity,
        token0Reserve: '0',
        token1Reserve: '0',
        isActive: totalLiquidity > 0,
      });
    }

    if (dexPools.length > 0) {
      result.set(key, dexPools);
    }
  }

  // Enrich single-pool pairs with on-chain reserves from V3 Vault
  await enrichV3Reserves(result, pairs, provider, tokenPrices);

  return result;
}

/**
 * For pairs with exactly one V3 pool, fetch Vault ERC20 balances to get reserves.
 */
async function enrichV3Reserves(result, pairs, provider, tokenPrices) {
  const tokenBalanceCalls = [];
  const queriedTokens = new Set();

  for (const pair of pairs) {
    const key = pairKey(pair);
    if (!result.has(key)) continue;

    for (const token of [pair.token0, pair.token1]) {
      const addr = token.address.toLowerCase();
      if (queriedTokens.has(addr)) continue;
      queriedTokens.add(addr);

      tokenBalanceCalls.push({
        name: addr,
        target: token.address,
        abi: ERC20_ABI,
        method: 'balanceOf',
        args: [V3_VAULT],
      });
    }
  }

  if (tokenBalanceCalls.length === 0) return;

  const { values } = await multicall(provider, tokenBalanceCalls, {
    allowFailure: true,
    context: 'Balancer-V3-VaultBalances',
    logErrors: false,
  });

  for (const pair of pairs) {
    const key = pairKey(pair);
    const pools = result.get(key);
    if (!pools || pools.length !== 1) continue;

    const t0Addr = pair.token0.address.toLowerCase();
    const t1Addr = pair.token1.address.toLowerCase();
    const raw0 = values[t0Addr] ?? 0n;
    const raw1 = values[t1Addr] ?? 0n;
    if (raw0 === 0n && raw1 === 0n) continue;

    const reserve0 = ethers.formatUnits(raw0, pair.token0.decimals);
    const reserve1 = ethers.formatUnits(raw1, pair.token1.decimals);
    pools[0].token0Reserve = reserve0;
    pools[0].token1Reserve = reserve1;

    if (pools[0].tvlUsd === 0) {
      const price0 = tokenPrices.get(t0Addr) ?? 0;
      const price1 = tokenPrices.get(t1Addr) ?? 0;
      pools[0].tvlUsd = Number(reserve0) * price0 + Number(reserve1) * price1;
      pools[0].isActive = pools[0].tvlUsd > 0;
    }
  }
}

// ── Unified adapter ─────────────────────────────────────────────────────────

export class BalancerAdapter extends IDexAdapter {
  get name() { return 'balancer'; }
  get supportedChains() { return SUPPORTED_CHAINS; }

  /**
   * @param {import('../correlation.js').CorrelatedPair[]} pairs
   * @param {string} chain
   * @param {import('ethers').Provider} provider
   * @param {Map<string,number>} tokenPrices
   * @returns {Promise<Map<string, import('./IDexAdapter.js').DexPool[]>>}
   */
  async findPools(pairs, chain, provider, tokenPrices) {
    if (pairs.length === 0) return new Map();

    const apiChain = CHAIN_TO_API[chain];
    if (!apiChain) return new Map();

    // Step 1: Collect all unique token addresses
    const tokenSet = new Set();
    for (const pair of pairs) {
      tokenSet.add(pair.token0.address.toLowerCase());
      tokenSet.add(pair.token1.address.toLowerCase());
    }

    // Step 2: Single API call — fetches both V2 and V3 pools
    const allPools = await fetchAllBalancerPools([...tokenSet], apiChain);
    if (allPools.length === 0) return new Map();

    // Step 3: Split into V2 and V3
    const v2ApiPools = allPools.filter(isV2Pool);
    const v3ApiPools = allPools.filter((p) => !isV2Pool(p));

    console.log(`[balancer] API returned ${allPools.length} pools (${v2ApiPools.length} V2, ${v3ApiPools.length} V3)`);

    // Step 4: Match to pairs
    const v2Matched = matchPoolsToPairs(v2ApiPools, pairs);
    const v3Matched = matchPoolsToPairs(v3ApiPools, pairs);

    // Step 5: Build V2 pools with on-chain reserves
    const v2Candidates = [];
    const seenV2Ids = new Set();
    for (const [key, poolMatches] of v2Matched) {
      for (const { pool, pair } of poolMatches) {
        const poolId = pool.id;
        if (seenV2Ids.has(poolId)) continue;
        seenV2Ids.add(poolId);

        const swapFee = pool.dynamicData?.swapFee ?? '0.003';
        v2Candidates.push({
          key,
          pair,
          poolId,
          poolAddress: pool.address ? ethers.getAddress(pool.address) : ethers.getAddress('0x' + poolId.slice(2, 42)),
          feeBps: swapFeeToBps(swapFee),
        });
      }
    }

    const [v2ReserveMap, v3Result] = await Promise.all([
      fetchV2Reserves(v2Candidates, provider),
      buildV3Pools(v3Matched, pairs, provider, tokenPrices),
    ]);

    const v2Result = buildV2Pools(v2Candidates, v2ReserveMap, tokenPrices);

    // Step 6: Merge V2 + V3 results
    const merged = new Map();
    for (const [key, pools] of v2Result) {
      if (!merged.has(key)) merged.set(key, []);
      merged.get(key).push(...pools);
    }
    for (const [key, pools] of v3Result) {
      if (!merged.has(key)) merged.set(key, []);
      merged.get(key).push(...pools);
    }

    const v2Count = [...v2Result.values()].reduce((s, a) => s + a.length, 0);
    const v3Count = [...v3Result.values()].reduce((s, a) => s + a.length, 0);
    console.log(`[balancer] ${v2Count} V2 pools + ${v3Count} V3 pools across ${merged.size} pairs`);

    return merged;
  }
}
