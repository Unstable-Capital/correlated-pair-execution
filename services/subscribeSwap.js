// services/subscribeSwap.js

// Configuration (CJS)
const { wsUrl, poolAddress, poolAbi } = require("../config/websocketConfig");

// Lazy‐load ethers exports (ESM)
let WebSocketProvider, Contract;
let ethersLoaded = false;
async function loadEthers() {
  if (!ethersLoaded) {
    const mod = await import("ethers");
    WebSocketProvider = mod.WebSocketProvider;
    Contract         = mod.Contract;
    ethersLoaded     = true;
  }
}

/**
 * Subscribes to Uniswap Swap events via WebSocket.
 * @param {Function} onSwap - callback invoked with a parsed swap object
 */
async function subscribeSwaps(onSwap) {
  // Ensure ethers exports are loaded
  await loadEthers();

  // Create a WebSocket provider
  const provider = new WebSocketProvider(wsUrl);

  // Contract tied to the provider
  const pool = new Contract(poolAddress, poolAbi, provider);

  // Reconnect logic (if supported by your ethers version)
  if (provider.websocket) {
    provider.websocket.on("open", () => {
      console.log("WS connected, listening for Swap events…");
    });
    provider.websocket.on("close", () => {
      console.warn("WS closed — reconnecting in 1s…");
      setTimeout(() => subscribeSwaps(onSwap), 1000);
    });
  } else {
    console.warn(
      "Warning: provider.websocket is undefined; cannot subscribe to socket events."
    );
  }

  // ←─── CHANGED HERE ───→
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
      // Fetch block for timestamp (and fallback blockNumber)
      const block = await event.getBlock();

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

module.exports = { subscribeSwaps };
