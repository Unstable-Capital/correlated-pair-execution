/**
 * Curve pool adapter.
 *
 * Curve StableSwap pools emit two variants of TokenExchange:
 *
 *   Classic (vyper int128 indices):
 *     TokenExchange(address indexed buyer, int128 sold_id, uint256 tokens_sold,
 *                   int128 bought_id, uint256 tokens_bought)
 *
 *   NG / new-generation (uint256 indices):
 *     TokenExchange(address indexed buyer, uint256 sold_id, uint256 tokens_sold,
 *                   uint256 bought_id, uint256 tokens_bought)
 *
 * These have different topic0 hashes because the canonical signature differs.
 * The adapter supports BOTH by querying for both topics in eth_getLogs and
 * including both ABI fragments for live event subscriptions.
 *
 * The coin indices (sold_id / bought_id) correspond to the pool's coins(i) ordering.
 * The adapter maps these to token0/token1 using coinMapping or by matching token addresses.
 *
 * midPrice is computed directly from the swap amounts (adjusted for decimals).
 * sqrtPriceX96, liquidity, and tick are set to '0'.
 *
 * Historical fetch uses the Messari standardized Curve subgraph when available,
 * otherwise falls back to eth_getLogs with the TokenExchange event.
 */
import { ethers } from 'ethers';
import { gql } from 'graphql-request';
import { IPoolAdapter } from './IPoolAdapter.js';
import { curveSubgraphUrl } from '../../config/urls.js';
import { cursorFetch } from '../rawDataCache/cursorFetch.js';
import { resolveBlockTimestamps } from '../rawDataCache/blockTimestamps.js';
import { retry } from '../retry.js';

// TokenExchange event topic0 — classic (vyper int128 coin indices)
const TOKEN_EXCHANGE_CLASSIC_TOPIC = ethers.id('TokenExchange(address,int128,uint256,int128,uint256)');

// TokenExchange event topic0 — NG / new-generation (uint256 coin indices)
const TOKEN_EXCHANGE_NG_TOPIC = ethers.id('TokenExchange(address,uint256,uint256,uint256,uint256)');

// ABI data types for non-indexed params (classic): (int128 sold_id, uint256 tokens_sold, int128 bought_id, uint256 tokens_bought)
const TOKEN_EXCHANGE_CLASSIC_DATA_TYPES = ['int128', 'uint256', 'int128', 'uint256'];

// ABI data types for non-indexed params (NG): (uint256 sold_id, uint256 tokens_sold, uint256 bought_id, uint256 tokens_bought)
const TOKEN_EXCHANGE_NG_DATA_TYPES = ['uint256', 'uint256', 'uint256', 'uint256'];

