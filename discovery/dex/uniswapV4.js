/**
 * Uniswap V4 DEX adapter for pool discovery.
 *
 * Uniswap V4 uses a singleton PoolManager contract instead of per-pool factory
 * contracts. Pools are identified by PoolKey = (currency0, currency1, fee,
 * tickSpacing, hooks). Liquidity is held inside the PoolManager, not in
 * separate pool contracts.
 *
 * Pool state (slot0, liquidity) must be read via the **StateView** peripheral
 * contract — the PoolManager itself exposes no view functions for pool state.
 * StateView addresses differ per chain.
 *
 * Discovery approach:
 * - For each correlated pair, compute PoolIds for common fee/tickSpacing combos
 *   with hooks = address(0) (standard pools without custom hooks)
 * - Batch getSlot0 + getLiquidity calls on StateView via multicall
 * - Pool is active if sqrtPriceX96 > 0 and liquidity > 0
 * - TVL enrichment via the official V4 subgraph (totalValueLockedUSD per pool).
 *   The subgraph indexes ModifyLiquidity events and computes per-pool TVL since
 *   on-chain TVL computation is impractical (all liquidity sits in the singleton
 *   PoolManager). Falls back to 0 if subgraph is unavailable.
 *
 * V4 uses address(0) for native ETH, so we map to WETH for pair matching.
 */

import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { uniswapV4SubgraphUrl } from '../../config/urls.js';
import { IDexAdapter } from './IDexAdapter.js';
import { pairKey } from './common.js';

/**
 * PoolManager addresses per chain.
 * NOT deterministic across all chains — each chain has its own deployment.
 * https://docs.uniswap.org/contracts/v4/deployments
 */
const POOL_MANAGER_BY_CHAIN = {
  mainnet: '0x000000000004444c5dc75cB358380D2e3dE08A90',
  ethereum: '0x000000000004444c5dc75cB358380D2e3dE08A90',
  base: '0x498581ff718922c3f8e6a244956af099b2652b2b',
  arbitrum: '0x360e68faccca8ca495c1b759fd9eee466db9fb32',
};

/**
 * StateView addresses per chain — the peripheral contract that exposes
 * getSlot0() and getLiquidity() view functions for reading pool state.
 * The PoolManager itself has NO view functions for pool state.
 * https://docs.uniswap.org/contracts/v4/deployments
 */
const STATE_VIEW_BY_CHAIN = {
  mainnet: '0x7ffe42c4a5deea5b0fec41c94c136cf115597227',
  ethereum: '0x7ffe42c4a5deea5b0fec41c94c136cf115597227',
  base: '0xa3c0c9b65bad0b08107aa264b0f3db444b867a71',
  arbitrum: '0x76fd297e2d437cd7f76d50f01afe6160f86e9990',
};

const SUPPORTED_CHAINS = ['mainnet', 'ethereum', 'arbitrum', 'base'];

const WETH_BY_CHAIN = {
  mainnet: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  ethereum: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  base: '0x4200000000000000000000000000000000000006',
  arbitrum: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
};

/**
 * Common fee/tickSpacing pairs for standard V4 pools (no hooks).
 * These mirror the V3 defaults: fee is in hundredths of bps.
 * V4 allows arbitrary tickSpacing, but hookless pools typically use these.
 */
const FEE_TICK_SPACING_COMBOS = [
  { fee: 100, tickSpacing: 1 },
  { fee: 500, tickSpacing: 10 },
  { fee: 3000, tickSpacing: 60 },
  { fee: 10000, tickSpacing: 200 },
];

/**
 * StateView ABI — view functions for reading V4 pool state.
 * Note: protocolFee and lpFee are uint24 in the StateView return signature
 * (StateView wraps StateLibrary which reads raw storage and returns uint24).
 */
const STATE_VIEW_ABI = [
  'function getSlot0(bytes32 id) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  'function getLiquidity(bytes32 id) view returns (uint128 liquidity)',
];

