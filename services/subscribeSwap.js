import { wsUrl, poolAbi } from "../config/websocketConfig.js";
import { WebSocketProvider, Contract } from "ethers";
import { retry } from './retry.js';
import { wrapProviderSend } from './rateLimiter.js';

/**
 * Subscribes to Uniswap Swap events via WebSocket.
 * @param {Function} onSwap - callback invoked with a parsed swap object
 */
export async function subscribeSwaps(onSwap, poolAddress, chain) {
  // Create a WebSocket provider
  const provider = new WebSocketProvider(wsUrl[chain]);
  wrapProviderSend(provider, { queueName: "default" });

  // Contract tied to the provider
  const pool = new Contract(poolAddress, poolAbi, provider);

  // Reconnect logic
  if (provider.websocket) {
    provider.websocket.on("open", () => {
      console.log("WS connected, listening for Swap events…");
    });
    provider.websocket.on("close", () => {
      console.warn("WS closed — reconnecting in 1s…");
      setTimeout(() => subscribeSwaps(onSwap, poolAddress, chain), 1000);
    });
  } else {
    console.warn(
      "Warning: provider.websocket is undefined; cannot subscribe to socket events."
    );
  }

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
      // Fetch block for timestamp (and fallback blockNumber) with retry + WS rate limiting
      const block = await retry(() => event.getBlock(), {
        retries: 3,
        delayMs: 500,
        factor: 2,
        onRetry: (err, attempt) => console.error(`[SubscribeSwap] getBlock retry ${attempt} for tx=${event.transactionHash ?? 'unknown'}:`, err)
      }).catch(err => {
        console.error('[SubscribeSwap] Failed to get block after retries; skipping event:', err);
        return null;
      });

      if (!block) return; // skip this Swap event

      // Build a normalized swap object, converting BigInts/BigNumbers → strings
      const swap = {
        sender,
        recipient,
        amount0:      amount0.toString(),
        amount1:      amount1.toString(),
        sqrtPriceX96: sqrtPriceX96.toString(),
        liquidity:    liquidity.toString(),
        tick:         tick.toString(),
        transactionHash: event.transactionHash ?? null,
        blockNumber:     event.blockNumber     ?? block.number,
        timestamp:       block.timestamp
      };

      onSwap(swap);
    }
  );
}
