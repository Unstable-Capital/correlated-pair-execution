/**
 * Uniswap V3 pool adapter.
 *
 * Uses the full Uniswap V3 Pool ABI (same as the existing hardcoded path).
 * midPrice is left null — DataStore computes it from sqrtPriceX96.
 *
 * Historical fetch uses The Graph (Uniswap V3 subgraph) with cursor pagination.
 */
import { gql } from 'graphql-request';
import { IPoolAdapter } from './IPoolAdapter.js';
import { uniswapPoolAbi } from '../../config/abis/index.js';
import { uniswapSubgraphUrl } from '../../config/urls.js';
import { blockFields } from '../../config/historical.js';
import { cursorFetch } from '../rawDataCache/cursorFetch.js';

// Build GraphQL query using blockFields from config/historical.js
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

export class UniswapV3PoolAdapter extends IPoolAdapter {
  get eventAbi() {
    return uniswapPoolAbi;
  }

  // eventName inherited: 'Swap'

  get historyProtocol() {
    return 'uniswap'; // backward compat with existing raw_data/ cache files
  }

  // needsProvider inherited: false (uses subgraph)

  getSubgraphUrl(chain) {
    return uniswapSubgraphUrl[chain] || null;
  }

  /**
   * Parse Uniswap V3 Swap event args.
   * Signature: Swap(address indexed sender, address indexed recipient,
   *                  int256 amount0, int256 amount1, uint160 sqrtPriceX96,
   *                  uint128 liquidity, int24 tick)
   */
  parseSwapEvent(sender, recipient, amount0, amount1, sqrtPriceX96, liquidity, tick, event) {
    return {
      sender,
      recipient,
      amount0: amount0.toString(),
      amount1: amount1.toString(),
      sqrtPriceX96: sqrtPriceX96.toString(),
      liquidity: liquidity.toString(),
      tick: tick.toString(),
      midPrice: null, // DataStore computes from sqrtPriceX96
    };
  }

  /**
   * Fetch historical swaps from Uniswap V3 subgraph.
   * Returns records in raw subgraph format (with transaction.blockNumber).
   */
  async fetchHistoricalSwaps(chain, poolAddress, blockFrom, blockTo, opts) {
    const url = this.getSubgraphUrl(chain);
    if (!url) throw new Error(`No Uniswap subgraph URL for chain ${chain}. Set UNISWAP_SUBGRAPH_URL_${chain.toUpperCase()}`);
    const baseVars = {
      pool: poolAddress.toLowerCase(),
      blockGte: blockFrom,
      blockLte: blockTo,
    };
    return cursorFetch(url, SWAP_QUERY, baseVars, 'swaps', '');
  }
}
