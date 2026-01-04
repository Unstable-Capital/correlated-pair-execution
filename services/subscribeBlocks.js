/**
 * Block header subscription service.
 * Subscribes to new block headers via WebSocket for block-based strategies.
 */

import { wsUrl } from "../config/websocketConfig.js";
import { WebSocketProvider } from "ethers";
import { wrapProviderSend } from './rateLimiter.js';

/**
 * Creates a block subscription manager that handles reconnection with proper cleanup.
 * @param {Function} onBlock - Callback invoked with block number when new block arrives
 * @param {string} chain - Chain name (e.g., 'base', 'mainnet')
 * @returns {{provider: WebSocketProvider, stop: Function}} - Provider and stop function
 */
export function subscribeBlocks(onBlock, chain) {
  let provider = null;
  let stopped = false;
  let reconnectTimeout = null;

  function connect() {
    if (stopped) return;

    provider = new WebSocketProvider(wsUrl[chain]);
    wrapProviderSend(provider, { queueName: "default" });

    if (provider.websocket) {
      provider.websocket.on("open", () => {
        console.log("[SubscribeBlocks] WS connected, listening for new blocks...");
      });
      provider.websocket.on("close", () => {
        if (stopped) return;
        console.warn("[SubscribeBlocks] WS closed - reconnecting in 1s...");
        // Destroy old provider before reconnecting to prevent memory leak
        provider.destroy().catch(() => {});
        reconnectTimeout = setTimeout(connect, 1000);
      });
      provider.websocket.on("error", (err) => {
        console.error("[SubscribeBlocks] WS error:", err.message);
      });
    } else {
      console.warn(
        "[SubscribeBlocks] Warning: provider.websocket is undefined; cannot subscribe to socket events."
      );
    }

    // Subscribe to new blocks
    provider.on("block", (blockNumber) => {
      console.log(`[SubscribeBlocks] New block: ${blockNumber}`);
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
