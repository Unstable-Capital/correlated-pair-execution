/**
 * Test script to observe how Swap events arrive relative to blocks.
 *
 * Key questions to answer:
 * 1. Do swaps from the same block arrive together (batch) or sequentially?
 * 2. What is the time gap between swaps in the same block?
 * 3. Do swaps arrive in logIndex order?
 * 4. How long after a block is produced do its swaps arrive?
 *
 * Usage: node test/swapTiming/observeSwapArrival.js
 */

import 'dotenv/config';
import { WebSocketProvider, Contract } from 'ethers';
import { wsUrl } from '../../config/urls.js';
import { uniswapPoolAbi as poolAbi } from '../../config/abis/index.js';

// Configuration - can override via env vars
// Base: CHAIN=base POOL_ADDRESS=0xd0b53D9277642d899DF5C87A3966A349A798F224
// Mainnet: CHAIN=mainnet POOL_ADDRESS=0x109830a1AAaD605BbF02a9dFA7B0B92EC2FB7dAa (wstETH/WETH 0.01%)
const CHAIN = process.env.CHAIN || 'base';
const POOL_ADDRESS = process.env.POOL_ADDRESS || '0xd0b53D9277642d899DF5C87A3966A349A798F224';

// Track arrival patterns
const blockSwaps = new Map(); // blockNumber -> { swaps: [], firstArrivalMs: number, lastArrivalMs: number }
const arrivalLog = [];

async function main() {
  console.log(`Observing Swap events on ${CHAIN} for pool ${POOL_ADDRESS}`);
  console.log('Press Ctrl+C to stop and see summary\n');

  const provider = new WebSocketProvider(wsUrl[CHAIN]);
  const pool = new Contract(POOL_ADDRESS, poolAbi, provider);

  // Also subscribe to new blocks to compare timing
  let lastBlockTime = null;
  provider.on('block', (blockNumber) => {
    const now = Date.now();
    console.log(`[BLOCK] #${blockNumber} received at ${new Date(now).toISOString()}`);

    // Check if we have pending swaps for previous blocks that we can now finalize
    for (const [blkNum, data] of blockSwaps.entries()) {
      if (blkNum < blockNumber && !data.finalized) {
        data.finalized = true;
        data.finalizedAtBlock = blockNumber;
        console.log(`  -> Block #${blkNum} finalized with ${data.swaps.length} swaps`);
      }
    }
    lastBlockTime = now;
  });

  pool.on('Swap', async (sender, recipient, amount0, amount1, sqrtPriceX96, liquidity, tick, event) => {
    const arrivalMs = Date.now();

    // In ethers v6, event properties are in event.log
    const log = event.log || event;
    const blockNumber = log.blockNumber ?? event.blockNumber;
    const logIndex = log.index ?? log.logIndex ?? event.index ?? -1;
    const txHash = log.transactionHash ?? event.transactionHash;

    // Get block timestamp
    let blockTimestamp = null;
    try {
      const block = await event.getBlock();
      blockTimestamp = block.timestamp;
    } catch (err) {
      console.error(`Failed to get block for swap: ${err.message}`);
    }

    // Track this swap
    if (!blockSwaps.has(blockNumber)) {
      blockSwaps.set(blockNumber, {
        swaps: [],
        firstArrivalMs: arrivalMs,
        lastArrivalMs: arrivalMs,
        blockTimestamp,
        finalized: false
      });
    }

    const blockData = blockSwaps.get(blockNumber);
    blockData.swaps.push({
      logIndex,
      txHash: txHash ? txHash.slice(0, 10) : 'unknown',
      arrivalMs,
      sqrtPriceX96: sqrtPriceX96.toString().slice(0, 15) + '...'
    });
    blockData.lastArrivalMs = arrivalMs;

    // Calculate time gaps
    const gapFromFirst = arrivalMs - blockData.firstArrivalMs;
    const gapFromLastBlock = lastBlockTime ? arrivalMs - lastBlockTime : null;

    // Log arrival
    const logEntry = {
      blockNumber,
      logIndex,
      txHash: txHash ? txHash.slice(0, 10) : 'unknown',
      arrivalMs,
      gapFromFirstInBlock: gapFromFirst,
      swapCountInBlock: blockData.swaps.length
    };
    arrivalLog.push(logEntry);

    console.log(
      `[SWAP] Block #${blockNumber} | logIndex=${logIndex} | ` +
      `tx=${txHash ? txHash.slice(0, 10) : 'unknown'}... | ` +
      `+${gapFromFirst}ms from first in block | ` +
      `#${blockData.swaps.length} in block` +
      (gapFromLastBlock !== null ? ` | ${gapFromLastBlock}ms since last block event` : '')
    );
  });

  // Handle shutdown
  process.on('SIGINT', () => {
    console.log('\n\n========== SUMMARY ==========\n');

    // Analyze arrival patterns
    let totalBlocks = 0;
    let blocksWithMultipleSwaps = 0;
    let maxSwapsInBlock = 0;
    let totalGapMs = 0;
    let gapCount = 0;
    let outOfOrderCount = 0;

    for (const [blockNum, data] of blockSwaps.entries()) {
      totalBlocks++;
      if (data.swaps.length > 1) {
        blocksWithMultipleSwaps++;

        // Check if swaps arrived in logIndex order
        let lastLogIndex = -1;
        for (const swap of data.swaps) {
          if (swap.logIndex < lastLogIndex) {
            outOfOrderCount++;
          }
          lastLogIndex = swap.logIndex;
        }

        // Calculate inter-swap gaps
        for (let i = 1; i < data.swaps.length; i++) {
          const gap = data.swaps[i].arrivalMs - data.swaps[i-1].arrivalMs;
          totalGapMs += gap;
          gapCount++;
        }
      }
      maxSwapsInBlock = Math.max(maxSwapsInBlock, data.swaps.length);
    }

    console.log(`Total blocks observed: ${totalBlocks}`);
    console.log(`Blocks with multiple swaps: ${blocksWithMultipleSwaps}`);
    console.log(`Max swaps in single block: ${maxSwapsInBlock}`);
    console.log(`Out-of-order arrivals (by logIndex): ${outOfOrderCount}`);
    if (gapCount > 0) {
      console.log(`Average gap between swaps in same block: ${(totalGapMs / gapCount).toFixed(2)}ms`);
    }

    console.log('\n--- Blocks with multiple swaps ---');
    for (const [blockNum, data] of blockSwaps.entries()) {
      if (data.swaps.length > 1) {
        console.log(`\nBlock #${blockNum} (${data.swaps.length} swaps):`);
        const sortedByArrival = [...data.swaps].sort((a, b) => a.arrivalMs - b.arrivalMs);
        const sortedByLogIndex = [...data.swaps].sort((a, b) => a.logIndex - b.logIndex);

        console.log('  Arrival order:  ', sortedByArrival.map(s => `logIdx=${s.logIndex}`).join(' -> '));
        console.log('  LogIndex order: ', sortedByLogIndex.map(s => `logIdx=${s.logIndex}`).join(' -> '));
        console.log('  Total span:', data.lastArrivalMs - data.firstArrivalMs, 'ms');
      }
    }

    process.exit(0);
  });
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
