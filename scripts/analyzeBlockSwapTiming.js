#!/usr/bin/env node
/**
 * Analyzes timing relationship between newBlock and newSwap events.
 *
 * Helps determine optimal debounce/finalization period by measuring:
 * - When block headers arrive relative to swap log events
 * - Whether swaps within a block arrive in a batch or trickle in over time
 * - The "swap spread" (time between first and last swap in a block)
 *
 * Usage: node scripts/analyzeBlockSwapTiming.js <chain> <poolAddress> [duration_seconds]
 *
 * Example:
 *   node scripts/analyzeBlockSwapTiming.js base 0xd0b53D9277642d899DF5C87A3966A349A798F224 300
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { wsUrl } from '../config/urls.js';
import { uniswapPoolAbi as poolAbi } from '../config/abis/index.js';
import { WebSocketProvider, Contract } from 'ethers';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Parse args
const [,, chain, poolAddress, durationArg] = process.argv;
const duration = parseInt(durationArg || '120', 10) * 1000; // default 2 minutes

if (!chain || !poolAddress) {
  console.error('Usage: node scripts/analyzeBlockSwapTiming.js <chain> <poolAddress> [duration_seconds]');
  console.error('Example: node scripts/analyzeBlockSwapTiming.js base 0xd0b53D9277642d899DF5C87A3966A349A798F224 120');
  process.exit(1);
}

if (!wsUrl[chain]) {
  console.error(`No WebSocket URL configured for chain: ${chain}`);
  process.exit(1);
}

// Collect all output for writing to md file
const outputLines = [];
const origLog = console.log.bind(console);
console.log = (...args) => {
  const line = args.join(' ');
  outputLines.push(line);
  origLog(...args);
};

function writeReport() {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const filename = `block-swap-timing_${chain}_${timestamp}.md`;
  const filepath = path.join(__dirname, filename);
  const content = `# Block/Swap Timing Analysis\n\n\`\`\`\n${outputLines.join('\n')}\n\`\`\`\n`;
  fs.writeFileSync(filepath, content);
  origLog(`\nReport written to: ${filepath}`);
}

console.log(`\n=== Block/Swap Timing Analysis ===`);
console.log(`Chain: ${chain}`);
console.log(`Pool: ${poolAddress}`);
console.log(`Duration: ${duration / 1000}s`);
console.log(`Started: ${new Date().toISOString()}\n`);

// Data collection
const blockEvents = new Map();  // blockNumber → { blockArrivedAt, swaps: [{arrivedAt, logIndex, txHash}] }

function getBlockData(blockNum) {
  if (!blockEvents.has(blockNum)) {
    blockEvents.set(blockNum, {
      blockArrivedAt: null,
      swaps: [],
    });
  }
  return blockEvents.get(blockNum);
}

// Single WebSocket provider for both block headers and swap events
const provider = new WebSocketProvider(wsUrl[chain]);

// Intercept raw newHeads for block arrival timing (before ethers processes them)
provider.websocket.on("message", (raw) => {
  try {
    const msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString());
    if (msg.method !== 'eth_subscription') return;
    const result = msg.params && msg.params.result;
    // newHeads has number/parentHash; swap logs have topics/data — filter by number + parentHash
    if (!result || result.number == null || result.parentHash == null || result.topics != null) return;
    const blockNumber = parseInt(result.number, 16);
    if (!Number.isFinite(blockNumber)) return;

    const now = performance.now();
    const data = getBlockData(blockNumber);
    data.blockArrivedAt = now;
    console.log(`[${new Date().toISOString()}] BLOCK ${blockNumber}`);
  } catch (err) {
    if (!(err instanceof SyntaxError)) {
      console.error('WS parse error:', err.message);
    }
  }
});

// Subscribe to blocks (needed to keep ethers' subscription active)
provider.on("block", () => {});

// Subscribe to swaps
const pool = new Contract(poolAddress, poolAbi, provider);

pool.on('Swap', (sender, recipient, amount0, amount1, sqrtPriceX96, liquidity, tick, event) => {
  const swapArrivedAt = performance.now();
  // ethers v6: event is ContractEventPayload, block/tx info is on event.log
  const log = event.log || event;
  const blockNum = log.blockNumber;
  const logIndex = log.index ?? log.logIndex;
  const txHash = log.transactionHash?.slice(0, 10);
  const data = getBlockData(blockNum);

  data.swaps.push({
    arrivedAt: swapArrivedAt,
    logIndex,
    txHash,
  });

  const delta = data.blockArrivedAt != null
    ? `block+${(swapArrivedAt - data.blockArrivedAt).toFixed(0)}ms`
    : 'no block yet';
  console.log(`[${new Date().toISOString()}] SWAP  block=${blockNum} logIndex=${logIndex} tx=${txHash} (${delta})`);
});

// Analysis function
function analyzeData() {
  console.log(`\n${'='.repeat(80)}`);
  console.log('TIMING ANALYSIS RESULTS');
  console.log('='.repeat(80));

  const blocksWithSwaps = [];
  const blocksWithoutSwaps = [];

  for (const [blockNum, data] of blockEvents) {
    if (data.swaps.length > 0) {
      blocksWithSwaps.push({ blockNum, ...data });
    } else {
      blocksWithoutSwaps.push({ blockNum, ...data });
    }
  }

  console.log(`\nBlocks observed: ${blockEvents.size}`);
  console.log(`  - With swaps: ${blocksWithSwaps.length}`);
  console.log(`  - Without swaps: ${blocksWithoutSwaps.length}`);
  console.log(`  - Total swaps: ${blocksWithSwaps.reduce((sum, b) => sum + b.swaps.length, 0)}`);

  if (blocksWithSwaps.length === 0) {
    console.log('\nNo swaps observed. Try a longer duration or more active pool.');
    return;
  }

  // --- Per-block detail ---
  console.log(`\n--- Per-Block Detail ---\n`);

  const timingStats = {
    blockFirst: 0,
    swapFirst: 0,
    noBlockHeader: 0,
    firstSwapDeltas: [],    // (first swap) - (block header), ms
    lastSwapDeltas: [],     // (last swap) - (block header), ms
    swapSpreads: [],        // (last swap) - (first swap) within a block, ms
    swapCounts: [],         // number of swaps per block (only blocks with swaps)
    outOfOrderBlocks: [],   // blocks where arrival order != logIndex order
  };

  for (const { blockNum, blockArrivedAt, swaps } of blocksWithSwaps) {
    const sorted = [...swaps].sort((a, b) => a.arrivedAt - b.arrivedAt);
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const spread = last.arrivedAt - first.arrivedAt;

    timingStats.swapSpreads.push(spread);
    timingStats.swapCounts.push(swaps.length);

    if (blockArrivedAt === null) {
      timingStats.noBlockHeader++;
      console.log(`Block ${blockNum}: NO BLOCK HEADER | ${swaps.length} swap(s) | spread=${spread.toFixed(0)}ms`);
    } else {
      const firstDelta = first.arrivedAt - blockArrivedAt;
      const lastDelta = last.arrivedAt - blockArrivedAt;
      timingStats.firstSwapDeltas.push(firstDelta);
      timingStats.lastSwapDeltas.push(lastDelta);

      if (firstDelta > 0) {
        timingStats.blockFirst++;
      } else {
        timingStats.swapFirst++;
      }

      const order = firstDelta > 0 ? 'BLOCK first' : 'SWAP first';
      console.log(
        `Block ${blockNum}: ${order} | ` +
        `firstSwap=${firstDelta > 0 ? '+' : ''}${firstDelta.toFixed(0)}ms | ` +
        `lastSwap=${lastDelta > 0 ? '+' : ''}${lastDelta.toFixed(0)}ms | ` +
        `${swaps.length} swap(s) | spread=${spread.toFixed(0)}ms`
      );

      // Show individual swap arrival offsets for multi-swap blocks
      if (swaps.length > 1) {
        for (const s of sorted) {
          const offset = s.arrivedAt - blockArrivedAt;
          console.log(`    swap logIndex=${s.logIndex} tx=${s.txHash} @ ${offset > 0 ? '+' : ''}${offset.toFixed(0)}ms`);
        }

        // Check if arrival order matches logIndex order
        const byArrival = sorted; // already sorted by arrivedAt
        let outOfOrder = false;
        for (let j = 1; j < byArrival.length; j++) {
          if (byArrival[j].logIndex < byArrival[j - 1].logIndex) {
            outOfOrder = true;
            break;
          }
        }
        if (outOfOrder) {
          console.log(`    ⚠ OUT OF ORDER: arrival order does not match logIndex order`);
          timingStats.outOfOrderBlocks.push(blockNum);
        }
      }
    }
  }

  // --- Summary Statistics ---
  console.log(`\n--- Summary Statistics ---\n`);

  const total = blocksWithSwaps.length;
  console.log(`Event Order:`);
  console.log(`  Block header first: ${timingStats.blockFirst} (${(timingStats.blockFirst / total * 100).toFixed(1)}%)`);
  console.log(`  Swap first:         ${timingStats.swapFirst} (${(timingStats.swapFirst / total * 100).toFixed(1)}%)`);
  console.log(`  No block header:    ${timingStats.noBlockHeader}`);

  function printStats(label, values) {
    if (values.length === 0) return;
    const sorted = [...values].sort((a, b) => a - b);
    const avg = sorted.reduce((a, b) => a + b, 0) / sorted.length;
    const median = sorted[Math.floor(sorted.length / 2)];
    console.log(`\n${label} (n=${sorted.length}):`);
    console.log(`  Min:    ${sorted[0].toFixed(0)}ms`);
    console.log(`  P10:    ${sorted[Math.floor(sorted.length * 0.1)].toFixed(0)}ms`);
    console.log(`  Median: ${median.toFixed(0)}ms`);
    console.log(`  Avg:    ${avg.toFixed(0)}ms`);
    console.log(`  P90:    ${sorted[Math.floor(sorted.length * 0.9)].toFixed(0)}ms`);
    console.log(`  Max:    ${sorted[sorted.length - 1].toFixed(0)}ms`);
  }

  const multiSwapBlocks = blocksWithSwaps.filter(b => b.swaps.length > 1).length;
  console.log(`\nLog order (multi-swap blocks only, n=${multiSwapBlocks}):`);
  console.log(`  In order:     ${multiSwapBlocks - timingStats.outOfOrderBlocks.length}`);
  console.log(`  Out of order: ${timingStats.outOfOrderBlocks.length}`);
  if (timingStats.outOfOrderBlocks.length > 0) {
    console.log(`  Blocks:       ${timingStats.outOfOrderBlocks.join(', ')}`);
  }

  printStats('First swap delta (firstSwap - blockHeader)', timingStats.firstSwapDeltas);
  printStats('Last swap delta (lastSwap - blockHeader)', timingStats.lastSwapDeltas);
  printStats('Swap spread (lastSwap - firstSwap per block)', timingStats.swapSpreads);

  // Swap count distribution
  if (timingStats.swapCounts.length > 0) {
    const counts = [...timingStats.swapCounts].sort((a, b) => a - b);
    const avg = counts.reduce((a, b) => a + b, 0) / counts.length;
    console.log(`\nSwaps per block (blocks with swaps only):`);
    console.log(`  Min: ${counts[0]}, Median: ${counts[Math.floor(counts.length / 2)]}, Avg: ${avg.toFixed(1)}, Max: ${counts[counts.length - 1]}`);
  }

  console.log(`\n${'='.repeat(80)}\n`);
}

// Run for specified duration, then analyze
console.log(`Collecting data for ${duration / 1000} seconds...\n`);

setTimeout(() => {
  console.log('\nStopping subscriptions...');
  provider.destroy().catch(() => {});
  analyzeData();
  writeReport();
  process.exit(0);
}, duration);

// Handle Ctrl+C gracefully
process.on('SIGINT', () => {
  console.log('\n\nInterrupted, analyzing collected data...');
  provider.destroy().catch(() => {});
  analyzeData();
  writeReport();
  process.exit(0);
});
