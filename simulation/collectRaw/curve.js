import { gql } from 'graphql-request';
import { cursorFetch } from '../../services/rawDataCache/cursorFetch.js';
import { ISwapHistoryAdapter } from './ISwapHistoryAdapter.js';

/**
 * Curve subgraph swap history adapter.
 *
 * Uses the Messari standardized Curve subgraph on The Graph decentralized network.
 * Entity: `swaps` (Messari schema), with `tokenIn`/`tokenOut` objects and raw uint amounts.
 *
 * Default subgraph: 3fy93eAT56UJsRCEht8iFhfi6wjHWXtZ9dnnbQmvFopF (Curve Finance Ethereum)
 */
const SWAP_QUERY = gql`
  query swaps(
    $first: Int!,
    $idGt: String!,
    $pool: String!,
    $blockGte: Int!,
    $blockLte: Int!
  ) {
    swaps(
      first: $first,
      orderBy: id,
      orderDirection: asc,
      where: {
        pool: $pool,
        blockNumber_gte: $blockGte,
        blockNumber_lte: $blockLte,
        id_gt: $idGt
      }
    ) {
      id
      tokenIn { id symbol decimals }
      tokenOut { id symbol decimals }
      amountIn
      amountOut
      blockNumber
      timestamp
      logIndex
    }
  }
`;

/**
 * Get configured Curve subgraph URL for a chain.
 * @param {string} chain
 * @returns {string}
 */
function getCurveSubgraphUrl(chain) {
  const envKey = `CURVE_SUBGRAPH_URL_${chain.toUpperCase()}`;
  const url = process.env[envKey];
  if (!url) throw new Error(`Set ${envKey} in .env`);
  return url;
}

/**
 * Determine swap direction relative to token0/token1.
 * Returns null if the swap doesn't involve the target pair's tokens
 * (Curve multi-asset pools like 3pool have swaps between non-target pairs).
 */
function mapSwapDirection(tokenInAddr, tokenOutAddr, tokenInfo) {
  const inAddr = tokenInAddr.toLowerCase();
  const outAddr = tokenOutAddr.toLowerCase();
  const t0 = tokenInfo.token0.address.toLowerCase();
  const t1 = tokenInfo.token1.address.toLowerCase();

  if (inAddr === t0 && outAddr === t1) return { token0IsIn: true };
  if (inAddr === t1 && outAddr === t0) return { token0IsIn: false };
  return null;
}

/**
 * Convert raw uint amount string to human-readable float.
 * @param {string} rawAmount - Raw uint256 string (e.g. "1200000000")
 * @param {number} decimals - Token decimals
 * @returns {number}
 */
function toFloat(rawAmount, decimals) {
  // For amounts that fit in Number safely, direct division is fine
  return Number(rawAmount) / Math.pow(10, decimals);
}

class CurveAdapter extends ISwapHistoryAdapter {
  get name() { return 'curve'; }
  get supportedChains() { return ['mainnet', 'base', 'arbitrum']; }

  async fetchSwaps(chain, poolAddress, blockFrom, blockTo, opts) {
    const url = getCurveSubgraphUrl(chain);
    const pool = poolAddress.toLowerCase();
    const { tokenInfo } = opts;

    const baseVars = {
      pool,
      blockGte: blockFrom,
      blockLte: blockTo,
    };

    const raw = await cursorFetch(url, SWAP_QUERY, baseVars, 'swaps', '');

    const results = [];
    for (const r of raw) {
      if (!r.id || r.blockNumber == null) continue;

      // Filter: only include swaps between target pair's tokens
      const mapping = mapSwapDirection(r.tokenIn.id, r.tokenOut.id, tokenInfo);
      if (!mapping) continue;

      const inDecimals = Number(r.tokenIn.decimals);
      const outDecimals = Number(r.tokenOut.decimals);
      const amountIn = toFloat(r.amountIn, inDecimals);
      const amountOut = toFloat(r.amountOut, outDecimals);
      if (amountIn === 0 || amountOut === 0) continue;
      // Skip dust swaps — both sides below threshold means integer-rounding midPrice
      // Threshold: 100000 minimal units (~0.1 bps max rounding deviation)
      const dustIn = 100000 / Math.pow(10, inDecimals);
      const dustOut = 100000 / Math.pow(10, outDecimals);
      if (amountIn < dustIn && amountOut < dustOut) continue;

      // Compute token0Amount and token1Amount (signed: negative = user sells)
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
      // For stable pools, slippage is negligible so execution price ≈ mid price
      const midPrice = mapping.token0IsIn
        ? (amountOut / amountIn).toString()
        : (amountIn / amountOut).toString();

      results.push({
        id: r.id,
        blockNumber: Number(r.blockNumber),
        logIndex: Number(r.logIndex ?? 0),
        timestamp: Number(r.timestamp),
        token0Amount,
        token1Amount,
        midPrice,
        dex: 'curve',
        poolAddress: pool,
      });
    }

    return results;
  }
}

export default new CurveAdapter();
