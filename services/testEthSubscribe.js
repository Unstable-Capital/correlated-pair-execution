// testEthSubscribe.js

/**
 * testEthSubscribe.js
 *
 * Verifies eth_subscribe support by subscribing to newHeads over WebSocket.
 * Usage:
 *   WS_RPC_URL=wss://... node services/testEthSubscribe.js
 */

require('dotenv').config();
(async () => {
  // Dynamically import ethers v6
  const ethersModule = await import('ethers');
  const WebSocketProvider = ethersModule.providers?.WebSocketProvider ?? ethersModule.WebSocketProvider;
  if (!WebSocketProvider) {
    console.error('Error: cannot locate WebSocketProvider in ethers.');
    process.exit(1);
  }

  const wsUrl = process.env.WS_RPC_URL;
  if (!wsUrl) {
    console.error('Please set WS_RPC_URL e.g. export WS_RPC_URL=wss://...');
    process.exit(1);
  }

  const provider = new WebSocketProvider(wsUrl);

  // Wait for the underlying WebSocket to open
  try {
    await new Promise((resolve, reject) => {
      const ws = provider.websocket;
      if (!ws) return reject(new Error('No underlying websocket instance')); 
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
    });
    console.log('WebSocket connected. Testing eth_subscribe...');
  } catch (err) {
    console.error('Failed to connect websocket:', err.message || err);
    process.exit(1);
  }

  // Attempt eth_subscribe/newHeads
  try {
    const subId = await provider.send('eth_subscribe', ['newHeads']);
    console.log('eth_subscribe succeeded, subscription ID =', subId);
    // Clean up
    await provider.send('eth_unsubscribe', [subId]);
    console.log('eth_unsubscribe succeeded.');
    provider._websocket.close();
    process.exit(0);
  } catch (err) {
    console.error('eth_subscribe failed:', err.message || err);
    provider._websocket.close();
    process.exit(1);
  }
})();
