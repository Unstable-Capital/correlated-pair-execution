/**
 * Test fixtures for swap and clean data.
 */

/**
 * Generate mock swap data for testing aggregation strategies.
 * @param {Object} options
 * @param {number} options.startTimestamp - Start timestamp in seconds
 * @param {number} options.count - Number of swaps to generate
 * @param {number} options.binSize - Bin size in seconds (for spreading swaps)
 * @param {number} options.basePrice - Base mid price
 * @param {number} options.priceVariation - Price variation (±%)
 * @returns {Array<Object>} - Array of mock swaps
 */
export function generateMockSwaps({
  startTimestamp = 1700000000,
  count = 10,
  binSize = 120,
  basePrice = 1.0,
  priceVariation = 0.01,
} = {}) {
  const swaps = [];
  for (let i = 0; i < count; i++) {
    const timestamp = startTimestamp + i * (binSize / 2); // ~2 swaps per bin
    const variation = (Math.random() - 0.5) * 2 * priceVariation;
    const midPrice = basePrice * (1 + variation);
    swaps.push({
      timestamp,
      blockNumber: 1000000 + i,
      logIndex: i % 3,
      amount0: (Math.random() * 10).toFixed(6),
      amount1: (Math.random() * 10 * midPrice).toFixed(6),
      amountUSD: (Math.random() * 10000).toFixed(2),
      midPrice,
    });
  }
  return swaps;
}

/**
 * Pre-defined swap fixtures for deterministic testing.
 */
export const swapFixtures = {
  // Simple case: 3 swaps in same 120-second bin (1699999920 to 1700000039)
  singleBin: [
    { timestamp: 1699999920, blockNumber: 1000000, logIndex: 0, amount0: '1.0', amount1: '1000.0', amountUSD: '1000.0', midPrice: 1000.0 },
    { timestamp: 1699999950, blockNumber: 1000001, logIndex: 0, amount0: '2.0', amount1: '2010.0', amountUSD: '2000.0', midPrice: 1005.0 },
    { timestamp: 1699999980, blockNumber: 1000002, logIndex: 0, amount0: '1.5', amount1: '1507.5', amountUSD: '1500.0', midPrice: 1005.0 },
  ],

  // Multiple bins with gaps
  multipleBins: [
    // Bin 1: timestamp 0-119
    { timestamp: 1700000000, blockNumber: 1000000, logIndex: 0, amount0: '1.0', amount1: '1000.0', amountUSD: '1000.0', midPrice: 1000.0 },
    { timestamp: 1700000050, blockNumber: 1000001, logIndex: 0, amount0: '1.0', amount1: '1002.0', amountUSD: '1000.0', midPrice: 1002.0 },
    // Bin 2: timestamp 120-239 (empty - should carry forward)
    // Bin 3: timestamp 240-359
    { timestamp: 1700000250, blockNumber: 1000005, logIndex: 0, amount0: '2.0', amount1: '2010.0', amountUSD: '2000.0', midPrice: 1005.0 },
    // Bin 4: timestamp 360-479
    { timestamp: 1700000400, blockNumber: 1000010, logIndex: 0, amount0: '1.0', amount1: '1010.0', amountUSD: '1000.0', midPrice: 1010.0 },
  ],

  // Swaps with varying volumes
  varyingVolumes: [
    { timestamp: 1700000000, blockNumber: 1000000, logIndex: 0, amount0: '0.1', amount1: '100.0', amountUSD: '100.0', midPrice: 1000.0 },
    { timestamp: 1700000030, blockNumber: 1000001, logIndex: 0, amount0: '10.0', amount1: '10050.0', amountUSD: '10000.0', midPrice: 1005.0 },
    { timestamp: 1700000060, blockNumber: 1000002, logIndex: 0, amount0: '1.0', amount1: '1010.0', amountUSD: '1000.0', midPrice: 1010.0 },
  ],
};

