/**
 * Block header subscription service.
 * Subscribes to new block headers via WebSocket.
 * Intercepts raw newHeads messages to cache block timestamps,
 * eliminating the need for getBlock RPC calls in subscribeSwap.
 */

import { wsUrl } from "../config/urls.js";
import { WebSocketProvider } from "ethers";
import { wrapProviderSend } from './rateLimiter.js';
import { BlockTimestampCache } from './BlockTimestampCache.js';
import { logStructured } from './logger.js';

/**
 * Creates a block subscription manager that handles reconnection with proper cleanup.
 * @param {Function} onBlock - Callback invoked with block number when new block arrives
 * @param {string} chain - Chain name (e.g., 'base', 'mainnet')
 * @param {object} [options] - Optional configuration
 * @param {boolean} [options.silent=false] - If true, suppress per-block "New block: N" logs
 * @param {Function} [options.onError] - Callback invoked on WebSocket errors
 * @param {Function} [options.onDisconnect] - Callback invoked on WebSocket disconnect (before reconnect)
 * @returns {{provider: WebSocketProvider, stop: Function, blockTimestampCache: BlockTimestampCache, structuredLoggers: Array}} - Provider, stop function, timestamp cache, and mutable loggers array
 */
export function subscribeBlocks(onBlock, chain, options = {}) {
  const { silent = false, onError, onDisconnect } = options;
  let provider = null;
  let stopped = false;
  let reconnectTimeout = null;
  const blockTimestampCache = new BlockTimestampCache();
  /** Mutable array of per-pair structured loggers — pairInitializer pushes into this. */
  const structuredLoggers = [];

  /** Log structured event — fan out to all per-pair loggers, else global fallback. */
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

  let reconnectDelay = 1000; // ms, increases on repeated failures
  const MAX_RECONNECT_DELAY = 30000;

  function scheduleReconnect(reason) {
    if (stopped) return;
    // Guard against double-reconnect (e.g., eth_subscribe failure → destroy → close event)
    if (reconnectTimeout) return;
    console.warn(`[SubscribeBlocks] ${reason} — retrying in ${reconnectDelay / 1000}s...`);
    if (provider) provider.destroy().catch(() => {});
    provider = null;
    reconnectTimeout = setTimeout(() => { reconnectTimeout = null; connect(); }, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
  }

  function connect() {
    if (stopped) return;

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
          return '0x0'; // dummy sub ID to prevent unhandled rejection in ethers internals
        }
        throw err;
      }
    };

    if (provider.websocket) {
      // Intercept raw WebSocket messages to extract block timestamps from newHeads.
      // The ws library fires EventEmitter "message" independently of ethers' onmessage
      // property handler, so this does not interfere with ethers' internal processing.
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
            console.error('[SubscribeBlocks] Unexpected error parsing WS message:', err.message);
          }
        }
      });

      provider.websocket.on("open", () => {
        console.log("[SubscribeBlocks] WS connected, listening for new blocks...");
        logEvent('WS_RECONNECT', { chain, service: 'blocks' });
      });
      provider.websocket.on("close", () => {
        if (stopped) return;
        logEvent('WS_DISCONNECT', { chain, service: 'blocks' });
        if (onDisconnect) onDisconnect();
        scheduleReconnect('WS closed');
      });
      provider.websocket.on("error", (err) => {
        console.error("[SubscribeBlocks] WS error:", err.message);
        if (onError) onError(err);
      });
    } else {
      console.warn(
        "[SubscribeBlocks] Warning: provider.websocket is undefined; cannot subscribe to socket events."
      );
    }

    // Subscribe to new blocks
    provider.on("block", (blockNumber) => {
      reconnectDelay = 1000; // reset backoff on first successful block
      if (!silent) console.log(`[SubscribeBlocks] New block: ${blockNumber}`);
      onBlock(blockNumber);
    });
  }

  function stop() {
    stopped = true;
    if (reconnectTimeout) {
      clearTimeout(reconnectTimeout);
      reconnectTimeout = null;
    }
    if (provider) {
      provider.removeAllListeners("block");
      provider.destroy().catch(() => {});
      provider = null;
    }
  }

  connect();

  return {
    get provider() { return provider; },
    stop,
    blockTimestampCache,
    structuredLoggers,
  };
}
