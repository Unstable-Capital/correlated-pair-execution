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

  function connect() {
    if (stopped) return;

    provider = new WebSocketProvider(wsUrl[chain]);
    wrapProviderSend(provider, { queueName: "default" });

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
        console.warn("[SubscribeBlocks] WS closed - reconnecting in 1s...");
        logEvent('WS_DISCONNECT', { chain, service: 'blocks' });
        if (onDisconnect) onDisconnect();
        // Destroy old provider before reconnecting to prevent memory leak
        provider.destroy().catch(() => {});
        reconnectTimeout = setTimeout(connect, 1000);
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
