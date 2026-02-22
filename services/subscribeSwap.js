import { wsUrl } from "../config/urls.js";
import { uniswapPoolAbi as poolAbi } from "../config/abis/index.js";
import { WebSocketProvider, Contract } from "ethers";
import { retry } from './retry.js';
import { wrapProviderSend } from './rateLimiter.js';

/**
 * Subscribes to Uniswap Swap events via WebSocket.
 * @param {Function} onSwap - callback invoked with a parsed swap object
 * @param {string} poolAddress - Uniswap pool address
 * @param {string} chain - Chain name
 * @param {Object} [options] - Optional configuration
 * @param {import('./BlockTimestampCache.js').BlockTimestampCache} [options.blockTimestampCache] - Cache for block timestamps from newHeads
 */
export async function subscribeSwaps(onSwap, poolAddress, chain, options = {}) {
  const { blockTimestampCache } = options;
  // Create a WebSocket provider
  const provider = new WebSocketProvider(wsUrl[chain]);
  wrapProviderSend(provider, { queueName: "default" });

  // Contract tied to the provider
  const pool = new Contract(poolAddress, poolAbi, provider);

  // Reconnect logic
  if (provider.websocket) {
    provider.websocket.on("open", () => {
      console.log("[SubscribeSwap] WS connected, listening for Swap events...");
    });
    provider.websocket.on("close", () => {
      console.warn("[SubscribeSwap] WS closed - reconnecting in 1s...");
      setTimeout(() => subscribeSwaps(onSwap, poolAddress, chain, options), 1000);
    });
  } else {
    console.warn(
      "[SubscribeSwap] provider.websocket is undefined; cannot subscribe to socket events."
    );
  }

  // Return handle for controlling subscription (manual signal mode)
  const handle = { pool, provider, paused: false };

  // Destructure *all* Swap params PLUS the event object:
  pool.on(
    "Swap",
    async (
      sender,        // indexed address
      recipient,     // indexed address
      amount0,       // int256
      amount1,       // int256
      sqrtPriceX96,  // uint160
      liquidity,     // uint128
      tick,          // int24
      event          // Event object
    ) => {
      // In manual mode (paused), skip real swaps - only process dummy swaps
      if (handle.paused && !event.dummy) {
        return;
      }

      // ethers v6: event is a ContractEventPayload — blockNumber/transactionHash
      // live on event.log (the underlying EventLog), not directly on the payload.
      const log = event.log ?? event;
      let blockNumber = log.blockNumber;
      const transactionHash = log.transactionHash ?? null;

      // Resolve block timestamp from cache (fed by subscribeBlocks newHeads interception).
      // Falls back to getBlock RPC on cache miss/timeout or if no cache is available.
      let timestamp;
      if (blockTimestampCache && blockNumber != null) {
        timestamp = await blockTimestampCache.get(blockNumber);
      }
      if (timestamp == null) {
        const block = await retry(() => event.getBlock(), {
          label: `[SubscribeSwap] getBlock tx=${transactionHash ?? 'unknown'}`
        }).catch(err => {
          console.error('[SubscribeSwap] Failed to get block after retries; skipping event:', err);
          return null;
        });
        if (!block) return;
        timestamp = block.timestamp;
        if (blockNumber == null) blockNumber = block.number;
      }

      // Build a normalized swap object, converting BigInts/BigNumbers → strings
      const swap = {
        sender,
        recipient,
        amount0:      amount0.toString(),
        amount1:      amount1.toString(),
        sqrtPriceX96: sqrtPriceX96.toString(),
        liquidity:    liquidity.toString(),
        tick:         tick.toString(),
        transactionHash,
        blockNumber,
        timestamp,
        ...(event.dummy && { dummy: true }),
      };

      onSwap(swap);
    }
  );

  return handle;
}
