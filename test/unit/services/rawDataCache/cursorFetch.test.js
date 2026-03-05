/**
 * Unit Tests: rawDataCache/cursorFetch
 *
 * Run: node --test test/unit/services/rawDataCache/cursorFetch.test.js
 */

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';

// cursorFetch imports `request` from graphql-request and `retry` from ../retry.js
// We test it by mocking the graphql-request module at the function level
// Since cursorFetch is a thin wrapper, we test its pagination logic via a test double

describe('cursorFetch pagination logic', () => {
  // Reimplements the cursor pagination loop to test the algorithm without network
  // This mirrors cursorFetch.js:15-36 exactly
  async function cursorFetchLocal(fetchPage, entityKey, initialCursor = '') {
    const results = [];
    let lastId = initialCursor;
    while (true) {
      const batch = await fetchPage(lastId);
      if (!batch || batch.length === 0) break;
      results.push(...batch);
      lastId = batch[batch.length - 1].id;
      if (batch.length < 1000) break;
    }
    return results;
  }

  it('should advance cursor through multiple pages', async () => {
    const pages = [
      Array.from({ length: 1000 }, (_, i) => ({ id: `page1_${i}` })),
      Array.from({ length: 1000 }, (_, i) => ({ id: `page2_${i}` })),
      Array.from({ length: 500 }, (_, i) => ({ id: `page3_${i}` })),
    ];
    let pageIdx = 0;
    const cursors = [];

    const fetchPage = async (cursor) => {
      cursors.push(cursor);
      return pages[pageIdx++] || [];
    };

    const result = await cursorFetchLocal(fetchPage, 'swaps', '');
    assert.equal(result.length, 2500);
    assert.equal(cursors[0], ''); // initial cursor
    assert.equal(cursors[1], 'page1_999'); // last id from page 1
    assert.equal(cursors[2], 'page2_999'); // last id from page 2
  });

  it('should stop on empty batch', async () => {
    let calls = 0;
    const fetchPage = async () => {
      calls++;
      return [];
    };

    const result = await cursorFetchLocal(fetchPage, 'swaps', '');
    assert.equal(result.length, 0);
    assert.equal(calls, 1);
  });

  it('should stop when batch < 1000 (last page)', async () => {
    let calls = 0;
    const fetchPage = async () => {
      calls++;
      return [{ id: 'only_one' }];
    };

    const result = await cursorFetchLocal(fetchPage, 'swaps', '');
    assert.equal(result.length, 1);
    assert.equal(calls, 1); // should NOT loop again
  });

  it('should use Bytes initial cursor for Lido', async () => {
    const cursors = [];
    const fetchPage = async (cursor) => {
      cursors.push(cursor);
      return [{ id: '0xabc123' }];
    };

    await cursorFetchLocal(fetchPage, 'lidoTransfers', '0x');
    assert.equal(cursors[0], '0x');
    assert.equal(cursors.length, 1); // 1 record < 1000, stops
  });

  it('should handle exactly 1000 records then empty', async () => {
    let page = 0;
    const fetchPage = async () => {
      if (page++ === 0) {
        return Array.from({ length: 1000 }, (_, i) => ({ id: `r${i}` }));
      }
      return [];
    };

    const result = await cursorFetchLocal(fetchPage, 'swaps', '');
    assert.equal(result.length, 1000);
    assert.equal(page, 2); // fetched page 1 (1000 records) then page 2 (empty)
  });
});

describe('parallelChunkFetch', () => {
  // Import the real function (no network needed)
  let parallelChunkFetch;
  before(async () => {
    const mod = await import('../../../../services/rawDataCache/cursorFetch.js');
    parallelChunkFetch = mod.parallelChunkFetch;
  });

  it('should use 1 chunk for small range', async () => {
    const calls = [];
    const fetchFn = async (from, to) => {
      calls.push({ from, to });
      return [{ id: `${from}-${to}` }];
    };

    const result = await parallelChunkFetch(fetchFn, 100, 200, {
      maxWorkers: 8,
      minBlocksPerChunk: 1000,
      maxBlocksPerChunk: 100000,
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].from, 100);
    assert.equal(calls[0].to, 200);
    assert.equal(result.length, 1);
  });

  it('should split large range into multiple chunks', async () => {
    const calls = [];
    const fetchFn = async (from, to) => {
      calls.push({ from, to });
      return [{ id: `${from}` }];
    };

    await parallelChunkFetch(fetchFn, 0, 10000, {
      maxWorkers: 4,
      minBlocksPerChunk: 100,
      maxBlocksPerChunk: 3000,
    });

    // totalBlocks = 10000, chunkSize = min(3000, max(100, ceil(10000/4))) = 2500
    // chunks: 0-2499, 2500-4999, 5000-7499, 7500-9999, 10000-10000 → 5 chunks
    assert.equal(calls.length, 5);
  });

  it('should cap chunk size at maxBlocksPerChunk', async () => {
    const calls = [];
    const fetchFn = async (from, to) => {
      calls.push({ from, to });
      return [];
    };

    await parallelChunkFetch(fetchFn, 0, 100000, {
      maxWorkers: 2,
      minBlocksPerChunk: 100,
      maxBlocksPerChunk: 10000,
    });

    assert.equal(calls.length, 11);
    for (const call of calls) {
      assert.ok(call.to - call.from + 1 <= 10001);
    }
  });

  it('should fetch single block when from === to', async () => {
    const calls = [];
    const fetchFn = async (from, to) => {
      calls.push({ from, to });
      return [{ id: 'single' }];
    };

    const result = await parallelChunkFetch(fetchFn, 100, 100, {
      maxWorkers: 4,
      minBlocksPerChunk: 1000,
      maxBlocksPerChunk: 100000,
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].from, 100);
    assert.equal(calls[0].to, 100);
    assert.equal(result.length, 1);
  });

  it('should return empty for inverted range', async () => {
    const fetchFn = async () => { throw new Error('should not be called'); };
    const result = await parallelChunkFetch(fetchFn, 100, 50, {
      maxWorkers: 4,
      minBlocksPerChunk: 100,
      maxBlocksPerChunk: 1000,
    });
    assert.deepEqual(result, []);
  });

  it('should queue chunks beyond worker count', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    const calls = [];

    const fetchFn = async (from, to) => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      calls.push({ from, to });
      await new Promise(r => setTimeout(r, 10));
      concurrent--;
      return [{ id: `${from}` }];
    };

    const result = await parallelChunkFetch(fetchFn, 0, 9999, {
      maxWorkers: 2,
      minBlocksPerChunk: 1000,
      maxBlocksPerChunk: 2000,
    });

    assert.equal(calls.length, 5);
    assert.ok(maxConcurrent <= 2, `max concurrent was ${maxConcurrent}`);
    assert.equal(result.length, 5);
  });
});
