import { wsUrl } from "../config/urls.js";
import { uniswapPoolAbi as poolAbi } from "../config/abis/index.js";
import { WebSocketProvider, Contract } from "ethers";
import { retry } from './retry.js';
import { wrapProviderSend } from './rateLimiter.js';
import { logStructured } from './logger.js';

/**
 * Creates a shared swap subscription for a Uniswap pool.
 * Multiple consumers can attach to a single WSS connection via addConsumer().
 * Each consumer has independent onSwap, paused state, and structured logger.
 *
 * @param {string} poolAddress - Uniswap pool address
 * @param {string} chain - Chain name
 * @param {Object} [options] - Optional configuration
 * @param {import('./BlockTimestampCache.js').BlockTimestampCache} [options.blockTimestampCache] - Cache for block timestamps from newHeads
 * @returns {{pool: Contract|null, provider: WebSocketProvider|null, addConsumer: Function, stop: Function}}
 */
export function createSwapSubscription(poolAddress, chain, options = {}) {
  const { blockTimestampCache } = options;
  const handle = { pool: null, provider: null };
  const consumers = [];
  let stopped = false;
  let reconnectTimeout = null;
  let reconnectDelay = 1000;
  const MAX_RECONNECT_DELAY = 30000;

  /** Log structured event for a specific consumer — use injected per-pair logger if available, else global fallback. */
  function logEventForConsumer(consumer, event, data) {
    if (consumer.structuredLogger) {
      try { consumer.structuredLogger.log({ t: Date.now(), event, ...data }); } catch (_) {}
    } else {
      logStructured(event, data);
    }
  }

  /**
   * Build a swap object from raw event parameters and resolved timestamp/blockNumber.
   * Shared between the real Swap handler and emitDummySwap.
   */
  function buildSwapObject(sender, recipient, amount0, amount1, sqrtPriceX96, liquidity, tick, blockNumber, transactionHash, timestamp, isDummy) {
    return {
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
      ...(isDummy && { dummy: true }),
    };
  }

  /**
   * Deliver a swap to a consumer (calls onSwap + structured log).
   */
  function deliverSwap(consumer, swap, sqrtPriceX96, tick, blockNumber, logIndex, transactionHash, isDummy) {
    const swapArrivalMs = Date.now();
    const sqrtPriceNum = Number(sqrtPriceX96) / (2 ** 96);
    const midPrice = sqrtPriceNum * sqrtPriceNum;

    logEventForConsumer(consumer, 'SWAP_ARRIVAL', {
      poolAddress,
      blockNumber,
      logIndex,
      txHash: transactionHash,
      tick: Number(tick),
      midPrice,
      swapArrivalMs,
      ...(isDummy && { dummy: true }),
    });

    consumer.onSwap(swap);
  }

  function scheduleReconnect(reason) {
    if (stopped) return;
    // Guard against double-reconnect (e.g., eth_subscribe failure → destroy → close event)
    if (reconnectTimeout) return;
    console.warn(`[SubscribeSwap] ${reason} — retrying in ${reconnectDelay / 1000}s...`);
    if (handle.provider) handle.provider.destroy().catch(() => {});
    handle.provider = null;
    handle.pool = null;
    reconnectTimeout = setTimeout(() => { reconnectTimeout = null; connect(); }, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
  }

  function connect() {
    if (stopped) return;

    let provider;
    try {
      provider = new WebSocketProvider(wsUrl[chain]);
    } catch (err) {
      scheduleReconnect(`WS connect failed: ${err.message}`);
      return;
    }
    wrapProviderSend(provider, { queueName: "default" });

    // Wrap provider.send to catch eth_subscribe failures (e.g., Infura -32005 rate limit).
    // ethers' SocketSubscriber.start() stores the eth_subscribe promise without .catch(),
    // so RPC-level errors (returned over a working WS) surface as unhandled rejections.
    const rateLimitedSend = provider.send.bind(provider);
    provider.send = async (method, params) => {
      try {
        return await rateLimitedSend(method, params);
      } catch (err) {
        if (method === 'eth_subscribe') {
          scheduleReconnect(`eth_subscribe failed: ${err.message}`);
          return '0x0';
        }
        throw err;
      }
    };

    const pool = new Contract(poolAddress, poolAbi, provider);

    handle.provider = provider;
    handle.pool = pool;

    if (provider.websocket) {
      provider.websocket.on("open", () => {
        console.log("[SubscribeSwap] WS connected, listening for Swap events...");
        for (const c of consumers) {
          logEventForConsumer(c, 'WS_RECONNECT', { poolAddress, service: 'swaps' });
        }
      });
      provider.websocket.on("close", () => {
        if (stopped) return;
        for (const c of consumers) {
          logEventForConsumer(c, 'WS_DISCONNECT', { poolAddress, service: 'swaps' });
        }
        scheduleReconnect('WS closed');
      });
      provider.websocket.on("error", (err) => {
        console.error("[SubscribeSwap] WS error:", err.message);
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
        reconnectDelay = 1000; // reset backoff on first successful swap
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

        const swap = buildSwapObject(sender, recipient, amount0, amount1, sqrtPriceX96, liquidity, tick, blockNumber, transactionHash, timestamp, false);

        // Fan out to all consumers that are not paused
        for (const consumer of consumers) {
          if (!consumer.paused) {
            deliverSwap(consumer, swap, sqrtPriceX96, tick, blockNumber, log.index ?? null, transactionHash, false);
          }
        }
      }
    );
  }

  /**
   * Add a consumer to this shared subscription.
   * @param {Function} onSwap - callback invoked with a parsed swap object
   * @param {Object} [opts] - Optional consumer configuration
   * @param {Object} [opts.structuredLogger] - Per-pair structured logger
   * @returns {{ paused: boolean, emitDummySwap: Function }}
   */
  handle.addConsumer = (onSwap, opts = {}) => {
    const consumer = {
      onSwap,
      paused: false,
      structuredLogger: opts.structuredLogger ?? null,

      /**
       * Inject a dummy swap ONLY to this consumer's onSwap callback.
       * Bypasses pool.emit entirely so other consumers are not affected.
       *
       * @param {Object} params
       * @param {string} params.sender
       * @param {string} params.recipient
       * @param {bigint} params.amount0
       * @param {bigint} params.amount1
       * @param {bigint} params.sqrtPriceX96
       * @param {bigint} params.liquidity
       * @param {number} params.tick
       * @param {number} params.blockNumber
       */
      async emitDummySwap({ sender, recipient, amount0, amount1, sqrtPriceX96, liquidity, tick, blockNumber }) {
        // Resolve timestamp from cache; fallback to Date.now() / 1000 for dummy swaps
        // (dummy swaps are injected on newBlock so the block should already be cached).
        let timestamp;
        if (blockTimestampCache && blockNumber != null) {
          timestamp = await blockTimestampCache.get(blockNumber);
        }
        if (timestamp == null) {
          timestamp = Math.floor(Date.now() / 1000);
        }

        const swap = buildSwapObject(sender, recipient, amount0, amount1, sqrtPriceX96, liquidity, tick, blockNumber, null, timestamp, true);
        deliverSwap(consumer, swap, sqrtPriceX96, tick, blockNumber, null, null, true);
      },
    };

    consumers.push(consumer);
    return consumer;
  };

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

