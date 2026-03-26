/**
 * Aerodrome Slipstream pool adapter.
 *
 * Extends UniswapV3PoolAdapter — same Swap event signature for live events.
 * Historical fetch uses eth_getLogs (no Aerodrome subgraph available).
 *
 * Swap event: Swap(address indexed sender, address indexed recipient,
 *                  int256 amount0, int256 amount1, uint160 sqrtPriceX96,
 *                  uint128 liquidity, int24 tick)
 */
import { ethers } from 'ethers';
import { UniswapV3PoolAdapter } from './uniswapV3.js';
import { resolveBlockTimestamps } from '../rawDataCache/blockTimestamps.js';
import { retry } from '../retry.js';

// Uniswap V3 / Aerodrome Slipstream Swap event topic0
const SWAP_TOPIC = ethers.id('Swap(address,address,int256,int256,uint160,uint128,int24)');

// ABI types for non-indexed params: (int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)
const SWAP_DATA_TYPES = ['int256', 'int256', 'uint160', 'uint128', 'int24'];

export class AerodromeSlipstreamPoolAdapter extends UniswapV3PoolAdapter {
  get historyProtocol() {
    return 'aerodrome-slipstream';
  }

  get needsProvider() {
    return true;
  }

  getSubgraphUrl() {
    return null; // no subgraph
  }

  /**
   * Fetch historical swaps via eth_getLogs.
   * Returns records with sqrtPriceX96 so DataStore computes midPrice.
   */
  async fetchHistoricalSwaps(chain, poolAddress, blockFrom, blockTo, opts) {
    const { provider } = opts;
    if (!provider) throw new Error('Aerodrome adapter requires opts.provider');

    const pool = poolAddress.toLowerCase();

    const logs = await retry(
      () => provider.getLogs({
        address: pool,
        topics: [SWAP_TOPIC],
        fromBlock: blockFrom,
        toBlock: blockTo,
      }),
      { retries: 5, delayMs: 500, factor: 2, label: `[Aerodrome] getLogs ${blockFrom}-${blockTo}` }
    );

    if (logs.length === 0) return [];

    // Resolve block timestamps in batch
    const uniqueBlocks = [...new Set(logs.map(l => l.blockNumber))];
    const timestamps = await resolveBlockTimestamps(provider, uniqueBlocks, chain);

    const results = [];
    const coder = ethers.AbiCoder.defaultAbiCoder();

    for (const log of logs) {
      const decoded = coder.decode(SWAP_DATA_TYPES, log.data);
      const amount0 = decoded[0];       // int256
      const amount1 = decoded[1];       // int256
      const sqrtPriceX96 = decoded[2];  // uint160
      // decoded[3] = liquidity, decoded[4] = tick

      // Indexed params: topics[1] = sender, topics[2] = recipient
      const sender = ethers.getAddress('0x' + log.topics[1].slice(26));
      const recipient = ethers.getAddress('0x' + log.topics[2].slice(26));

      const timestamp = timestamps.get(log.blockNumber);
      if (!timestamp) {
        console.warn(`[Aerodrome] Missing timestamp for block ${log.blockNumber}, skipping`);
        continue;
      }

      results.push({
        id: `${log.transactionHash}-${log.index}`,
        timestamp,
        blockNumber: log.blockNumber,
        logIndex: log.index,
        amount0: amount0.toString(),
        amount1: amount1.toString(),
        sqrtPriceX96: sqrtPriceX96.toString(),
        sender,
        recipient,
      });
    }

    return results;
  }
}
