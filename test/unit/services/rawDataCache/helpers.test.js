/**
 * Unit Tests: rawDataCache/helpers
 *
 * Run: node --test test/unit/services/rawDataCache/helpers.test.js
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  rawDataPath, computeFetchRanges,
  loadNdjson, appendNdjson, writeNdjson, loadMeta, saveMeta,
} from '../../../../services/rawDataCache/helpers.js';

describe('rawDataPath', () => {
  it('should generate correct swap path', () => {
    const result = rawDataPath('base', 'uniswap', '0x20e068d76d4C24BBd1FC3bE4218dB868D1e1F512');
    assert.ok(result.endsWith('base_uniswap_0x20e068d7_swaps'));
  });

  it('should generate correct lido path', () => {
    const result = rawDataPath('mainnet', 'lido', null);
    assert.ok(result.endsWith('mainnet_lido_transfers'));
  });

  it('should use lowercase pool address prefix', () => {
    const result = rawDataPath('base', 'uniswap', '0xABCDEF1234567890abcdef');
    const basename = path.basename(result);
    assert.ok(basename.startsWith('base_uniswap_0xabcdef12'));
  });
});

describe('computeFetchRanges', () => {
  const overlap = 100;

  it('should return full range when no meta exists', () => {
    const ranges = computeFetchRanges(1000, 5000, null, overlap);
    assert.equal(ranges.length, 1);
    assert.equal(ranges[0].from, 1000);
    assert.equal(ranges[0].to, 5000);
    assert.equal(ranges[0].direction, 'full');
  });

  it('should return forward range when extending forward', () => {
    const meta = { oldestBlock: 1000, newestBlock: 3000 };
    const ranges = computeFetchRanges(1000, 5000, meta, overlap);
    assert.equal(ranges.length, 1);
    assert.equal(ranges[0].direction, 'forward');
    assert.equal(ranges[0].from, 2900); // newestBlock - overlap
    assert.equal(ranges[0].to, 5000);
  });

  it('should return backward range when extending backward', () => {
    const meta = { oldestBlock: 2000, newestBlock: 5000 };
    const ranges = computeFetchRanges(1000, 5000, meta, overlap);
    assert.equal(ranges.length, 1);
    assert.equal(ranges[0].direction, 'backward');
    assert.equal(ranges[0].from, 1000);
    assert.equal(ranges[0].to, 2100); // oldestBlock + overlap
  });

  it('should return both ranges when extending in both directions', () => {
    const meta = { oldestBlock: 2000, newestBlock: 3000 };
    const ranges = computeFetchRanges(1000, 5000, meta, overlap);
    assert.equal(ranges.length, 2);
    assert.equal(ranges[0].direction, 'backward');
    assert.equal(ranges[0].from, 1000);
    assert.equal(ranges[0].to, 2100);
    assert.equal(ranges[1].direction, 'forward');
    assert.equal(ranges[1].from, 2900);
    assert.equal(ranges[1].to, 5000);
  });

  it('should return empty when meta covers desired range', () => {
    const meta = { oldestBlock: 1000, newestBlock: 5000 };
    const ranges = computeFetchRanges(2000, 4000, meta, overlap);
    assert.equal(ranges.length, 0);
  });

  it('should return full when desired range is entirely above cached range (disconnected)', () => {
    const meta = { oldestBlock: 1000, newestBlock: 3000 };
    const ranges = computeFetchRanges(5000, 8000, meta, overlap);
    assert.equal(ranges.length, 1);
    assert.equal(ranges[0].direction, 'full');
    assert.equal(ranges[0].from, 5000);
    assert.equal(ranges[0].to, 8000);
  });

  it('should return full when desired range is entirely below cached range (disconnected)', () => {
    const meta = { oldestBlock: 5000, newestBlock: 8000 };
    const ranges = computeFetchRanges(1000, 3000, meta, overlap);
    assert.equal(ranges.length, 1);
    assert.equal(ranges[0].direction, 'full');
    assert.equal(ranges[0].from, 1000);
    assert.equal(ranges[0].to, 3000);
  });
});

describe('NDJSON I/O', () => {
  const tmpDir = os.tmpdir();
  const tmpFile = () => path.join(tmpDir, `test_ndjson_${Date.now()}_${Math.random().toString(36).slice(2)}.ndjson`);

  it('loadNdjson returns empty for missing file', async () => {
    const result = await loadNdjson('/tmp/nonexistent_test_file.ndjson');
    assert.deepEqual(result, []);
  });

  it('appendNdjson + loadNdjson roundtrips correctly', async () => {
    const f = tmpFile();
    try {
      const records = [{ id: 'a', val: 1 }, { id: 'b', val: 2 }];
      appendNdjson(f, records);
      const loaded = await loadNdjson(f);
      assert.equal(loaded.length, 2);
      assert.equal(loaded[0].id, 'a');
      assert.equal(loaded[1].val, 2);

      // Append more
      appendNdjson(f, [{ id: 'c', val: 3 }]);
      const loaded2 = await loadNdjson(f);
      assert.equal(loaded2.length, 3);
    } finally {
      try { fs.unlinkSync(f); } catch {}
    }
  });

  it('writeNdjson atomically replaces file', async () => {
    const f = tmpFile();
    try {
      appendNdjson(f, [{ id: 'old' }]);
      await writeNdjson(f, [{ id: 'new1' }, { id: 'new2' }]);
      const loaded = await loadNdjson(f);
      assert.equal(loaded.length, 2);
      assert.equal(loaded[0].id, 'new1');
      // No .tmp file should remain
      assert.ok(!fs.existsSync(f + '.tmp'));
    } finally {
      try { fs.unlinkSync(f); } catch {}
    }
  });

  it('loadNdjson skips corrupt lines', async () => {
    const f = tmpFile();
    try {
      // Write a file with one valid and one corrupt line
      fs.writeFileSync(f, '{"id":"good"}\n{corrupt\n{"id":"also_good"}\n');
      const loaded = await loadNdjson(f);
      assert.equal(loaded.length, 2);
      assert.equal(loaded[0].id, 'good');
      assert.equal(loaded[1].id, 'also_good');
    } finally {
      try { fs.unlinkSync(f); } catch {}
    }
  });

  it('appendNdjson is a no-op for empty array', async () => {
    const f = tmpFile();
    appendNdjson(f, []);
    assert.ok(!fs.existsSync(f));
  });
});

describe('loadMeta / saveMeta', () => {
  const tmpDir = os.tmpdir();
  const tmpFile = () => path.join(tmpDir, `test_meta_${Date.now()}_${Math.random().toString(36).slice(2)}.json`);

  it('loadMeta returns null for missing file', () => {
    assert.equal(loadMeta('/tmp/nonexistent_meta.json'), null);
  });

  it('saveMeta + loadMeta roundtrips', () => {
    const f = tmpFile();
    try {
      const meta = { version: 1, chain: 'base', recordCount: 42 };
      saveMeta(f, meta);
      const loaded = loadMeta(f);
      assert.deepEqual(loaded, meta);
      assert.ok(!fs.existsSync(f + '.tmp'));
    } finally {
      try { fs.unlinkSync(f); } catch {}
    }
  });

  it('loadMeta returns null on corrupt JSON (with warning)', () => {
    const f = tmpFile();
    try {
      fs.writeFileSync(f, '{corrupt');
      assert.equal(loadMeta(f), null);
    } finally {
      try { fs.unlinkSync(f); } catch {}
    }
  });
});

describe('serialization (_pending pattern)', () => {
  // Test the pattern used in swapCache/lidoCache: while pending, await, then run
  it('concurrent callers are serialized — second waits for first', async () => {
    const log = [];
    let _pending = null;

    async function serialized(id) {
      while (_pending) {
        try { await _pending; } catch {}
      }
      const promise = (async () => {
        log.push(`start:${id}`);
        await new Promise(r => setTimeout(r, 20));
        log.push(`end:${id}`);
      })();
      _pending = promise;
      try { await promise; } finally { _pending = null; }
    }

    // Launch two concurrent calls
    await Promise.all([serialized('A'), serialized('B')]);

    // A starts first, B waits for A to finish
    assert.equal(log[0], 'start:A');
    assert.equal(log[1], 'end:A');
    assert.equal(log[2], 'start:B');
    assert.equal(log[3], 'end:B');
  });

  it('waiter retries after first caller rejects', async () => {
    const log = [];
    let _pending = null;
    let callCount = 0;

    async function serialized() {
      while (_pending) {
        try { await _pending; } catch {}
      }
      const id = ++callCount;
      const promise = (async () => {
        log.push(`start:${id}`);
        if (id === 1) throw new Error('transient');
        log.push(`end:${id}`);
      })();
      _pending = promise;
      try { await promise; } finally { _pending = null; }
    }

    const results = await Promise.allSettled([serialized(), serialized()]);
    assert.equal(results[0].status, 'rejected');
    assert.equal(results[1].status, 'fulfilled');
    assert.deepEqual(log, ['start:1', 'start:2', 'end:2']);
  });
});
