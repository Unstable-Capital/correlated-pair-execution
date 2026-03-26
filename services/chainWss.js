/**
 * Unified WebSocket manager per chain.
 *
 * Opens a single WebSocketProvider for both newHeads (block) and Swap log
 * subscriptions, replacing the separate subscribeBlocks + subscribeSwap modules.
 *
 * Benefits:
 * - Single TCP+TLS connection per chain (halves connection count)
 * - One reconnect handler eliminates thundering herd between block/swap subs
 * - Exponential backoff with random jitter prevents rate-limit bursts on reconnect
 * - No local rate-limiter queue — the only RPC calls over WSS are eth_chainId +
 *   eth_subscribe (infrequent), so queueing them alongside HTTP RPC is wasteful
 */

import { wsUrl } from "../config/urls.js";
import { WebSocketProvider, Contract } from "ethers";
import { retry } from './retry.js';
import { BlockTimestampCache } from './BlockTimestampCache.js';
import { logStructured } from './logger.js';
const MAX_RECONNECT_DELAY = 30000;
const JITTER_MAX = 2000;

/**
 * Creates a unified WebSocket manager for a single chain.
 * Handles both block and swap subscriptions over one WebSocket connection.
 *
 * @param {string} chain - Chain name (e.g., 'base', 'mainnet')
 * @param {object} options
 * @param {Function} options.onBlock - Callback invoked with block number
 * @param {boolean} [options.silent=false] - Suppress per-block logs
 * @param {Function} [options.onError] - Callback on WS error
 * @param {Function} [options.onDisconnect] - Callback on WS disconnect (before reconnect)
 * @returns {{provider: WebSocketProvider, blockTimestampCache: BlockTimestampCache, structuredLoggers: Array, addSwapPool: Function, stop: Function}}
 */
