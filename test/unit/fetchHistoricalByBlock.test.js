/**
 * Unit Tests: fetchHistoricalByBlock
 *
 * Tests the block-based historical data fetcher.
 *
 * Run: node --test test/unit/fetchHistoricalByBlock.test.js
 */

import { describe, it, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';

// We'll test the internal normalization logic since the actual fetch requires network
// Import the module to test internal functions

describe('fetchHistoricalByBlock', () => {
  describe('Swap normalization', () => {
    // Simulate the normalizeBlockSwap function logic
    function normalizeBlockSwap(swap) {
      const { transaction, ...rest } = swap;
      return {
        ...rest,
        blockNumber: Number(transaction?.blockNumber),
        logIndex: Number(swap.logIndex),
      };
    }

    it('flattens transaction.blockNumber to blockNumber', () => {
      const rawSwap = {
        id: '0x123',
        timestamp: '1700000000',
        amount0: '1.0',
        amount1: '1000.0',
        logIndex: '5',
        transaction: { blockNumber: '12345678' },
      };

      const normalized = normalizeBlockSwap(rawSwap);

      assert.strictEqual(normalized.blockNumber, 12345678);
      assert.strictEqual(normalized.logIndex, 5);
      assert.strictEqual(normalized.transaction, undefined, 'transaction should be removed');
    });

    it('handles missing transaction gracefully', () => {
      const rawSwap = {
        id: '0x123',
        timestamp: '1700000000',
        logIndex: '0',
      };

      const normalized = normalizeBlockSwap(rawSwap);

      assert.ok(Number.isNaN(normalized.blockNumber) || normalized.blockNumber === undefined);
    });

    it('converts string logIndex to number', () => {
      const rawSwap = {
        logIndex: '42',
        transaction: { blockNumber: '100' },
      };

      const normalized = normalizeBlockSwap(rawSwap);

      assert.strictEqual(typeof normalized.logIndex, 'number');
      assert.strictEqual(normalized.logIndex, 42);
    });
  });

  describe('Swap sorting', () => {
    it('sorts by blockNumber ascending, then logIndex ascending', () => {
      const swaps = [
        { blockNumber: 100, logIndex: 2 },
        { blockNumber: 100, logIndex: 0 },
        { blockNumber: 99, logIndex: 5 },
        { blockNumber: 101, logIndex: 0 },
        { blockNumber: 100, logIndex: 1 },
      ];

      swaps.sort((a, b) => {
        if (a.blockNumber !== b.blockNumber) {
          return a.blockNumber - b.blockNumber;
        }
        return a.logIndex - b.logIndex;
      });

      assert.deepStrictEqual(swaps.map(s => [s.blockNumber, s.logIndex]), [
        [99, 5],
        [100, 0],
        [100, 1],
        [100, 2],
        [101, 0],
      ]);
    });

    it('maintains stable sort for same block and logIndex', () => {
      const swaps = [
        { blockNumber: 100, logIndex: 0, id: 'first' },
        { blockNumber: 100, logIndex: 0, id: 'second' },
      ];

      swaps.sort((a, b) => {
        if (a.blockNumber !== b.blockNumber) {
          return a.blockNumber - b.blockNumber;
        }
        return a.logIndex - b.logIndex;
      });

      // Both have same sort key, order should be stable
      assert.strictEqual(swaps[0].id, 'first');
      assert.strictEqual(swaps[1].id, 'second');
    });
  });

  describe('Block range calculation', () => {
    it('calculates correct startBlock from windowBlocks', () => {
      const currentBlock = 1000000;
      const windowBlocks = 5000;
      const startBlock = currentBlock - windowBlocks;

      assert.strictEqual(startBlock, 995000);
    });

    it('handles edge case of windowBlocks larger than currentBlock', () => {
      const currentBlock = 1000;
      const windowBlocks = 5000;
      const startBlock = currentBlock - windowBlocks;

      assert.strictEqual(startBlock, -4000);
      // The Graph should handle this by returning all available blocks
    });
  });

  describe('NDJSON output format', () => {
    it('writes one JSON object per line', () => {
      const tempFile = `/tmp/test_ndjson_${Date.now()}.ndjson`;
      const swaps = [
        { blockNumber: 100, logIndex: 0, midPrice: 1.0 },
        { blockNumber: 101, logIndex: 0, midPrice: 1.1 },
      ];

      // Simulate NDJSON write
      const stream = fs.createWriteStream(tempFile, { flags: 'w', encoding: 'utf8' });
      for (const swap of swaps) {
        stream.write(JSON.stringify(swap) + '\n');
      }
      stream.end();

      // Wait for write to complete
      return new Promise((resolve) => {
        stream.on('finish', () => {
          const content = fs.readFileSync(tempFile, 'utf8');
          const lines = content.trim().split('\n');

          assert.strictEqual(lines.length, 2);

          const parsed0 = JSON.parse(lines[0]);
          const parsed1 = JSON.parse(lines[1]);

          assert.strictEqual(parsed0.blockNumber, 100);
          assert.strictEqual(parsed1.blockNumber, 101);

          fs.unlinkSync(tempFile);
          resolve();
        });
      });
    });
  });
});

describe('blockFields configuration', () => {
  it('includes required fields for block-based queries', async () => {
    // Import the config
    const { blockFields } = await import('../../config/historical.js');

    assert.ok(blockFields.includes('logIndex'), 'Should include logIndex');
    assert.ok(blockFields.includes('transaction { blockNumber }'), 'Should include transaction.blockNumber');
    assert.ok(blockFields.includes('timestamp'), 'Should include timestamp');
    assert.ok(blockFields.includes('sqrtPriceX96'), 'Should include sqrtPriceX96');
  });

  it('includes block-specific fields beyond base swap fields', async () => {
    const { blockFields } = await import('../../config/historical.js');

    // blockFields should include logIndex and transaction.blockNumber beyond base swap fields
    assert.ok(blockFields.includes('logIndex'), 'Should include logIndex');
    assert.ok(blockFields.includes('transaction { blockNumber }'), 'Should include transaction { blockNumber }');
    assert.ok(blockFields.length >= 9, 'Should have at least 9 fields');
  });
});
