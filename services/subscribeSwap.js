import { wsUrl } from "../config/urls.js";
import { uniswapPoolAbi as poolAbi } from "../config/abis/index.js";
import { WebSocketProvider, Contract } from "ethers";
import { retry } from './retry.js';
import { wrapProviderSend } from './rateLimiter.js';
import { logStructured } from './logger.js';

/**
 * Subscribes to Uniswap Swap events via WebSocket.
 * Returns a mutable handle — on reconnect, handle.pool and handle.provider
 * are updated in place so the caller's reference stays valid.
 *
 * @param {Function} onSwap - callback invoked with a parsed swap object
 * @param {string} poolAddress - Uniswap pool address
 * @param {string} chain - Chain name
 * @param {Object} [options] - Optional configuration
 * @param {import('./BlockTimestampCache.js').BlockTimestampCache} [options.blockTimestampCache] - Cache for block timestamps from newHeads
 * @param {Object} [options.structuredLogger] - Per-pair structured logger (bypasses ALS fallback for multi-pair)
 */
export async function subscribeSwaps(onSwap, poolAddress, chain, options = {}) {
  const { blockTimestampCache, structuredLogger } = options;
  const handle = { pool: null, provider: null, paused: false };
  let stopped = false;
  let reconnectTimeout = null;

  /** Log structured event — use injected per-pair logger if available, else global fallback. */
  function logEvent(event, data) {
    if (structuredLogger) {
      try { structuredLogger.log({ t: Date.now(), event, ...data }); } catch (_) {}
    } else {
      logStructured(event, data);
    }
  }

  function connect() {
    if (stopped) return;
    // Destroy old provider if reconnecting
    if (handle.provider) {
      handle.provider.destroy().catch(() => {});
    }

    const provider = new WebSocketProvider(wsUrl[chain]);
    wrapProviderSend(provider, { queueName: "default" });
    const pool = new Contract(poolAddress, poolAbi, provider);

    handle.provider = provider;
    handle.pool = pool;

    if (provider.websocket) {
      provider.websocket.on("open", () => {
        console.log("[SubscribeSwap] WS connected, listening for Swap events...");
        logEvent('WS_RECONNECT', { poolAddress, service: 'swaps' });
      });
      provider.websocket.on("close", () => {
        if (stopped) return;
        console.warn("[SubscribeSwap] WS closed - reconnecting in 1s...");
        logEvent('WS_DISCONNECT', { poolAddress, service: 'swaps' });
        reconnectTimeout = setTimeout(connect, 1000);
      });
    } else {
      console.warn(
        "[SubscribeSwap] provider.websocket is undefined; cannot subscribe to socket events."
      );
    }

    pool.on(
      "Swap",
      async (
        sender,
        recipient,
        amount0,
        amount1,
        sqrtPriceX96,
        liquidity,
        tick,
        event
      ) => {
        // In manual mode (paused), skip real swaps - only process dummy swaps
        if (handle.paused && !event.dummy) {
          return;
        }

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

        const swapArrivalMs = Date.now();
        // Compute midPrice from sqrtPriceX96 for structured logging
        const sqrtPriceNum = Number(sqrtPriceX96) / (2 ** 96);
        const midPrice = sqrtPriceNum * sqrtPriceNum;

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

        logEvent('SWAP_ARRIVAL', {
          poolAddress,
          blockNumber,
          logIndex: log.index ?? null,
          txHash: transactionHash,
          tick: Number(tick),
          midPrice,
          swapArrivalMs,
          ...(event.dummy && { dummy: true }),
        });

        onSwap(swap);
      }
    );
  }

  handle.stop = () => {
    stopped = true;
    if (reconnectTimeout) {
      clearTimeout(reconnectTimeout);
      reconnectTimeout = null;
    }
    if (handle.provider) {
      handle.pool.removeAllListeners("Swap");
      handle.provider.destroy().catch(() => {});
      handle.provider = null;
      handle.pool = null;
    }
  };

  connect();
  return handle;
}
