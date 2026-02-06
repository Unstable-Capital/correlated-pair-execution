/**
 * Unit Tests: BlockLastPriceStrategy
 *
 * Tests the block-based aggregation strategy with soft/hard finalization.
 *
 * Run: node --test test/unit/strategy/BlockLastPriceStrategy.test.js
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';

import { BlockLastPriceStrategy } from '../../../services/strategies/aggregation/BlockLastPriceStrategy.js';
import { chainId } from '../../../config/chains.js';

describe('BlockLastPriceStrategy', () => {
  let strategy;

  beforeEach(() => {
    strategy = new BlockLastPriceStrategy({
      windowBlocks: 100,
      requireLido: false,
    });
  });

  afterEach(() => {
    strategy.stop();
  });

  describe('constructor', () => {
    it('throws if windowBlocks is missing', () => {
      assert.throws(() => {
        new BlockLastPriceStrategy({ requireLido: false });
      }, /windowBlocks/);
    });

    it('throws if windowBlocks is zero', () => {
      assert.throws(() => {
        new BlockLastPriceStrategy({ windowBlocks: 0, requireLido: false });
      }, /windowBlocks/);
    });

    it('throws if windowBlocks is negative', () => {
      assert.throws(() => {
        new BlockLastPriceStrategy({ windowBlocks: -1, requireLido: false });
      }, /windowBlocks/);
    });

    it('creates strategy with valid windowBlocks', () => {
      const s = new BlockLastPriceStrategy({ windowBlocks: 50, requireLido: false });
      assert.strictEqual(s.windowBlocks, 50);
      s.stop();
    });
  });

  describe('chain-aware timing', () => {
    it('uses default block time when chainId is not provided', () => {
      const s = new BlockLastPriceStrategy({ windowBlocks: 100 });
      // Default is 2000ms, 50% = 1000ms, capped at 100ms
      assert.strictEqual(s.softFinalizationDelayMs, 100);
      assert.strictEqual(s.recommendedDebounceSecs, 0.1);
      s.stop();
    });

    it('uses default block time for unknown chainId', () => {
      const s = new BlockLastPriceStrategy({ windowBlocks: 100, chainId: 999999 });
      // Default is 2000ms, 50% = 1000ms, capped at 100ms
      assert.strictEqual(s.softFinalizationDelayMs, 100);
      assert.strictEqual(s.recommendedDebounceSecs, 0.1);
      s.stop();
    });

    it('calculates timing for Ethereum (12s blocks, capped at 100ms)', () => {
      const s = new BlockLastPriceStrategy({ windowBlocks: 100, chainId: chainId.ethereum });
      // Ethereum is 12000ms, 50% = 6000ms, capped at 100ms
      assert.strictEqual(s.softFinalizationDelayMs, 100);
      assert.strictEqual(s.recommendedDebounceSecs, 0.1);
      s.stop();
    });

    it('calculates timing for Base (2s blocks, capped at 100ms)', () => {
      const s = new BlockLastPriceStrategy({ windowBlocks: 100, chainId: chainId.base });
      // Base is 2000ms, 50% = 1000ms, capped at 100ms
      assert.strictEqual(s.softFinalizationDelayMs, 100);
      assert.strictEqual(s.recommendedDebounceSecs, 0.1);
      s.stop();
    });

    it('calculates timing for Arbitrum (250ms blocks, capped at 100ms)', () => {
      const s = new BlockLastPriceStrategy({ windowBlocks: 100, chainId: chainId.arbitrum });
      // Arbitrum is 250ms, 50% = 125ms, capped at 100ms
      assert.strictEqual(s.softFinalizationDelayMs, 100);
      assert.strictEqual(s.recommendedDebounceSecs, 0.1);
      s.stop();
    });

    it('calculates timing for Polygon (2s blocks, capped at 100ms)', () => {
      const s = new BlockLastPriceStrategy({ windowBlocks: 100, chainId: chainId.polygon });
      // Polygon is 2000ms, 50% = 1000ms, capped at 100ms
      assert.strictEqual(s.softFinalizationDelayMs, 100);
      assert.strictEqual(s.recommendedDebounceSecs, 0.1);
      s.stop();
    });

    it('calculates timing for Fantom (1s blocks, capped at 100ms)', () => {
      const s = new BlockLastPriceStrategy({ windowBlocks: 100, chainId: chainId.fantom });
      // Fantom is 1000ms, 50% = 500ms, capped at 100ms
      assert.strictEqual(s.softFinalizationDelayMs, 100);
      assert.strictEqual(s.recommendedDebounceSecs, 0.1);
      s.stop();
    });

    it('stores chainId in strategy', () => {
      const s = new BlockLastPriceStrategy({ windowBlocks: 100, chainId: chainId.base });
      assert.strictEqual(s.chainId, chainId.base);
      s.stop();
    });
  });

  describe('getUnitKey', () => {
    it('returns blockNumber from swap', () => {
      const swap = { blockNumber: 12345, logIndex: 0, midPrice: 1.0 };
      assert.strictEqual(strategy.getUnitKey(swap), 12345);
    });
  });

  describe('onSwap', () => {
    it('buffers swap by block number', () => {
      const swap = { blockNumber: 100, logIndex: 0, midPrice: 1.0, timestamp: 1000 };
      strategy.onSwap(swap);

      assert.ok(strategy.blockBuffer.has(100));
      assert.strictEqual(strategy.blockBuffer.get(100).swaps.length, 1);
    });

    it('sorts swaps by logIndex within block', () => {
      const swap1 = { blockNumber: 100, logIndex: 5, midPrice: 1.0, timestamp: 1000 };
      const swap2 = { blockNumber: 100, logIndex: 2, midPrice: 1.1, timestamp: 1001 };
      const swap3 = { blockNumber: 100, logIndex: 8, midPrice: 1.2, timestamp: 1002 };

      strategy.onSwap(swap1);
      strategy.onSwap(swap2);
      strategy.onSwap(swap3);

      const buffer = strategy.blockBuffer.get(100);
      assert.strictEqual(buffer.swaps.length, 3);
      assert.strictEqual(buffer.swaps[0].logIndex, 2);
      assert.strictEqual(buffer.swaps[1].logIndex, 5);
      assert.strictEqual(buffer.swaps[2].logIndex, 8);
    });

    it('creates separate buffers for different blocks', () => {
      const swap1 = { blockNumber: 100, logIndex: 0, midPrice: 1.0, timestamp: 1000 };
      const swap2 = { blockNumber: 101, logIndex: 0, midPrice: 1.1, timestamp: 1001 };

      strategy.onSwap(swap1);
      strategy.onSwap(swap2);

      assert.ok(strategy.blockBuffer.has(100));
      assert.ok(strategy.blockBuffer.has(101));
    });
  });

  describe('aggregateBlock', () => {
    it('returns null values for empty swaps', () => {
      const result = strategy.aggregateBlock(100, []);

      assert.strictEqual(result.blockNumber, 100);
      assert.strictEqual(result.lastMidPrice, null);
      assert.strictEqual(result.timestamp, null);
      assert.strictEqual(result.amount0, 0);
      assert.strictEqual(result.amount1, 0);
      assert.strictEqual(result.amountUSD, 0);
    });

    it('uses last swap midPrice (highest logIndex)', () => {
      const swaps = [
        { blockNumber: 100, logIndex: 0, midPrice: 1.0, timestamp: 1000, amount0: '10', amount1: '10', amountUSD: '20' },
        { blockNumber: 100, logIndex: 1, midPrice: 1.1, timestamp: 1001, amount0: '10', amount1: '11', amountUSD: '21' },
        { blockNumber: 100, logIndex: 2, midPrice: 1.2, timestamp: 1002, amount0: '10', amount1: '12', amountUSD: '22' },
      ];

      const result = strategy.aggregateBlock(100, swaps);

      assert.strictEqual(result.blockNumber, 100);
      assert.strictEqual(result.lastMidPrice, 1.2);
      assert.strictEqual(result.timestamp, 1002);
    });

    it('sums volumes across all swaps', () => {
      const swaps = [
        { blockNumber: 100, logIndex: 0, midPrice: 1.0, timestamp: 1000, amount0: '10', amount1: '10', amountUSD: '20' },
        { blockNumber: 100, logIndex: 1, midPrice: 1.1, timestamp: 1001, amount0: '20', amount1: '22', amountUSD: '42' },
      ];

      const result = strategy.aggregateBlock(100, swaps);

      assert.strictEqual(result.amount0, 30);
      assert.strictEqual(result.amount1, 32);
      assert.strictEqual(result.amountUSD, 62);
    });

    it('handles negative amounts (absolute values)', () => {
      const swaps = [
        { blockNumber: 100, logIndex: 0, midPrice: 1.0, timestamp: 1000, amount0: '-10', amount1: '10', amountUSD: '20' },
      ];

      const result = strategy.aggregateBlock(100, swaps);

      assert.strictEqual(result.amount0, 10);
    });
  });

  describe('aggregate (with carry-forward)', () => {
    it('carries forward price when no swaps', () => {
      const prevRecord = { lastMidPrice: 1.5, timestamp: 999 };
      const result = strategy.aggregate(100, [], prevRecord);

      assert.strictEqual(result.lastMidPrice, 1.5);
      assert.strictEqual(result.timestamp, 999);
    });

    it('uses new price when swaps exist', () => {
      const prevRecord = { lastMidPrice: 1.5, timestamp: 999 };
      const swaps = [
        { blockNumber: 100, logIndex: 0, midPrice: 1.2, timestamp: 1000, amount0: '10', amount1: '12', amountUSD: '22' },
      ];

      const result = strategy.aggregate(100, swaps, prevRecord);

      assert.strictEqual(result.lastMidPrice, 1.2);
      assert.strictEqual(result.timestamp, 1000);
    });
  });

  describe('onNewBlock', () => {
    it('updates latestBlockNumber', () => {
      strategy.onNewBlock(200);
      assert.strictEqual(strategy.latestBlockNumber, 200);
    });

    it('hard-finalizes previous block', () => {
      const swap = { blockNumber: 199, logIndex: 0, midPrice: 1.0, timestamp: 1000, amount0: '10', amount1: '10', amountUSD: '20' };
      strategy.onSwap(swap);

      // Clear soft finalization timer to prevent interference
      const buffer = strategy.blockBuffer.get(199);
      if (buffer?.timer) clearTimeout(buffer.timer);

      strategy.onNewBlock(200);

      assert.ok(strategy.hardFinalized.has(199));
      assert.ok(!strategy.blockBuffer.has(199)); // Buffer should be cleaned up
    });
  });

  describe('softFinalize', () => {
    it('creates soft-finalized record', () => {
      const swap = { blockNumber: 100, logIndex: 0, midPrice: 1.0, timestamp: 1000, amount0: '10', amount1: '10', amountUSD: '20' };
      strategy.blockBuffer.set(100, { swaps: [swap], timer: null });

      strategy.softFinalize(100);

      assert.ok(strategy.softFinalized.has(100));
      const record = strategy.softFinalized.get(100);
      assert.strictEqual(record.lastMidPrice, 1.0);
    });

    it('emits dataReady event on soft finalization', (t, done) => {
      const swap = { blockNumber: 100, logIndex: 0, midPrice: 1.0, timestamp: 1000, amount0: '10', amount1: '10', amountUSD: '20' };
      strategy.blockBuffer.set(100, { swaps: [swap], timer: null });

      strategy.on('dataReady', (event) => {
        assert.strictEqual(event.trigger, 'softFinalized');
        assert.strictEqual(event.blockNum, 100);
        done();
      });

      strategy.softFinalize(100);
    });
  });

  describe('hardFinalize', () => {
    it('creates hard-finalized record', () => {
      const swap = { blockNumber: 100, logIndex: 0, midPrice: 1.0, timestamp: 1000, amount0: '10', amount1: '10', amountUSD: '20' };
      strategy.blockBuffer.set(100, { swaps: [swap], timer: null });

      strategy.hardFinalize(100);

      assert.ok(strategy.hardFinalized.has(100));
      assert.ok(!strategy.blockBuffer.has(100)); // Buffer cleaned up
    });

    it('emits dataReady when no soft finalization occurred', (t, done) => {
      const swap = { blockNumber: 100, logIndex: 0, midPrice: 1.0, timestamp: 1000, amount0: '10', amount1: '10', amountUSD: '20' };
      strategy.blockBuffer.set(100, { swaps: [swap], timer: null });

      strategy.on('dataReady', (event) => {
        assert.strictEqual(event.trigger, 'hardFinalized');
        assert.strictEqual(event.blockNum, 100);
        done();
      });

      strategy.hardFinalize(100);
    });

    it('emits dataReady with correction when price differs', (t, done) => {
      // Soft finalize with one price
      const swap1 = { blockNumber: 100, logIndex: 0, midPrice: 1.0, timestamp: 1000, amount0: '10', amount1: '10', amountUSD: '20' };
      strategy.blockBuffer.set(100, { swaps: [swap1], timer: null });
      strategy.softFinalize(100);

      // Add new swap with different price before hard finalization
      const swap2 = { blockNumber: 100, logIndex: 1, midPrice: 1.5, timestamp: 1001, amount0: '10', amount1: '15', amountUSD: '25' };
      strategy.blockBuffer.set(100, { swaps: [swap1, swap2], timer: null });

      let eventCount = 0;
      strategy.on('dataReady', (event) => {
        eventCount++;
        if (event.trigger === 'hardFinalized') {
          assert.strictEqual(event.correction, true);
          assert.strictEqual(event.record.lastMidPrice, 1.5);
          done();
        }
      });

      strategy.hardFinalize(100);
    });

    it('does not emit dataReady when soft and hard match', () => {
      const swap = { blockNumber: 100, logIndex: 0, midPrice: 1.0, timestamp: 1000, amount0: '10', amount1: '10', amountUSD: '20' };
      strategy.blockBuffer.set(100, { swaps: [swap], timer: null });

      // Soft finalize first
      strategy.softFinalize(100);

      // Re-add buffer for hard finalization (same data)
      strategy.blockBuffer.set(100, { swaps: [swap], timer: null });

      let hardEventReceived = false;
      strategy.on('dataReady', (event) => {
        if (event.trigger === 'hardFinalized') {
          hardEventReceived = true;
        }
      });

      strategy.hardFinalize(100);

      assert.strictEqual(hardEventReceived, false);
    });
  });

  describe('buildCleanData', () => {
    it('builds clean data from historical swaps', () => {
      const swaps = [
        { blockNumber: 100, logIndex: 0, midPrice: 1.0, timestamp: 1000, amount0: '10', amount1: '10', amountUSD: '20' },
        { blockNumber: 100, logIndex: 1, midPrice: 1.1, timestamp: 1001, amount0: '10', amount1: '11', amountUSD: '21' },
        { blockNumber: 102, logIndex: 0, midPrice: 1.2, timestamp: 1020, amount0: '10', amount1: '12', amountUSD: '22' },
      ];

      const clean = strategy.buildCleanData(swaps, []);

      assert.strictEqual(clean.length, 3); // Blocks 100, 101, 102
      assert.strictEqual(clean[0].blockNumber, 100);
      assert.strictEqual(clean[0].lastMidPrice, 1.1); // Last swap in block 100
      assert.strictEqual(clean[1].blockNumber, 101);
      assert.strictEqual(clean[1].lastMidPrice, 1.1); // Carry forward
      assert.strictEqual(clean[2].blockNumber, 102);
      assert.strictEqual(clean[2].lastMidPrice, 1.2);
    });

    it('returns empty array for no swaps', () => {
      const clean = strategy.buildCleanData([], []);
      assert.strictEqual(clean.length, 0);
    });

    it('skips swaps without blockNumber', () => {
      const swaps = [
        { blockNumber: 100, logIndex: 0, midPrice: 1.0, timestamp: 1000, amount0: '10', amount1: '10', amountUSD: '20' },
        { logIndex: 0, midPrice: 1.5, timestamp: 1001, amount0: '10', amount1: '15', amountUSD: '25' }, // Missing blockNumber
      ];

      const clean = strategy.buildCleanData(swaps, []);

      assert.strictEqual(clean.length, 1);
      assert.strictEqual(clean[0].blockNumber, 100);
    });
  });

  describe('isFinalized / isSoftFinalized', () => {
    it('returns false for non-finalized block', () => {
      assert.strictEqual(strategy.isFinalized(100), false);
      assert.strictEqual(strategy.isSoftFinalized(100), false);
    });

    it('returns true for soft-finalized block', () => {
      strategy.softFinalized.set(100, { lastMidPrice: 1.0 });
      assert.strictEqual(strategy.isSoftFinalized(100), true);
      assert.strictEqual(strategy.isFinalized(100), false);
    });

    it('returns true for hard-finalized block', () => {
      strategy.hardFinalized.set(100, { lastMidPrice: 1.0 });
      assert.strictEqual(strategy.isFinalized(100), true);
    });
  });

  describe('getCurrentUnitKey', () => {
    it('returns null initially', () => {
      assert.strictEqual(strategy.getCurrentUnitKey(), null);
    });

    it('returns latest block number after onNewBlock', () => {
      strategy.onNewBlock(12345);
      assert.strictEqual(strategy.getCurrentUnitKey(), 12345);
    });
  });

  describe('stop', () => {
    it('clears all timers', () => {
      // Create timers
      const swap = { blockNumber: 100, logIndex: 0, midPrice: 1.0, timestamp: 1000 };
      strategy.onSwap(swap);

      assert.ok(strategy.blockBuffer.has(100));
      assert.ok(strategy.blockBuffer.get(100).timer !== null);

      strategy.stop();

      assert.strictEqual(strategy.blockBuffer.size, 0);
    });
  });

  describe('generateUnitRange', () => {
    it('generates inclusive range of block numbers', () => {
      const range = strategy.generateUnitRange(100, 105);
      assert.deepStrictEqual(range, [100, 101, 102, 103, 104, 105]);
    });

    it('returns single element for same start and end', () => {
      const range = strategy.generateUnitRange(100, 100);
      assert.deepStrictEqual(range, [100]);
    });
  });
});

describe('BlockLastPriceStrategy with Lido', () => {
  let strategy;

  beforeEach(() => {
    strategy = new BlockLastPriceStrategy({
      windowBlocks: 100,
      requireLido: true,
    });
  });

  afterEach(() => {
    strategy.stop();
  });

  describe('aggregateLido', () => {
    it('returns carry-forward for empty records', () => {
      const prevRecord = { totalPooledEther: 1000, totalShares: 1000, lidoPrice: 1.0 };
      const result = strategy.aggregateLido(100, [], prevRecord);

      assert.strictEqual(result.blockNumber, 100);
      assert.strictEqual(result.totalPooledEther, 1000);
      assert.strictEqual(result.totalShares, 1000);
      assert.strictEqual(result.lidoPrice, 1.0);
    });

    it('uses last record in block', () => {
      const records = [
        { totalPooledEther: 1000, totalShares: 1000, lidoPrice: 1.0 },
        { totalPooledEther: 1100, totalShares: 1050, lidoPrice: 1.048 },
      ];

      const result = strategy.aggregateLido(100, records, null);

      assert.strictEqual(result.blockNumber, 100);
      assert.strictEqual(result.totalPooledEther, 1100);
      assert.strictEqual(result.totalShares, 1050);
    });
  });
});