/**
 * Compute the PoolId from a PoolKey.
 *
 * PoolId = keccak256(abi.encode(currency0, currency1, fee, tickSpacing, hooks))
 * where currency0 < currency1 (sorted by address).
 *
 * @param {string} currency0 - Sorted lower address (or address(0) for native ETH)
 * @param {string} currency1 - Sorted higher address
 * @param {number} fee - Fee in hundredths of bps (e.g., 3000 = 0.3%)
 * @param {number} tickSpacing - Tick spacing
 * @param {string} hooks - Hooks contract address (address(0) for standard pools)
 * @returns {string} bytes32 PoolId
 */
function computePoolId(currency0, currency1, fee, tickSpacing, hooks) {
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
    ['address', 'address', 'uint24', 'int24', 'address'],
    [currency0, currency1, fee, tickSpacing, hooks],
  );
  return ethers.keccak256(encoded);
}

/**
 * Convert fee tier (hundredths of bps) to human-readable percent string.
 * @param {number} fee
 * @returns {string}
 */
function feeToPercent(fee) {
  if (fee === 100) return '0.01%';
  if (fee === 500) return '0.05%';
  if (fee === 3000) return '0.3%';
  if (fee === 10000) return '1%';
  return `${fee / 10000}%`;
}

/**
 * Convert fee tier to bps (e.g., 3000 -> 30 bps).
 * Uniswap V4 fee tiers are in hundredths of bps (same as V3).
 * @param {number} fee
 * @returns {number}
 */
function feeToBps(fee) {
  return fee / 100;
}

/**
 * Map token addresses for V4 pair matching. V4 uses address(0) for native ETH,
 * but our correlated pairs use WETH. Convert WETH to address(0) for on-chain
 * PoolKey computation, and address(0) back to WETH for pair matching.
 *
 * @param {string} tokenAddress - Token address from correlated pair
 * @param {string} chain - Chain name
 * @returns {string} Currency address for V4 PoolKey (address(0) if native ETH)
 */
function toCurrency(tokenAddress, chain) {
  const weth = WETH_BY_CHAIN[chain] ?? WETH_BY_CHAIN.mainnet;
  if (tokenAddress.toLowerCase() === weth) {
    return ethers.ZeroAddress;
  }
  return tokenAddress;
}

/**
 * Fetch per-pool TVL from the official V4 subgraph.
 * Queries pools by their bytes32 poolId (hex string).
 * The subgraph computes TVL from ModifyLiquidity events — there is no
 * on-chain view for this.
 *
 * Batches queries in chunks of 100 poolIds to stay within GraphQL limits.
 *
 * @param {string} chain
 * @param {string[]} poolIds - bytes32 hex strings (0x-prefixed)
 * @returns {Promise<Map<string, { tvlUsd: number, tvlToken0: string, tvlToken1: string }>>}
 */
async function fetchSubgraphTvl(chain, poolIds) {
  const url = uniswapV4SubgraphUrl[chain];
  if (!url || poolIds.length === 0) return new Map();

  const CHUNK_SIZE = 100;
  const result = new Map();

  for (let i = 0; i < poolIds.length; i += CHUNK_SIZE) {
    const chunk = poolIds.slice(i, i + CHUNK_SIZE);
    const query = `{
      pools(where: { id_in: ${JSON.stringify(chunk)} }, first: ${chunk.length}) {
        id
        totalValueLockedUSD
        totalValueLockedToken0
        totalValueLockedToken1
      }
    }`;

    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query }),
      });
      const json = await resp.json();
      if (json.errors?.length) {
        console.warn(`[uniswap-v4] Subgraph error for ${chain}: ${json.errors[0].message}`);
        break; // Don't retry remaining chunks on auth/API errors
      }
      for (const pool of json.data?.pools ?? []) {
        result.set(pool.id, {
          tvlUsd: parseFloat(pool.totalValueLockedUSD) || 0,
          tvlToken0: pool.totalValueLockedToken0,
          tvlToken1: pool.totalValueLockedToken1,
        });
      }
    } catch (err) {
      console.warn(`[uniswap-v4] Subgraph TVL fetch failed for ${chain} (chunk ${i / CHUNK_SIZE + 1}): ${err.message}`);
    }
  }

  return result;
}

export class UniswapV4Adapter extends IDexAdapter {
  get name() { return 'uniswap-v4'; }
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