export function createChainWss(chain, options = {}) {
  if (!chain) throw new Error('createChainWss: chain is required');
  const { onBlock, silent = false, onError, onDisconnect } = options;

  let provider = null;
  let stopped = false;
  let reconnectTimeout = null;
  let reconnectDelay = 1000;

  const blockTimestampCache = new BlockTimestampCache();
  /** Mutable array of per-pair structured loggers — pairInitializer pushes into this. */
  const structuredLoggers = [];

  // Swap pool registrations: poolAddress (lowercase) → SwapPool
  const swapPools = new Map();

  // ── Structured logging helpers ──────────────────────────────────────

  /** Fan out a block-level structured event to all per-pair loggers (or global fallback). */
  function logEvent(event, data) {
    if (structuredLoggers.length > 0) {
      const entry = { t: Date.now(), event, ...data };
      for (const logger of structuredLoggers) {
        try { logger.log(entry); } catch (_) {}
      }
    } else {
      logStructured(event, data);
    }
  }

  /** Log structured event for a specific swap consumer. */
  function logEventForConsumer(consumer, event, data) {
    if (consumer.structuredLogger) {
      try { consumer.structuredLogger.log({ t: Date.now(), event, ...data }); } catch (_) {}
    } else {
      logStructured(event, data);
    }
  }

  // ── Reconnection with backoff + jitter ──────────────────────────────

  function scheduleReconnect(reason) {
    if (stopped) return;
    if (reconnectTimeout) return; // Guard against double-reconnect
    const jitter = Math.floor(Math.random() * JITTER_MAX);
    const delay = reconnectDelay + jitter;
    console.warn(`[ChainWSS:${chain}] ${reason} — retrying in ${(delay / 1000).toFixed(1)}s...`);
    if (provider) provider.destroy().catch(() => {});
    provider = null;
    // Null out pool references (provider is gone)
    for (const sp of swapPools.values()) sp.pool = null;
    reconnectTimeout = setTimeout(() => { reconnectTimeout = null; connect(); }, delay);
    reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
  }

  // ── Swap helpers (shared between real events and dummy injection) ───

  function buildSwapObject(parsed, blockNumber, transactionHash, timestamp, isDummy) {
    return {
      sender:       parsed.sender,
      recipient:    parsed.recipient,
      amount0:      parsed.amount0.toString(),
      amount1:      parsed.amount1.toString(),
      sqrtPriceX96: parsed.sqrtPriceX96.toString(),
      liquidity:    parsed.liquidity.toString(),
      tick:         parsed.tick.toString(),
      transactionHash,
      blockNumber,
      timestamp,
      ...(parsed.midPrice != null && { midPrice: parsed.midPrice }),
      ...(isDummy && { dummy: true }),
    };
  }

  function deliverSwap(consumer, swap, poolAddress, blockNumber, logIndex, transactionHash, isDummy) {
    const swapArrivalMs = Date.now();

    // Use pre-computed midPrice if available (non-Uniswap adapters), else derive from sqrtPriceX96
    let midPrice;
    if (swap.midPrice != null) {
      midPrice = swap.midPrice;
    } else {
      const sqrtPriceNum = Number(swap.sqrtPriceX96) / (2 ** 96);
      midPrice = sqrtPriceNum * sqrtPriceNum;
    }

    logEventForConsumer(consumer, 'SWAP_ARRIVAL', {
      poolAddress,
      blockNumber,
      logIndex,
      txHash: transactionHash,
      tick: Number(swap.tick),
      midPrice,
      swapArrivalMs,
      ...(isDummy && { dummy: true }),
    });

    consumer.onSwap(swap);
  }

  // ── Swap event listener (attached per pool on each connect) ─────────

  function attachSwapListener(sp) {
    const { pool, poolAddress, adapter } = sp;

    pool.on(adapter.eventName, async (...args) => {
      reconnectDelay = 1000; // Reset backoff on successful event

      // Last arg is the ethers Event/Log object
      const event = args[args.length - 1];
      const parsed = adapter.parseSwapEvent(...args);

      const log = event.log ?? event;
      let blockNumber = log.blockNumber;
      const transactionHash = log.transactionHash ?? null;

      // Resolve block timestamp from shared cache (fed by newHeads interception).
      let timestamp;
      if (blockNumber != null) {
        timestamp = await blockTimestampCache.get(blockNumber);
      }
      if (timestamp == null) {
        const block = await retry(() => event.getBlock(), {
          label: `[ChainWSS:${chain}] getBlock tx=${transactionHash ?? 'unknown'}`
        }).catch(err => {
          console.error(`[ChainWSS:${chain}] Failed to get block after retries; skipping event:`, err);
          return null;
        });
        if (!block) return;
        timestamp = block.timestamp;
        if (blockNumber == null) blockNumber = block.number;
      }

      const swap = buildSwapObject(parsed, blockNumber, transactionHash, timestamp, false);

      for (const consumer of sp.consumers) {
        if (!consumer.paused) {
          deliverSwap(consumer, swap, poolAddress, blockNumber, log.index ?? null, transactionHash, false);
        }
      }
    });
  }

  // ── Main connect function ───────────────────────────────────────────

  function connect() {
    if (stopped) return;

    try {
      provider = new WebSocketProvider(wsUrl[chain]);
    } catch (err) {
      scheduleReconnect(`WS connect failed: ${err.message}`);
      return;
    }

    // No wrapProviderSend — the only RPC calls over WSS are eth_chainId +
    // eth_subscribe (infrequent). Rate-limiting these is counterproductive.

    // Wrap provider.send to catch eth_subscribe failures (e.g., Infura -32005 rate limit).
    // ethers' SocketSubscriber.start() stores the eth_subscribe promise without .catch(),
    // so RPC-level errors surface as unhandled rejections.
    const originalSend = provider.send.bind(provider);
    provider.send = async (method, params) => {
      try {
        return await originalSend(method, params);
      } catch (err) {
        if (method === 'eth_subscribe') {
          scheduleReconnect(`eth_subscribe failed: ${err.message}`);
          return '0x0'; // dummy sub ID to prevent unhandled rejection in ethers internals
        }
        throw err;
      }
    };

    if (provider.websocket) {
      // Intercept raw WebSocket messages to extract block timestamps from newHeads.
      provider.websocket.on("message", (data) => {
        try {
          const text = typeof data === 'string' ? data : data.toString();
          const msg = JSON.parse(text);
          if (msg.method !== 'eth_subscription') return;
          const result = msg.params && msg.params.result;
          if (!result || result.number == null || result.timestamp == null) return;
          const blockNumber = parseInt(result.number, 16);
          const timestamp = parseInt(result.timestamp, 16);
          if (Number.isFinite(blockNumber) && Number.isFinite(timestamp)) {
            blockTimestampCache.set(blockNumber, timestamp);
            logEvent('BLOCK_ARRIVAL', {
              chain,
              blockNumber,
              onChainTs: timestamp,
              arrivalMs: Date.now(),
              baseFeePerGas: result.baseFeePerGas ?? null,
              gasUsed: result.gasUsed ?? null,
            });
          }
        } catch (err) {
          if (!(err instanceof SyntaxError)) {
            console.error(`[ChainWSS:${chain}] Unexpected error parsing WS message:`, err.message);
          }
        }
      });

      provider.websocket.on("open", () => {
        const poolCount = swapPools.size;
        console.log(`[ChainWSS:${chain}] WS connected (blocks + ${poolCount} swap pool${poolCount !== 1 ? 's' : ''})`);
        logEvent('WS_RECONNECT', { chain, service: 'unified' });
      });

      provider.websocket.on("close", () => {
        if (stopped) return;
        logEvent('WS_DISCONNECT', { chain, service: 'unified' });
        if (onDisconnect) onDisconnect();
        scheduleReconnect('WS closed');
      });

      provider.websocket.on("error", (err) => {
        console.error(`[ChainWSS:${chain}] WS error:`, err.message);
        if (onError) onError(err);
      });
    } else {
      console.warn(`[ChainWSS:${chain}] provider.websocket is undefined; cannot subscribe to socket events.`);
    }

    // Block subscription
    provider.on("block", (blockNumber) => {
      reconnectDelay = 1000; // Reset backoff on successful event
      if (!silent) console.log(`[ChainWSS:${chain}] New block: ${blockNumber}`);
      if (onBlock) onBlock(blockNumber);
    });

    // Swap subscriptions — create Contract on new provider for each registered pool
    for (const sp of swapPools.values()) {
      sp.pool = new Contract(sp.poolAddress, sp.adapter.eventAbi, provider);
      attachSwapListener(sp);
    }
  }

  // ── Public API: addSwapPool ─────────────────────────────────────────

  /**
   * Register a swap pool for Swap event monitoring.
   * Idempotent — returns the existing handle if the pool is already registered.
   * Returns a handle compatible with the createSwapSubscription API.
   *
   * @param {string} poolAddress
   * @param {IPoolAdapter} [adapter] - Pool adapter (defaults to UniswapV3PoolAdapter)
   * @returns {{ pool: Contract|null, provider: WebSocketProvider|null, addConsumer: Function, stop: Function }}
   */
  function addSwapPool(poolAddress, adapter) {
    if (!adapter) throw new Error(`addSwapPool: adapter is required for pool ${poolAddress}`);
    const key = poolAddress.toLowerCase();
    if (swapPools.has(key)) {
      return swapPools.get(key).handle;
    }

    const sp = {
      poolAddress,
      pool: null,
      adapter: adapter,
      consumers: [],
      handle: null,
    };

    const handle = {
      get pool() { return sp.pool; },
      get provider() { return provider; },

      /**
       * Add a consumer to this swap pool subscription.
       * @param {Function} onSwap - callback invoked with a parsed swap object
       * @param {Object} [opts]
       * @param {Object} [opts.structuredLogger] - Per-pair structured logger
       * @returns {{ paused: boolean, emitDummySwap: Function }}
       */
      addConsumer(onSwap, opts = {}) {
        const consumer = {
          onSwap,
          paused: false,
          structuredLogger: opts.structuredLogger ?? null,

          /**
           * Inject a dummy swap ONLY to this consumer's onSwap callback.
           * Bypasses pool.emit entirely so other consumers are not affected.
           */
          async emitDummySwap({ sender, recipient, amount0, amount1, sqrtPriceX96, liquidity, tick, blockNumber, midPrice }) {
            let timestamp;
            if (blockNumber != null) {
              timestamp = await blockTimestampCache.get(blockNumber);
            }
            if (timestamp == null) {
              timestamp = Math.floor(Date.now() / 1000);
            }

            const parsed = {
              sender, recipient,
              amount0: amount0.toString(),
              amount1: amount1.toString(),
              sqrtPriceX96: sqrtPriceX96.toString(),
              liquidity: liquidity.toString(),
              tick: tick.toString(),
              midPrice: midPrice ?? null,
            };
            const swap = buildSwapObject(parsed, blockNumber, null, timestamp, true);
            deliverSwap(consumer, swap, poolAddress, blockNumber, null, null, true);
          },
        };

        sp.consumers.push(consumer);
        return consumer;
      },

      stop() {
        if (sp.pool) sp.pool.removeAllListeners(adapter.eventName);
        swapPools.delete(key);
      },
    };

    sp.handle = handle;
    swapPools.set(key, sp);

    // If already connected, create Contract and attach listener immediately
    if (provider) {
      sp.pool = new Contract(poolAddress, adapter.eventAbi, provider);
      attachSwapListener(sp);
    }

    return handle;
  }

  // ── Public API: stop ────────────────────────────────────────────────

  function stop() {
    stopped = true;
    if (reconnectTimeout) {
      clearTimeout(reconnectTimeout);
      reconnectTimeout = null;
    }
    if (provider) {
      provider.removeAllListeners("block");
      for (const sp of swapPools.values()) {
        if (sp.pool) sp.pool.removeAllListeners(sp.adapter.eventName);
      }
      provider.destroy().catch(() => {});
      provider = null;
    }
  }

  // ── Initialize ──────────────────────────────────────────────────────

  connect();

  return {
    get provider() { return provider; },
    blockTimestampCache,
    structuredLoggers,
    addSwapPool,
    stop,
  };
}
