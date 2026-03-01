/**
 * Unit Tests: MinuteBinStrategy
 *
 * Tests the time-based aggregation strategy with bin ticks.
 *
 * Run: node --test test/unit/strategy/MinuteBinStrategy.test.js
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';

import { MinuteBinStrategy } from '../../../services/strategies/aggregation/MinuteBinStrategy.js';

describe('MinuteBinStrategy', () => {
  let strategy;

  beforeEach(() => {
    strategy = new MinuteBinStrategy({
      binSize: 120, // 2 minutes
      requireLido: false,
    });
  });

  afterEach(() => {
    strategy.stopBinTick();
  });

  describe('constructor', () => {
    it('throws if binSize is missing', () => {
      assert.throws(() => {
        new MinuteBinStrategy({ requireLido: false });
      }, /binSize/);
    });

    it('throws if binSize is zero', () => {
      assert.throws(() => {
        new MinuteBinStrategy({ binSize: 0, requireLido: false });
      }, /binSize/);
    });

    it('throws if binSize is negative', () => {
      assert.throws(() => {
        new MinuteBinStrategy({ binSize: -1, requireLido: false });
      }, /binSize/);
    });

    it('creates strategy with valid binSize', () => {
      const s = new MinuteBinStrategy({ binSize: 60, requireLido: false });
      assert.strictEqual(s.binSize, 60);
      s.stopBinTick();
    });

    it('applies binOffsetSec mod binSize', () => {
      const s = new MinuteBinStrategy({ binSize: 60, binOffsetSec: 70, requireLido: false });
      assert.strictEqual(s.binOffsetSec, 10); // 70 % 60 = 10
      s.stopBinTick();
    });

    it('sets recommendedDebounceSecs to binSize', () => {
      const s = new MinuteBinStrategy({ binSize: 60, requireLido: false });
      assert.strictEqual(s.recommendedDebounceSecs, 60);
      s.stopBinTick();
    });

    it('sets recommendedDebounceSecs for larger bin sizes', () => {
      const s = new MinuteBinStrategy({ binSize: 300, requireLido: false });
      assert.strictEqual(s.recommendedDebounceSecs, 300);
      s.stopBinTick();
    });
  });

  describe('getUnitKey', () => {
    it('returns aligned bin timestamp', () => {
      const swap = { timestamp: 1000 };
      strategy.binSize = 120;
      // 1000 / 120 = 8.33... -> floor to 8 -> 8 * 120 = 960
      assert.strictEqual(strategy.getUnitKey(swap), 960);
    });

    it('returns same key for swaps in same bin', () => {
      strategy.binSize = 120;
      const swap1 = { timestamp: 1000 };
      const swap2 = { timestamp: 1050 };
      assert.strictEqual(strategy.getUnitKey(swap1), strategy.getUnitKey(swap2));
    });

    it('returns different key for swaps in different bins', () => {
      strategy.binSize = 120;
      const swap1 = { timestamp: 1000 };
      const swap2 = { timestamp: 1200 };
      assert.notStrictEqual(strategy.getUnitKey(swap1), strategy.getUnitKey(swap2));
    });
  });

  describe('onSwap', () => {
    it('emits dataReady event', (t, done) => {
      const swap = { timestamp: 1000, midPrice: 1.0 };

      strategy.on('dataReady', (event) => {
        assert.strictEqual(event.trigger, 'swap');
        assert.strictEqual(event.timestamp, 1000);
        done();
      });

      strategy.onSwap(swap);
    });
  });

  describe('aggregate', () => {
    it('returns carry-forward for empty swaps', () => {
      const prevRecord = { lastMidPrice: 1.5, price: 1.5 };
      const result = strategy.aggregate(960, [], prevRecord);

      assert.strictEqual(result.timestamp, 960);
      assert.strictEqual(result.lastMidPrice, 1.5);
      assert.strictEqual(result.price, 1.5);
      assert.strictEqual(result.amount0, 0);
      assert.strictEqual(result.amount1, 0);
      assert.strictEqual(result.amountUSD, 0);
    });

    it('uses last swap midPrice (arrival order)', () => {
      const swaps = [
        { timestamp: 1000, midPrice: 1.0, amount0: '10', amount1: '10', amountUSD: '20' },
        { timestamp: 1001, midPrice: 1.1, amount0: '10', amount1: '11', amountUSD: '21' },
        { timestamp: 1002, midPrice: 1.2, amount0: '10', amount1: '12', amountUSD: '22' },
      ];

      const result = strategy.aggregate(960, swaps, null);

      assert.strictEqual(result.lastMidPrice, 1.2);
    });

    it('calculates volume-weighted price', () => {
      const swaps = [
        { timestamp: 1000, midPrice: 1.0, amount0: '10', amount1: '10', amountUSD: '20' },
        { timestamp: 1001, midPrice: 1.5, amount0: '20', amount1: '30', amountUSD: '50' },
      ];

      const result = strategy.aggregate(960, swaps, null);

      // sum0 = 30, sum1 = 40
      // price = 40 / 30 = 1.333...
      assert.ok(Math.abs(result.price - 1.333) < 0.01);
    });

    it('sums volumes across all swaps', () => {
      const swaps = [
        { timestamp: 1000, midPrice: 1.0, amount0: '10', amount1: '10', amountUSD: '20' },
        { timestamp: 1001, midPrice: 1.1, amount0: '20', amount1: '22', amountUSD: '42' },
      ];

      const result = strategy.aggregate(960, swaps, null);

      assert.strictEqual(result.amount0, 30);
      assert.strictEqual(result.amount1, 32);
      assert.strictEqual(result.amountUSD, 62);
    });

    it('handles negative amounts (absolute values)', () => {
      const swaps = [
        { timestamp: 1000, midPrice: 1.0, amount0: '-10', amount1: '10', amountUSD: '20' },
      ];

      const result = strategy.aggregate(960, swaps, null);

      assert.strictEqual(result.amount0, 10);
    });
  });

  describe('aggregateLido', () => {
    it('returns carry-forward for empty records', () => {
      const prevRecord = { totalPooledEther: 1000, totalShares: 1000, lidoPrice: 1.0 };
      const result = strategy.aggregateLido(960, [], prevRecord);

      assert.strictEqual(result.timestamp, 960);
      assert.strictEqual(result.totalPooledEther, 1000);
      assert.strictEqual(result.totalShares, 1000);
      assert.strictEqual(result.lidoPrice, 1.0);
    });

    it('averages pooled ether and shares', () => {
      const records = [
        { totalPooledEther: 1000, totalShares: 1000 },
        { totalPooledEther: 2000, totalShares: 1900 },
      ];

      const result = strategy.aggregateLido(960, records, null);

      assert.strictEqual(result.totalPooledEther, 1500);
      assert.strictEqual(result.totalShares, 1450);
    });

    it('derives lidoPrice from averages', () => {
      const records = [
        { totalPooledEther: 1000, totalShares: 1000 },
        { totalPooledEther: 1000, totalShares: 1000 },
      ];

      const result = strategy.aggregateLido(960, records, null);

      // lidoPrice = avgShares / avgPooled = 1000 / 1000 = 1.0
      assert.strictEqual(result.lidoPrice, 1.0);
    });
  });

  describe('generateUnitRange', () => {
    it('generates bin timestamps from start to end', () => {
      strategy.binSize = 120;
      const range = strategy.generateUnitRange(0, 360);

      assert.deepStrictEqual(range, [0, 120, 240, 360]);
    });

    it('returns single element for same start and end', () => {
      strategy.binSize = 120;
      const range = strategy.generateUnitRange(120, 120);

      assert.deepStrictEqual(range, [120]);
    });
  });

  describe('isFinalized', () => {
    it('returns true for bins older than current - binSize', () => {
      strategy.binSize = 120;
      const currentBin = 360;
      const oldBin = 120;

      assert.strictEqual(strategy.isFinalized(oldBin, currentBin), true);
    });

    it('returns false for current bin', () => {
      strategy.binSize = 120;
      const currentBin = 360;

      assert.strictEqual(strategy.isFinalized(currentBin, currentBin), false);
    });

    it('returns false for previous bin', () => {
      strategy.binSize = 120;
      const currentBin = 360;
      const prevBin = 240;

      assert.strictEqual(strategy.isFinalized(prevBin, currentBin), false);
    });
  });

  describe('getCurrentUnitKey', () => {
    it('returns current bin timestamp', () => {
      strategy.binSize = 120;
      const now = Math.floor(Date.now() / 1000);
      const expectedBin = Math.floor(now / 120) * 120;

      assert.strictEqual(strategy.getCurrentUnitKey(), expectedBin);
    });
  });

  describe('buildCleanData', () => {
    // Use recent timestamps to avoid OOM — buildCleanData fills bins from
    // startBin to getCurrentUnitKey(). Epoch-zero timestamps would generate
    // ~14.5M bins (56 years / 120s) and exhaust the heap.
    const baseTs = Math.floor(Date.now() / 1000);
    const baseBin = Math.floor(baseTs / 120) * 120;

    it('builds clean data from historical swaps', () => {
      strategy.binSize = 120;

      // Three swaps within the current bin
      const swaps = [
        { timestamp: baseBin + 10, midPrice: 1.0, amount0: '10', amount1: '10', amountUSD: '20' },
        { timestamp: baseBin + 50, midPrice: 1.1, amount0: '10', amount1: '11', amountUSD: '21' },
        { timestamp: baseBin + 100, midPrice: 1.2, amount0: '10', amount1: '12', amountUSD: '22' },
      ];

      const clean = strategy.buildCleanData(swaps, []);

      assert.ok(clean.length > 0);
      assert.strictEqual(clean[0].timestamp, baseBin);
      assert.strictEqual(clean[0].lastMidPrice, 1.2); // Last swap in bin (arrival order)
    });

    it('returns empty array for no swaps', () => {
      const clean = strategy.buildCleanData([], []);
      assert.strictEqual(clean.length, 0);
    });

    it('carries forward price for empty bins', () => {
      strategy.binSize = 120;

      // Swaps in bin N and bin N+3 — bins N+1 and N+2 should carry forward
      const swaps = [
        { timestamp: baseBin - 360 + 100, midPrice: 1.0, amount0: '10', amount1: '10', amountUSD: '20' },
        { timestamp: baseBin - 360 + 360, midPrice: 1.5, amount0: '10', amount1: '15', amountUSD: '25' },
      ];

      const clean = strategy.buildCleanData(swaps, []);

      assert.strictEqual(clean[0].lastMidPrice, 1.0);
      assert.strictEqual(clean[1].lastMidPrice, 1.0); // carry forward
      assert.strictEqual(clean[2].lastMidPrice, 1.0); // carry forward
    });
  });

  describe('binTick events', () => {
    it('handleBinTick emits dataReady', (t, done) => {
      strategy.on('dataReady', (event) => {
        assert.strictEqual(event.trigger, 'binTick');
        assert.ok(typeof event.timestamp === 'number');
        done();
      });

      strategy.handleBinTick();
    });
  });
});

describe('MinuteBinStrategy with Lido', () => {
  let strategy;

  beforeEach(() => {
    strategy = new MinuteBinStrategy({
      binSize: 120,
      requireLido: true,
    });
  });

  afterEach(() => {
    strategy.stopBinTick();
  });

  describe('buildCleanData with Lido', () => {
    const baseTs = Math.floor(Date.now() / 1000);
    const baseBin = Math.floor(baseTs / 120) * 120;

    it('includes Lido data in clean records', () => {
      strategy.binSize = 120;

      const swaps = [
        { timestamp: baseBin + 10, midPrice: 1.0, amount0: '10', amount1: '10', amountUSD: '20' },
      ];

      const lido = [
        { timestamp: baseBin + 10, totalPooledEther: 1000, totalShares: 1000 },
      ];

      const clean = strategy.buildCleanData(swaps, lido);

      assert.ok(clean.length > 0);
      assert.ok('totalPooledEther' in clean[0]);
      assert.ok('totalShares' in clean[0]);
      assert.ok('lidoPrice' in clean[0]);
    });
  });
});
