import { gql } from 'graphql-request';
import { cursorFetch } from '../../services/rawDataCache/cursorFetch.js';
import { ISwapHistoryAdapter } from './ISwapHistoryAdapter.js';

/**
 * Balancer V2 subgraph swap history adapter.
 *
 * Balancer V2 indexes swaps by poolId (66-char bytes32), not pool address (42-char).
 * This adapter looks up the full poolId from the subgraph pool entity before querying swaps.
 *
 * Uses The Graph decentralized network.
 */

const POOL_LOOKUP_QUERY = gql`
  query pool($address: String!) {
    pools(
      first: 1,
      where: { address: $address }
    ) {
      id
      address
    }
  }
`;

const SWAP_QUERY = gql`
  query swaps(
    $first: Int!,
    $idGt: String!,
    $poolId: String!,
    $blockGte: Int!,
    $blockLte: Int!
  ) {
    swaps(
      first: $first,
      orderBy: id,
      orderDirection: asc,
      where: {
        poolId: $poolId,
        block_gte: $blockGte,
        block_lte: $blockLte,
        id_gt: $idGt
      }
    ) {
      id
      caller
      tokenIn
      tokenOut
      tokenAmountIn
      tokenAmountOut
      timestamp
      tx
      block
    }
  }
`;

function getBalancerSubgraphUrl(chain) {
  const envKey = `BALANCER_SUBGRAPH_URL_${chain.toUpperCase()}`;
  const url = process.env[envKey];
  if (!url) throw new Error(`Set ${envKey} in .env`);
  return url;
}

/**
 * Resolve pool address → poolId via the subgraph.
 * Caches results for the session.
 */
const _poolIdCache = new Map();

async function resolvePoolId(url, poolAddress) {
  const addr = poolAddress.toLowerCase();
  if (_poolIdCache.has(addr)) return _poolIdCache.get(addr);

  const result = await cursorFetch(url, POOL_LOOKUP_QUERY,
    { address: addr }, 'pools', '');

  if (!result || result.length === 0) {
    throw new Error(`Balancer pool not found for address ${poolAddress}`);
  }

  const poolId = result[0].id;
  _poolIdCache.set(addr, poolId);
  return poolId;
}

/**
 * Map tokenIn/tokenOut to token0/token1 by address sort order.
 */
function mapSwapDirection(tokenIn, tokenOut, tokenInfo) {
  const inAddr = tokenIn.toLowerCase();
  const outAddr = tokenOut.toLowerCase();
  const t0 = tokenInfo.token0.address.toLowerCase();
  const t1 = tokenInfo.token1.address.toLowerCase();

  if (inAddr === t0 && outAddr === t1) return { token0IsIn: true };
  if (inAddr === t1 && outAddr === t0) return { token0IsIn: false };
  return null; // Swap doesn't involve target pair
}

class BalancerAdapter extends ISwapHistoryAdapter {
  get name() { return 'balancer'; }
  get supportedChains() { return ['mainnet', 'base', 'arbitrum']; }

  async fetchSwaps(chain, poolAddress, blockFrom, blockTo, opts) {
    const url = getBalancerSubgraphUrl(chain);
    const pool = poolAddress.toLowerCase();
    const { tokenInfo } = opts;

    // Resolve 42-char address → 66-char poolId
    const poolId = await resolvePoolId(url, pool);

    const baseVars = {
      poolId,
      blockGte: blockFrom,
      blockLte: blockTo,
    };

    const raw = await cursorFetch(url, SWAP_QUERY, baseVars, 'swaps', '');

    const results = [];
    for (const r of raw) {
      if (!r.id || r.block == null) continue;

      const mapping = mapSwapDirection(r.tokenIn, r.tokenOut, tokenInfo);
      if (!mapping) continue;

      const amountIn = parseFloat(r.tokenAmountIn);
      const amountOut = parseFloat(r.tokenAmountOut);
      if (!Number.isFinite(amountIn) || !Number.isFinite(amountOut) || amountIn === 0 || amountOut === 0) continue;
      // Skip dust swaps — both sides below threshold means integer-rounding midPrice
      // Balancer subgraph returns decimal-normalized amounts; use tokenInfo decimals
      const inDec = mapping.token0IsIn ? tokenInfo.token0.decimals : tokenInfo.token1.decimals;
      const outDec = mapping.token0IsIn ? tokenInfo.token1.decimals : tokenInfo.token0.decimals;
      const dustIn = 100000 / Math.pow(10, inDec);
      const dustOut = 100000 / Math.pow(10, outDec);
      if (amountIn < dustIn && amountOut < dustOut) continue;

      let token0Amount, token1Amount;
      if (mapping.token0IsIn) {
        // User swaps token0 → token1
        token0Amount = (-amountIn).toString();
        token1Amount = amountOut.toString();
      } else {
        // User swaps token1 → token0
        token0Amount = amountOut.toString();
        token1Amount = (-amountIn).toString();
      }

      // midPrice in token1/token0 terms
      const midPrice = mapping.token0IsIn
        ? (amountOut / amountIn).toString()
        : (amountIn / amountOut).toString();

      results.push({
        id: r.id,
        blockNumber: Number(r.block),
        logIndex: 0,  // Balancer subgraph doesn't expose logIndex
        timestamp: Number(r.timestamp),
        token0Amount,
        token1Amount,
        midPrice,
        dex: 'balancer',
        poolAddress: pool,
      });
    }

    return results;
  }
}

export default new BalancerAdapter();