/**
 * Generate mock swaps grouped by block for BlockLastPriceStrategy testing.
 * @param {Object} options
 * @param {number} options.startBlock - Starting block number
 * @param {number} options.blockCount - Number of blocks to generate
 * @param {number} options.swapsPerBlock - Average swaps per block (0 = some empty blocks)
 * @param {number} options.basePrice - Base mid price
 * @param {number} options.priceVariation - Price variation (±%)
 * @returns {Array<Object>} - Array of mock swaps with blockNumber and logIndex
 */
export function generateBlockSwaps({
  startBlock = 1000000,
  blockCount = 10,
  swapsPerBlock = 2,
  basePrice = 1.0,
  priceVariation = 0.01,
  startTimestamp = 1700000000,
} = {}) {
  const swaps = [];
  let timestamp = startTimestamp;

  for (let b = 0; b < blockCount; b++) {
    const blockNumber = startBlock + b;
    // Vary swaps per block (0 to swapsPerBlock * 2)
    const numSwaps = swapsPerBlock === 0
      ? (b % 3 === 0 ? 0 : Math.floor(Math.random() * 3) + 1)
      : Math.floor(Math.random() * swapsPerBlock * 2) + 1;

    for (let i = 0; i < numSwaps; i++) {
      const variation = (Math.random() - 0.5) * 2 * priceVariation;
      const midPrice = basePrice * (1 + variation);
      swaps.push({
        timestamp,
        blockNumber,
        logIndex: i,
        amount0: (Math.random() * 10).toFixed(6),
        amount1: (Math.random() * 10 * midPrice).toFixed(6),
        amountUSD: (Math.random() * 10000).toFixed(2),
        midPrice,
      });
    }
    timestamp += 2; // ~2 seconds per block (like Base)
  }
  return swaps;
}

/**
 * Pre-defined block-based swap fixtures for deterministic testing.
 */
export const blockSwapFixtures = {
  // Single block with multiple swaps (tests logIndex ordering)
  singleBlock: [
    { timestamp: 1700000000, blockNumber: 1000000, logIndex: 0, amount0: '1.0', amount1: '1000.0', amountUSD: '1000.0', midPrice: 1.000 },
    { timestamp: 1700000000, blockNumber: 1000000, logIndex: 1, amount0: '2.0', amount1: '2010.0', amountUSD: '2000.0', midPrice: 1.005 },
    { timestamp: 1700000000, blockNumber: 1000000, logIndex: 2, amount0: '1.5', amount1: '1515.0', amountUSD: '1500.0', midPrice: 1.010 }, // Last price should be 1.010
  ],

  // Multiple blocks with varying swaps
  multipleBlocks: [
    // Block 1000000: 2 swaps
    { timestamp: 1700000000, blockNumber: 1000000, logIndex: 0, amount0: '1.0', amount1: '1000.0', amountUSD: '1000.0', midPrice: 1.000 },
    { timestamp: 1700000000, blockNumber: 1000000, logIndex: 1, amount0: '1.0', amount1: '1002.0', amountUSD: '1000.0', midPrice: 1.002 },
    // Block 1000001: empty (should carry forward 1.002)
    // Block 1000002: 1 swap
    { timestamp: 1700000004, blockNumber: 1000002, logIndex: 0, amount0: '2.0', amount1: '2010.0', amountUSD: '2000.0', midPrice: 1.005 },
    // Block 1000003: 3 swaps
    { timestamp: 1700000006, blockNumber: 1000003, logIndex: 0, amount0: '1.0', amount1: '1006.0', amountUSD: '1000.0', midPrice: 1.006 },
    { timestamp: 1700000006, blockNumber: 1000003, logIndex: 1, amount0: '1.0', amount1: '1008.0', amountUSD: '1000.0', midPrice: 1.008 },
    { timestamp: 1700000006, blockNumber: 1000003, logIndex: 2, amount0: '1.0', amount1: '1010.0', amountUSD: '1000.0', midPrice: 1.010 },
  ],

  // Out-of-order arrival (logIndex not in arrival order)
  outOfOrder: [
    { timestamp: 1700000000, blockNumber: 1000000, logIndex: 2, amount0: '1.0', amount1: '1010.0', amountUSD: '1000.0', midPrice: 1.010 },
    { timestamp: 1700000000, blockNumber: 1000000, logIndex: 0, amount0: '1.0', amount1: '1000.0', amountUSD: '1000.0', midPrice: 1.000 },
    { timestamp: 1700000000, blockNumber: 1000000, logIndex: 1, amount0: '1.0', amount1: '1005.0', amountUSD: '1000.0', midPrice: 1.005 },
  ],
};

