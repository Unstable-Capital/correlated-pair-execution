import { ethers } from 'ethers';
import { ISwapHistoryAdapter } from './ISwapHistoryAdapter.js';
import { retry } from '../../services/retry.js';
import { ensureBlocksCached, getBlockTimestamp } from './blockCache.js';

/**
 * Fluid DEX swap history adapter.
 *
 * Uses eth_getLogs directly (no subgraph available for Fluid DEX).
 * Event: Swap(bool swap0to1, uint256 amountIn, uint256 amountOut, address to)
 * Topic0: 0xdc004dbca4ef9c966218431ee5d9133d337ad018dd5b5c5493722803f75c64f7
 */

const SWAP_TOPIC = '0xdc004dbca4ef9c966218431ee5d9133d337ad018dd5b5c5493722803f75c64f7';

const SWAP_ABI_TYPES = ['bool', 'uint256', 'uint256', 'address'];

/** Max blocks per eth_getLogs call. Alchemy PAYG: 10K log cap above 10K blocks. */
const DEFAULT_MAX_LOGS_CHUNK = 100_000;

/** Retry config matching production pipeline (services/rawDataCache/cursorFetch.js) */
const RETRY_OPTS = { retries: 5, delayMs: 500, factor: 2 };

class FluidAdapter extends ISwapHistoryAdapter {
  get name() { return 'fluid-dex'; }
  get supportedChains() { return ['mainnet', 'base', 'arbitrum']; }
  get needsProvider() { return true; }

  /**
   * Fetch swaps from a Fluid DEX pool via eth_getLogs.
   * Resolves block timestamps inline.
   */
  async fetchSwaps(chain, poolAddress, blockFrom, blockTo, opts) {
    const { provider, tokenInfo } = opts;
    if (!provider) throw new Error('Fluid adapter requires opts.provider');
    if (!tokenInfo) throw new Error('Fluid adapter requires opts.tokenInfo');

    const pool = poolAddress.toLowerCase();
    const t0Decimals = tokenInfo.token0.decimals;
    const t1Decimals = tokenInfo.token1.decimals;
    const maxLogsChunk = opts.maxLogsChunk || DEFAULT_MAX_LOGS_CHUNK;

    const results = [];

    // Process in sub-chunks to stay within eth_getLogs limits
    for (let start = blockFrom; start <= blockTo; start += maxLogsChunk) {
      const end = Math.min(start + maxLogsChunk - 1, blockTo);

      const logs = await retry(
        () => provider.getLogs({
          address: pool,
          topics: [SWAP_TOPIC],
          fromBlock: start,
          toBlock: end,
        }),
        { ...RETRY_OPTS, label: `[Fluid] getLogs ${start}-${end}` }
      );

      if (logs.length === 0) continue;

      // Resolve timestamps via block cache (subgraph + disk, RPC fallback)
      const uniqueBlocks = [...new Set(logs.map(l => l.blockNumber))];
      await ensureBlocksCached(chain, uniqueBlocks, {
        subgraphUrl: opts.blocksSubgraphUrl,
        provider,
      });

      for (const log of logs) {
        const decoded = ethers.AbiCoder.defaultAbiCoder().decode(SWAP_ABI_TYPES, log.data);
        const swap0to1 = decoded[0];   // bool
        const amountIn = decoded[1];   // uint256
        const amountOut = decoded[2];  // uint256
        // decoded[3] = to address (not needed)

        // Apply decimal normalization
        const inDecimals = swap0to1 ? t0Decimals : t1Decimals;
        const outDecimals = swap0to1 ? t1Decimals : t0Decimals;
        const amountInFloat = parseFloat(ethers.formatUnits(amountIn, inDecimals));
        const amountOutFloat = parseFloat(ethers.formatUnits(amountOut, outDecimals));

        if (amountInFloat === 0 || amountOutFloat === 0) continue;
        // Skip dust swaps — both sides below threshold means integer-rounding midPrice
        // Threshold: 100000 minimal units (~0.1 bps max rounding deviation)
        const dustIn = 100000 / Math.pow(10, inDecimals);
        const dustOut = 100000 / Math.pow(10, outDecimals);
        if (amountInFloat < dustIn && amountOutFloat < dustOut) continue;

        // Map to token0/token1 amounts (signed convention: negative = sold by user)
        let token0Amount, token1Amount;
        if (swap0to1) {
          // User sells token0, receives token1
          token0Amount = (-amountInFloat).toString();
          token1Amount = amountOutFloat.toString();
        } else {
          // User sells token1, receives token0
          token0Amount = amountOutFloat.toString();
          token1Amount = (-amountInFloat).toString();
        }

        // midPrice in token1/token0 terms
        // For swap0to1: price = amountOut(t1) / amountIn(t0)
        // For swap1to0: price = amountIn(t1) / amountOut(t0)
        const midPrice = swap0to1
          ? (amountOutFloat / amountInFloat).toString()
          : (amountInFloat / amountOutFloat).toString();

        results.push({
          id: `${log.transactionHash}-${log.index}`,
          blockNumber: log.blockNumber,
          logIndex: log.index,
          timestamp: getBlockTimestamp(chain, log.blockNumber) ?? (() => {
            console.warn(`[Fluid] Missing timestamp for block ${log.blockNumber}`);
            return 0;
          })(),
          token0Amount,
          token1Amount,
          midPrice,
          dex: 'fluid-dex',
          poolAddress: pool,
        });
      }
    }

    return results;
  }
}

export default new FluidAdapter();
