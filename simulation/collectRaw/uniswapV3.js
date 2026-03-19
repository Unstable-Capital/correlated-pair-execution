import { gql } from 'graphql-request';
import { uniswapSubgraphUrl } from '../../config/urls.js';
import { blockFields } from '../../config/historical.js';
import { cursorFetch } from '../../services/rawDataCache/cursorFetch.js';
import { ISwapHistoryAdapter } from './ISwapHistoryAdapter.js';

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
        transaction_: { blockNumber_gte: $blockGte, blockNumber_lte: $blockLte },
        id_gt: $idGt
      }
    ) {
      ${blockFields.join('\n      ')}
    }
  }
`;

/**
 * Compute midPrice from sqrtPriceX96 using BigInt math.
 * Adjusts for decimal difference so the result is in human-readable token1/token0 terms.
 *
 * Raw sqrtPriceX96 encodes token1_raw / token0_raw. To convert to human amounts:
 *   price_human = price_raw * 10^(token0.decimals - token1.decimals)
 *
 * @param {string} sqrtPriceX96
 * @param {number} decimalDiff - token0.decimals - token1.decimals
 * @returns {string}
 */
function midPriceFromSqrt(sqrtPriceX96, decimalDiff) {
  const s = BigInt(sqrtPriceX96);
  // (sqrtPriceX96^2 * 10^18) / 2^192, then convert to Number for division
  const scaled = (s * s * 10n ** 18n) / (2n ** 192n);
  const rawPrice = Number(scaled) / 1e18;
  // Adjust for decimal difference between token0 and token1
  const adjusted = rawPrice * Math.pow(10, decimalDiff);
  return adjusted.toString();
}

function getSubgraphUrl(chain) {
  const url = uniswapSubgraphUrl[chain];
  if (!url) throw new Error(`Set UNISWAP_SUBGRAPH_URL_${chain.toUpperCase()} in .env`);
  return url;
}

class UniswapV3Adapter extends ISwapHistoryAdapter {
  get name() { return 'uniswap-v3'; }
  get supportedChains() { return ['mainnet', 'base', 'arbitrum']; }

  async fetchSwaps(chain, poolAddress, blockFrom, blockTo, opts) {
    const url = getSubgraphUrl(chain);
    const pool = poolAddress.toLowerCase();
    const baseVars = { pool, blockGte: blockFrom, blockLte: blockTo };
    const raw = await cursorFetch(url, SWAP_QUERY, baseVars, 'swaps', '');

    // Decimal adjustment: token0.decimals - token1.decimals
    const decimalDiff = (opts?.tokenInfo?.token0?.decimals ?? 18) - (opts?.tokenInfo?.token1?.decimals ?? 18);

    return raw
      .filter(r => r.id && r.transaction?.blockNumber != null)
      .map(r => ({
        id: r.id,
        blockNumber: Number(r.transaction.blockNumber),
        logIndex: Number(r.logIndex ?? 0),
        timestamp: Number(r.timestamp),
        token0Amount: r.amount0,
        token1Amount: r.amount1,
        midPrice: midPriceFromSqrt(r.sqrtPriceX96, decimalDiff),
        dex: 'uniswap-v3',
        poolAddress: pool,
      }));
  }
}

export default new UniswapV3Adapter();
