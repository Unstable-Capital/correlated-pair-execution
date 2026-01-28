/**
 * Block header subscription service.
 * Subscribes to new block headers via WebSocket for block-based strategies.
 */

import { wsUrl } from "../config/urls.js";
import { WebSocketProvider } from "ethers";
import { wrapProviderSend } from './rateLimiter.js';

/**
 * Creates a block subscription manager that handles reconnection with proper cleanup.
 * @param {Function} onBlock - Callback invoked with block number when new block arrives
 * @param {string} chain - Chain name (e.g., 'base', 'mainnet')
 * @param {object} [options] - Optional configuration
 * @param {boolean} [options.silent=false] - If true, suppress block event logs
 * @param {Function} [options.onError] - Callback invoked on WebSocket errors
 * @param {Function} [options.onDisconnect] - Callback invoked on WebSocket disconnect (before reconnect)
 * @returns {{provider: WebSocketProvider, stop: Function}} - Provider and stop function
 */
export function subscribeBlocks(onBlock, chain, options = {}) {
  const { silent = false, onError, onDisconnect } = options;
  let provider = null;
  let stopped = false;
  let reconnectTimeout = null;

  function connect() {
    if (stopped) return;

    provider = new WebSocketProvider(wsUrl[chain]);
    wrapProviderSend(provider, { queueName: "default" });

    if (provider.websocket) {
      provider.websocket.on("open", () => {
        if (!silent) console.log("[SubscribeBlocks] WS connected, listening for new blocks...");
      });
      provider.websocket.on("close", () => {
        if (stopped) return;
        if (!silent) console.warn("[SubscribeBlocks] WS closed - reconnecting in 1s...");
        if (onDisconnect) onDisconnect();
        // Destroy old provider before reconnecting to prevent memory leak
        provider.destroy().catch(() => {});
        reconnectTimeout = setTimeout(connect, 1000);
      });
      provider.websocket.on("error", (err) => {
        if (!silent) console.error("[SubscribeBlocks] WS error:", err.message);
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
  };
}
