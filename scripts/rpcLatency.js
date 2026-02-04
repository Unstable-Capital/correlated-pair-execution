#!/usr/bin/env node
/**
 * Measures HTTP RPC and WebSocket round-trip latency.
 *
 * Usage: node scripts/rpcLatency.js [chain] [rounds]
 *
 * Example:
 *   node scripts/rpcLatency.js base 20
 */

import { rpcUrl, wsUrl } from '../config/urls.js';
import { WebSocketProvider } from 'ethers';

const [,, chain = 'base', roundsArg = '10'] = process.argv;
const rounds = parseInt(roundsArg, 10);

const httpUrl = rpcUrl[chain];
const wsEndpoint = wsUrl[chain];

if (!httpUrl) {
  console.error(`No RPC URL configured for chain: ${chain}`);
  process.exit(1);
}

console.log(`\n=== RPC Latency Test ===`);
console.log(`Chain: ${chain}`);
console.log(`Rounds: ${rounds}`);
console.log(`HTTP:   ${httpUrl.replace(/\/[^/]{20,}$/, '/***')}`);
console.log(`WS:     ${wsEndpoint ? wsEndpoint.replace(/\/[^/]{20,}$/, '/***') : 'not configured'}\n`);

// --- HTTP RPC latency ---
async function testHttp() {
  console.log(`--- HTTP RPC (eth_blockNumber) ---\n`);
  const times = [];

  for (let i = 0; i < rounds; i++) {
    const start = performance.now();
    const res = await fetch(httpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
    });
    await res.json();
    const ms = performance.now() - start;
    times.push(ms);
    console.log(`  [${i + 1}/${rounds}] ${ms.toFixed(0)}ms`);
  }

  printStats('HTTP RTT', times);
}

// --- WebSocket latency ---
async function testWs() {
  if (!wsEndpoint) {
    console.log(`\n--- WebSocket: skipped (not configured) ---\n`);
    return;
  }

  console.log(`\n--- WebSocket RPC (eth_blockNumber) ---\n`);
  const provider = new WebSocketProvider(wsEndpoint);

  // Wait for connection
  await new Promise((resolve) => {
    provider.websocket.on('open', resolve);
  });

  const times = [];

  for (let i = 0; i < rounds; i++) {
    const start = performance.now();
    await provider.send('eth_blockNumber', []);
    const ms = performance.now() - start;
    times.push(ms);
    console.log(`  [${i + 1}/${rounds}] ${ms.toFixed(0)}ms`);
  }

  printStats('WebSocket RTT', times);
  await provider.destroy().catch(() => {});
}

function printStats(label, times) {
  const sorted = [...times].sort((a, b) => a - b);
  const avg = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  const median = sorted[Math.floor(sorted.length / 2)];
  console.log(`\n  ${label} (n=${sorted.length}):`);
  console.log(`    Min:    ${sorted[0].toFixed(0)}ms`);
  console.log(`    Median: ${median.toFixed(0)}ms`);
  console.log(`    Avg:    ${avg.toFixed(0)}ms`);
  console.log(`    Max:    ${sorted[sorted.length - 1].toFixed(0)}ms`);
}

await testHttp();
await testWs();

console.log('\nDone.');
process.exit(0);