/**
 * Pre-defined Lido record fixtures.
 */
export const lidoFixtures = {
  // Simple Lido records
  simple: [
    { timestamp: 1700000000, totalPooledEther: 1000000, totalShares: 900000 },
    { timestamp: 1700000120, totalPooledEther: 1000100, totalShares: 900050 },
    { timestamp: 1700000240, totalPooledEther: 1000200, totalShares: 900100 },
  ],
};

/**
 * Pre-defined clean data fixtures for mean calculation testing.
 */
export const cleanDataFixtures = {
  // Stable prices around 1.0
  stable: [
    { timestamp: 1700000000, lastMidPrice: 1.000 },
    { timestamp: 1700000120, lastMidPrice: 1.001 },
    { timestamp: 1700000240, lastMidPrice: 0.999 },
    { timestamp: 1700000360, lastMidPrice: 1.002 },
    { timestamp: 1700000480, lastMidPrice: 0.998 },
    { timestamp: 1700000600, lastMidPrice: 1.000 },
    { timestamp: 1700000720, lastMidPrice: 1.001 },
    { timestamp: 1700000840, lastMidPrice: 0.999 },
    { timestamp: 1700000960, lastMidPrice: 1.000 },
    { timestamp: 1700001080, lastMidPrice: 1.001 },
  ],

  // With one outlier (need 100+ records so 1% removal threshold allows removing it)
  withOutlier: [
    ...Array.from({ length: 99 }, (_, i) => ({
      timestamp: 1700000000 + i * 120,
      lastMidPrice: 1.0 + (Math.random() - 0.5) * 0.002, // ±0.1% variation
    })),
    { timestamp: 1700000000 + 99 * 120, lastMidPrice: 2.000 }, // Outlier: 2x normal
  ],

  // With Lido data
  withLido: [
    { timestamp: 1700000000, lastMidPrice: 1.100, lidoPrice: 1.1 },
    { timestamp: 1700000120, lastMidPrice: 1.101, lidoPrice: 1.1 },
    { timestamp: 1700000240, lastMidPrice: 1.099, lidoPrice: 1.1 },
    { timestamp: 1700000360, lastMidPrice: 1.102, lidoPrice: 1.1 },
    { timestamp: 1700000480, lastMidPrice: 1.098, lidoPrice: 1.1 },
    { timestamp: 1700000600, lastMidPrice: 1.100, lidoPrice: 1.1 },
    { timestamp: 1700000720, lastMidPrice: 1.101, lidoPrice: 1.1 },
    { timestamp: 1700000840, lastMidPrice: 1.099, lidoPrice: 1.1 },
    { timestamp: 1700000960, lastMidPrice: 1.100, lidoPrice: 1.1 },
    { timestamp: 1700001080, lastMidPrice: 1.101, lidoPrice: 1.1 },
  ],

  // Large dataset for statistical testing (100 records)
  large: Array.from({ length: 100 }, (_, i) => ({
    timestamp: 1700000000 + i * 120,
    lastMidPrice: 1.0 + (Math.sin(i / 10) * 0.01) + ((i % 7 === 0) ? 0.005 : 0), // Slight oscillation
  })),
};
