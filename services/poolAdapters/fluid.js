/**
 * Fluid DEX pool adapter.
 *
 * Fluid DEX pools emit:
 *   Swap(bool swap0to1, uint256 amountIn, uint256 amountOut, address to)
 *
 * The bool swap0to1 directly tells us the direction.
 * midPrice is computed from amountIn/amountOut (adjusted for decimals).
 * sqrtPriceX96, liquidity, and tick are set to '0'.
 *
 * Historical fetch uses eth_getLogs (no subgraph available).
 */
import { ethers } from 'ethers';
import { IPoolAdapter } from './IPoolAdapter.js';
import { resolveBlockTimestamps } from '../rawDataCache/blockTimestamps.js';
import { retry } from '../retry.js';

// Fluid Swap event topic0
const FLUID_SWAP_TOPIC = '0xdc004dbca4ef9c966218431ee5d9133d337ad018dd5b5c5493722803f75c64f7';

// Non-indexed params: (bool swap0to1, uint256 amountIn, uint256 amountOut, address to)
const FLUID_DATA_TYPES = ['bool', 'uint256', 'uint256', 'address'];

export class FluidPoolAdapter extends IPoolAdapter {
  /**
   * @param {number} token0Decimals - Decimals for token0
   * @param {number} token1Decimals - Decimals for token1
   */
  constructor(token0Decimals, token1Decimals) {
    super();
    this.token0Decimals = token0Decimals;
    this.token1Decimals = token1Decimals;
  }

  get historyProtocol() {
    return 'fluid-dex';
  }

  get needsProvider() {
    return true;
  }

  get eventAbi() {
    return [
      'event Swap(bool swap0to1, uint256 amountIn, uint256 amountOut, address to)',
    ];
  }

  // eventName inherited: 'Swap'

  /**
   * Parse Fluid DEX Swap event args.
   *
   * midPrice is always in token1/token0 terms:
   *   - swap0to1=true:  selling token0 for token1 → midPrice = amountOut/amountIn (adjusted)
   *   - swap0to1=false: selling token1 for token0 → midPrice = amountIn/amountOut (adjusted)
   */
  parseSwapEvent(swap0to1, amountIn, amountOut, to, event) {
    const amountInFloat = Number(amountIn) / Math.pow(10, swap0to1 ? this.token0Decimals : this.token1Decimals);
    const amountOutFloat = Number(amountOut) / Math.pow(10, swap0to1 ? this.token1Decimals : this.token0Decimals);

    // midPrice in token1/token0 terms.
    // NOTE: This is the raw execution price (includes pool fee bias). Fee adjustment
    // is applied later in the strategy aggregation layer (BlockLastPriceStrategy.aggregateBlock /
    // MinuteBinStrategy.aggregate) via adjustMidPrice(), matching the simulation's prepareData pattern.
    let midPrice = swap0to1
      ? amountOutFloat / amountInFloat
      : amountInFloat / amountOutFloat;

    if (!Number.isFinite(midPrice) || midPrice <= 0) midPrice = null;

    return {
      sender: to,
      recipient: to,
      amount0: swap0to1 ? (-amountIn).toString() : amountOut.toString(),
      amount1: swap0to1 ? amountOut.toString() : (-amountIn).toString(),
      sqrtPriceX96: '0',
      liquidity: '0',
      tick: '0',
      midPrice,
    };
  }

  /**
   * Fetch historical swaps via eth_getLogs.
   * Decodes Fluid's Swap(bool, uint256, uint256, address) events.
   */
  async fetchHistoricalSwaps(chain, poolAddress, blockFrom, blockTo, opts) {
    const { provider, tokenInfo } = opts;
    if (!provider) throw new Error('Fluid adapter requires opts.provider');

    const pool = poolAddress.toLowerCase();
    const t0Decimals = tokenInfo?.token0?.decimals ?? this.token0Decimals;
    const t1Decimals = tokenInfo?.token1?.decimals ?? this.token1Decimals;

    const logs = await retry(
      () => provider.getLogs({
        address: pool,
        topics: [FLUID_SWAP_TOPIC],
        fromBlock: blockFrom,
        toBlock: blockTo,
      }),
      { retries: 5, delayMs: 500, factor: 2, label: `[Fluid] getLogs ${blockFrom}-${blockTo}` }
    );

    if (logs.length === 0) return [];

    // Resolve block timestamps in batch
    const uniqueBlocks = [...new Set(logs.map(l => l.blockNumber))];
    const timestamps = await resolveBlockTimestamps(provider, uniqueBlocks, chain);

    const results = [];
    const coder = ethers.AbiCoder.defaultAbiCoder();

    for (const log of logs) {
      const decoded = coder.decode(FLUID_DATA_TYPES, log.data);
      const swap0to1 = decoded[0];
      const amountIn = decoded[1];
      const amountOut = decoded[2];
      // decoded[3] = to address

      // Decimal normalization
      const inDecimals = swap0to1 ? t0Decimals : t1Decimals;
      const outDecimals = swap0to1 ? t1Decimals : t0Decimals;
      const amountInFloat = parseFloat(ethers.formatUnits(amountIn, inDecimals));
      const amountOutFloat = parseFloat(ethers.formatUnits(amountOut, outDecimals));
      if (amountInFloat === 0 || amountOutFloat === 0) continue;

      // Skip dust swaps
      const dustIn = 100000 / Math.pow(10, inDecimals);
      const dustOut = 100000 / Math.pow(10, outDecimals);
      if (amountInFloat < dustIn && amountOutFloat < dustOut) continue;

      // Map to token0/token1 amounts
      const amount0 = swap0to1 ? (-amountInFloat).toString() : amountOutFloat.toString();
      const amount1 = swap0to1 ? amountOutFloat.toString() : (-amountInFloat).toString();

      // midPrice in token1/token0 terms
      let midPrice = swap0to1
        ? amountOutFloat / amountInFloat
        : amountInFloat / amountOutFloat;

      const timestamp = timestamps.get(log.blockNumber);
      if (!timestamp) {
        console.warn(`[Fluid] Missing timestamp for block ${log.blockNumber}, skipping`);
        continue;
      }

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