const CURVE_SWAP_QUERY = gql`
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

export class CurvePoolAdapter extends IPoolAdapter {
  /**
   * @param {string} token0Address - Address of token0 (lowercase)
   * @param {string} token1Address - Address of token1 (lowercase)
   * @param {number} token0Decimals - Decimals for token0
   * @param {number} token1Decimals - Decimals for token1
   * @param {Object} [coinMapping] - Optional explicit mapping: { 0: 'token0', 1: 'token1' }
   * @param {string} [poolVariant='classic'] - 'classic' (int128 indices) or 'ng' (uint256 indices)
   */
  constructor(token0Address, token1Address, token0Decimals, token1Decimals, coinMapping, poolVariant) {
    super();
    this.token0Address = token0Address.toLowerCase();
    this.token1Address = token1Address.toLowerCase();
    this.token0Decimals = token0Decimals;
    this.token1Decimals = token1Decimals;
    this.coinMapping = coinMapping || { 0: 'token0', 1: 'token1' };
    this.poolVariant = poolVariant || 'classic';
  }

  get historyProtocol() {
    return 'curve';
  }

  get needsProvider() {
    // Need provider for chains without a Curve subgraph (eth_getLogs fallback)
    return true; // Always request provider; subgraph path doesn't use it
  }

  getSubgraphUrl(chain) {
    return curveSubgraphUrl[chain] ?? null;
  }

  get eventAbi() {
    // Return only the matching variant to avoid ethers v6 ambiguous event error
    if (this.poolVariant === 'ng') {
      return ['event TokenExchange(address indexed buyer, uint256 sold_id, uint256 tokens_sold, uint256 bought_id, uint256 tokens_bought)'];
    }
    return ['event TokenExchange(address indexed buyer, int128 sold_id, uint256 tokens_sold, int128 bought_id, uint256 tokens_bought)'];
  }

  get eventName() {
    return 'TokenExchange';
  }

  /**
   * Parse Curve TokenExchange event args.
   *
   * Computes midPrice as an effective exchange rate in token1/token0 terms:
   *   - If sold token maps to token0: midPrice = tokens_bought / tokens_sold (adjusted for decimals)
   *   - If sold token maps to token1: midPrice = tokens_sold / tokens_bought (adjusted for decimals)
   *     (inverted because we want token1/token0)
   */
  parseSwapEvent(buyer, sold_id, tokens_sold, bought_id, tokens_bought, event) {
    const soldIdx = Number(sold_id);
    const boughtIdx = Number(bought_id);

    const soldSlot = this.coinMapping[soldIdx];
    const boughtSlot = this.coinMapping[boughtIdx];

    if (!soldSlot || !boughtSlot) {
      console.warn(`[CurveAdapter] Unknown coin indices: sold=${soldIdx}, bought=${boughtIdx}`);
      // Fallback: return with midPrice=null, DataStore will skip
      return {
        sender: buyer, recipient: buyer,
        amount0: '0', amount1: '0',
        sqrtPriceX96: '0', liquidity: '0', tick: '0',
        midPrice: null,
      };
    }

    const soldDecimals = soldSlot === 'token0' ? this.token0Decimals : this.token1Decimals;
    const boughtDecimals = boughtSlot === 'token0' ? this.token0Decimals : this.token1Decimals;

    const soldFloat = Number(tokens_sold) / Math.pow(10, soldDecimals);
    const boughtFloat = Number(tokens_bought) / Math.pow(10, boughtDecimals);

    // Compute midPrice in token1/token0 terms.
    // NOTE: This is the raw execution price (includes pool fee bias). Fee adjustment
    // is applied later in the strategy aggregation layer (BlockLastPriceStrategy.aggregateBlock /
    // MinuteBinStrategy.aggregate) via adjustMidPrice(), matching the simulation's prepareData pattern.
    let midPrice;
    let amount0, amount1;

    if (soldSlot === 'token0') {
      // Selling token0 for token1: effective price = boughtFloat/soldFloat (token1 per token0)
      midPrice = boughtFloat / soldFloat;
      amount0 = (-tokens_sold).toString();   // token0 leaves pool (negative from trader perspective)
      amount1 = tokens_bought.toString();    // token1 enters pool
    } else {
      // Selling token1 for token0: effective price = soldFloat/boughtFloat (token1 per token0)
      midPrice = soldFloat / boughtFloat;
      amount0 = tokens_bought.toString();    // token0 enters pool
      amount1 = (-tokens_sold).toString();   // token1 leaves pool
    }

    if (!Number.isFinite(midPrice) || midPrice <= 0) midPrice = null;

    return {
      sender: buyer,
      recipient: buyer,
      amount0,
      amount1,
      sqrtPriceX96: '0',
      liquidity: '0',
      tick: '0',
      midPrice,
    };
  }

  /**
   * Fetch historical swaps from Curve subgraph (Messari schema) or eth_getLogs fallback.
   * Maps tokenIn/tokenOut to token0/token1 using address comparison.
   */
  async fetchHistoricalSwaps(chain, poolAddress, blockFrom, blockTo, opts) {
    const url = this.getSubgraphUrl(chain);
    if (!url) {
      // Fall back to eth_getLogs
      return this._fetchViaLogs(chain, poolAddress, blockFrom, blockTo, opts);
    }

    const pool = poolAddress.toLowerCase();
    const { tokenInfo } = opts;
    const t0 = tokenInfo?.token0?.address?.toLowerCase();
    const t1 = tokenInfo?.token1?.address?.toLowerCase();

    const baseVars = { pool, blockGte: blockFrom, blockLte: blockTo };
    const raw = await cursorFetch(url, CURVE_SWAP_QUERY, baseVars, 'swaps', '');

    const results = [];
    for (const r of raw) {
      if (!r.id || r.blockNumber == null) continue;

      // Filter: only swaps between target pair tokens
      const inAddr = r.tokenIn?.id?.toLowerCase();
      const outAddr = r.tokenOut?.id?.toLowerCase();
      let token0IsIn = null;
      if (inAddr === t0 && outAddr === t1) token0IsIn = true;
      else if (inAddr === t1 && outAddr === t0) token0IsIn = false;
      else continue; // skip swaps between other coins in multi-asset pools

      const inDecimals = Number(r.tokenIn.decimals);
      const outDecimals = Number(r.tokenOut.decimals);
      const amountIn = Number(r.amountIn) / Math.pow(10, inDecimals);
      const amountOut = Number(r.amountOut) / Math.pow(10, outDecimals);
      if (amountIn === 0 || amountOut === 0) continue;

      // Skip dust swaps
      const dustIn = 100000 / Math.pow(10, inDecimals);
      const dustOut = 100000 / Math.pow(10, outDecimals);
      if (amountIn < dustIn && amountOut < dustOut) continue;

      // Map to token0/token1 amounts and compute midPrice
      let amount0, amount1, midPrice;
      if (token0IsIn) {
        amount0 = (-amountIn).toString();
        amount1 = amountOut.toString();
        midPrice = amountOut / amountIn;
      } else {
        amount0 = amountOut.toString();
        amount1 = (-amountIn).toString();
        midPrice = amountIn / amountOut;
      }

      results.push({
        id: r.id,
        blockNumber: Number(r.blockNumber),
        logIndex: Number(r.logIndex ?? 0),
        timestamp: Number(r.timestamp),
        amount0,
        amount1,
        midPrice,
      });
    }

    return results;
  }

  /**
   * eth_getLogs fallback for chains without a Curve subgraph.
   * Decodes both classic and NG variants of TokenExchange events.
   */
  async _fetchViaLogs(chain, poolAddress, blockFrom, blockTo, opts) {
    const { provider } = opts;
    if (!provider) throw new Error('Curve eth_getLogs fallback requires opts.provider');

    const pool = poolAddress.toLowerCase();

    // Query for BOTH classic and NG topic0 using OR filter
    const logs = await retry(
      () => provider.getLogs({
        address: pool,
        topics: [[TOKEN_EXCHANGE_CLASSIC_TOPIC, TOKEN_EXCHANGE_NG_TOPIC]],
        fromBlock: blockFrom,
        toBlock: blockTo,
      }),
      { retries: 5, delayMs: 500, factor: 2, label: `[Curve] getLogs ${blockFrom}-${blockTo}` }
    );

    if (logs.length === 0) return [];

    // Resolve block timestamps in batch
    const uniqueBlocks = [...new Set(logs.map(l => l.blockNumber))];
    const timestamps = await resolveBlockTimestamps(provider, uniqueBlocks, chain);

    const results = [];
    const coder = ethers.AbiCoder.defaultAbiCoder();

    for (const log of logs) {
      // Detect classic vs NG based on topic0 and decode accordingly
      const isNG = log.topics[0] === TOKEN_EXCHANGE_NG_TOPIC;
      const dataTypes = isNG ? TOKEN_EXCHANGE_NG_DATA_TYPES : TOKEN_EXCHANGE_CLASSIC_DATA_TYPES;
      const decoded = coder.decode(dataTypes, log.data);
      const soldIdx = Number(decoded[0]);
      const tokensSold = decoded[1];
      const boughtIdx = Number(decoded[2]);
      const tokensBought = decoded[3];

      const soldSlot = this.coinMapping[soldIdx];
      const boughtSlot = this.coinMapping[boughtIdx];
      if (!soldSlot || !boughtSlot) continue;

      const soldDecimals = soldSlot === 'token0' ? this.token0Decimals : this.token1Decimals;
      const boughtDecimals = boughtSlot === 'token0' ? this.token0Decimals : this.token1Decimals;

      const soldFloat = parseFloat(ethers.formatUnits(tokensSold, soldDecimals));
      const boughtFloat = parseFloat(ethers.formatUnits(tokensBought, boughtDecimals));
      if (soldFloat === 0 || boughtFloat === 0) continue;

      // Skip dust swaps
      const dustSold = 100000 / Math.pow(10, soldDecimals);
      const dustBought = 100000 / Math.pow(10, boughtDecimals);
      if (soldFloat < dustSold && boughtFloat < dustBought) continue;

      // Compute midPrice and amounts in token1/token0 terms
      let amount0, amount1, midPrice;
      if (soldSlot === 'token0') {
        midPrice = boughtFloat / soldFloat;
        amount0 = (-soldFloat).toString();
        amount1 = boughtFloat.toString();
      } else {
        midPrice = soldFloat / boughtFloat;
        amount0 = boughtFloat.toString();
        amount1 = (-soldFloat).toString();
      }

      if (!Number.isFinite(midPrice) || midPrice <= 0) continue;

      const timestamp = timestamps.get(log.blockNumber);
      if (!timestamp) continue;

      results.push({
        id: `${log.transactionHash}-${log.index}`,
        blockNumber: log.blockNumber,
        logIndex: log.index,
        timestamp,
        amount0,
        amount1,
        midPrice,
      });
    }

    return results;
  }
}
