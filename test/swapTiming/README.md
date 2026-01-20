# Swap Timing Analysis

This folder contains tools and findings for analyzing how Uniswap Swap events arrive relative to block production.

## Test Script

**`observeSwapArrival.js`** - Subscribes to Swap events and block headers to measure:
- Whether swaps from the same block arrive together or sequentially
- Time gaps between swaps in the same block
- Whether swaps arrive in `logIndex` order
- Timing relative to block header arrival

### Usage

```bash
# Base (default)
node test/swapTiming/observeSwapArrival.js

# Mainnet
CHAIN=mainnet POOL_ADDRESS=0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640 node test/swapTiming/observeSwapArrival.js
```

Press `Ctrl+C` to stop and see summary statistics.

---

## Test Results

### Mainnet (Ethereum)

| Parameter | Value |
|-----------|-------|
| **Test Date** | 2025-12-31 |
| **Test Time** | 03:41 - 03:52 UTC |
| **Duration** | 10 minutes |
| **Pool** | USDC/WETH 0.05% (`0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640`) |
| **Block Time** | ~12 seconds |

#### Sample Size
- **Blocks observed**: 48 (with block headers)
- **Blocks with swaps**: 15
- **Blocks with multiple swaps**: 7 (47%)
- **Max swaps in single block**: 3

#### Key Findings

| Metric | Value |
|--------|-------|
| Out-of-order arrivals (by logIndex) | **0** |
| Average gap between swaps in same block | **0.75ms** |
| Max span within any block | **2ms** |

**Conclusion**: On mainnet, swaps arrive essentially as a batch (0-2ms total span). A 200ms timeout after the last swap would safely finalize a block with 10+ seconds remaining before the next block.

---

### Base

| Parameter | Value |
|-----------|-------|
| **Test Date** | 2025-12-31 |
| **Test Time** | 03:54 - 04:04 UTC |
| **Duration** | 10 minutes |
| **Pool** | wstETH/WETH 0.01% (`0xd0b53D9277642d899DF5C87A3966A349A798F224`) |
| **Block Time** | ~2 seconds |

#### Sample Size
- **Blocks observed**: ~300 (with block headers)
- **Blocks with swaps**: ~70
- **Blocks with multiple swaps**: ~25 (36%)
- **Max swaps in single block**: 4

#### Key Findings

| Metric | Value |
|--------|-------|
| Out-of-order arrivals (by logIndex) | **0** |
| Average gap between swaps in same block | **~70ms** |
| Max span within any block | **340ms** |

**Notable observations**:
- Two distinct arrival patterns:
  - **Tight batches**: Most swaps arrive within 0-5ms of each other
  - **Split batches**: Some blocks have ~300-340ms gaps between swap groups
- Swaps always arrive before the next block header

**Conclusion**: On Base, the 300-340ms gaps mean a 500ms timeout is needed for safe early finalization, leaving ~1.5 seconds to compute and execute before the next block.

---

## Comparison Summary

| Metric | Mainnet | Base |
|--------|---------|------|
| Block time | ~12s | ~2s |
| Max swap span within block | 2ms | 340ms |
| Out-of-order arrivals | 0 | 0 |
| Safe timeout for early finalization | 200ms | 500ms |
| Time remaining to execute after finalization | ~11s | ~1.5s |

---

## Block Finalization Strategies

### Strategy A: Wait for Next Block Header (Safest)
```javascript
provider.on('block', (blockNumber) => {
  // Block N-1 is now finalized
  finalizeBlock(blockNumber - 1);
});
```
- **Delay**: One full block (~2s Base, ~12s mainnet)
- **Risk**: None

### Strategy B: Timeout After Last Swap (Faster)
```javascript
pool.on('Swap', (event) => {
  const blockNum = event.log.blockNumber;
  addSwap(blockNum, event);

  clearTimeout(timeouts.get(blockNum));
  timeouts.set(blockNum, setTimeout(() => {
    finalizeBlock(blockNum);
  }, 500)); // 500ms for Base, 200ms for mainnet
});
```
- **Delay**: ~500ms (Base) or ~200ms (mainnet) after last swap
- **Risk**: Rare late swap could arrive after timeout

### Strategy C: Hybrid (Recommended)
Use whichever comes first: timeout OR next block header. This provides early finalization when possible with guaranteed correctness.

---

## Key Insight

**Swaps always arrive in `logIndex` order** - The highest `logIndex` swap is always the last to arrive for any given block. This means:
1. Sort pending swaps by `logIndex`
2. The last one has the "last price" of the block
3. Safe to use for block-level TWAP or last-price aggregation