    if (!SUPPORTED_CHAINS.includes(chain)) {
      return new Map();
    }

    const stateViewAddress = STATE_VIEW_BY_CHAIN[chain] ?? STATE_VIEW_BY_CHAIN[chain === 'ethereum' ? 'mainnet' : chain];
    const poolManagerAddress = POOL_MANAGER_BY_CHAIN[chain] ?? POOL_MANAGER_BY_CHAIN[chain === 'ethereum' ? 'mainnet' : chain];

    if (!stateViewAddress) {
      console.warn(`[uniswap-v4] No StateView address for chain "${chain}"`);
      return new Map();
    }

    // Step 1: Compute PoolIds for all pairs x all fee/tickSpacing combos
    // For each pair, try both with and without native ETH mapping (WETH <-> address(0))
    const poolCandidates = []; // { pairKey, fee, tickSpacing, poolId, pair }

    for (const pair of pairs) {
      const key = pairKey(pair);

      // Convert WETH to address(0) for V4 PoolKey computation
      const c0Raw = toCurrency(pair.token0.address, chain);
      const c1Raw = toCurrency(pair.token1.address, chain);

      // V4 requires currency0 < currency1 (sorted)
      const [currency0, currency1] = c0Raw.toLowerCase() < c1Raw.toLowerCase()
        ? [c0Raw, c1Raw]
        : [c1Raw, c0Raw];

      for (const { fee, tickSpacing } of FEE_TICK_SPACING_COMBOS) {
        const poolId = computePoolId(currency0, currency1, fee, tickSpacing, ethers.ZeroAddress);
        poolCandidates.push({ pairKey: key, fee, tickSpacing, poolId, pair });
      }
    }

    // Step 2: Batch getSlot0 + getLiquidity calls on StateView (NOT PoolManager)
    const calls = [];
    for (const candidate of poolCandidates) {
      calls.push({
        name: `${candidate.poolId}_slot0`,
        target: stateViewAddress,
        abi: STATE_VIEW_ABI,
        method: 'getSlot0',
        args: [candidate.poolId],
      });
      calls.push({
        name: `${candidate.poolId}_liquidity`,
        target: stateViewAddress,
        abi: STATE_VIEW_ABI,
        method: 'getLiquidity',
        args: [candidate.poolId],
      });
    }

    const { values } = await multicall(provider, calls, {
      allowFailure: true,
      context: 'UniswapV4-PoolDiscovery',
      logErrors: false,
    });

    // Step 3: Collect initialized pool IDs for subgraph TVL enrichment
    const initializedCandidates = [];
    for (const candidate of poolCandidates) {
      const slot0 = values[`${candidate.poolId}_slot0`];
      const sqrtPriceX96 = slot0?.[0] ?? 0n;

      // Skip pools that don't exist (sqrtPriceX96 == 0 means uninitialized)
      if (sqrtPriceX96 === 0n) continue;

      const liquidity = values[`${candidate.poolId}_liquidity`] ?? 0n;
      initializedCandidates.push({ ...candidate, isActive: liquidity > 0n });
    }

    // Step 4: Fetch TVL from V4 subgraph (single batch for all active pools)
    const activePoolIds = initializedCandidates.map((c) => c.poolId);
    const tvlMap = await fetchSubgraphTvl(chain, activePoolIds);

    // Step 5: Build result map
    const result = new Map();

    for (const candidate of initializedCandidates) {
      const tvl = tvlMap.get(candidate.poolId);

      const dexPool = {
        dex: 'uniswap-v4',
        // V4 has no per-pool contract address; use PoolManager + PoolId for identification
        address: `${poolManagerAddress}:${candidate.poolId}`,
        fee: feeToBps(candidate.fee),
        feePercent: feeToPercent(candidate.fee),
        tvlUsd: tvl?.tvlUsd ?? 0,
        token0Reserve: tvl?.tvlToken0 ?? '0',
        token1Reserve: tvl?.tvlToken1 ?? '0',
        isActive: candidate.isActive,
      };

      if (!result.has(candidate.pairKey)) {
        result.set(candidate.pairKey, []);
      }
      result.get(candidate.pairKey).push(dexPool);
    }

    return result;
  }
}
