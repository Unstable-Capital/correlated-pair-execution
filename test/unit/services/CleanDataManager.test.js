/**
 * Unit tests for CleanDataManager.
 *
 * Run with: node test/unit/services/CleanDataManager.test.js
 */

import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DataStore } from '../../../services/dataStore.js';
import { CleanDataManager } from '../../../services/cleanDataManager.js';
import { MinuteBinStrategy } from '../../../services/strategies/aggregation/MinuteBinStrategy.js';

// Test helpers
function test(name, fn) {
  try {
    fn();
    console.log(`✓ ${name}`);
    return true;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    return false;
  }
}

// Create temp files for testing
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleandatamanager-test-'));
const swapFilePath = path.join(tempDir, 'swaps.ndjson');
const lidoFilePath = path.join(tempDir, 'lido.ndjson');
const cleanFilePath = path.join(tempDir, 'clean.ndjson');

// Initialize temp files
fs.writeFileSync(swapFilePath, '', 'utf8');
fs.writeFileSync(lidoFilePath, '', 'utf8');
fs.writeFileSync(cleanFilePath, '', 'utf8');

// Helper to create a DataStore with data
function createDataStoreWithData(swaps = [], lido = []) {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  ds.initialize(swaps, lido);
  return ds;
}

console.log('CleanDataManager Unit Tests\n');

let passed = 0;
let failed = 0;

// ========== Constructor Tests ==========
console.log('--- Constructor Tests ---');

if (test('throws if strategy missing', () => {
  const ds = createDataStoreWithData();
  assert.throws(
    () => new CleanDataManager({ dataStore: ds, cleanFilePath }),
    /strategy is required/
  );
})) passed++; else failed++;

if (test('throws if dataStore missing', () => {
  const strategy = new MinuteBinStrategy({ binSize: 60 });
  assert.throws(
    () => new CleanDataManager({ strategy, cleanFilePath }),
    /dataStore is required/
  );
})) passed++; else failed++;

if (test('throws if cleanFilePath missing', () => {
  const ds = createDataStoreWithData();
  const strategy = new MinuteBinStrategy({ binSize: 60 });
  assert.throws(
    () => new CleanDataManager({ strategy, dataStore: ds }),
    /cleanFilePath is required/
  );
})) passed++; else failed++;

if (test('creates with valid config', () => {
  const ds = createDataStoreWithData();
  const strategy = new MinuteBinStrategy({ binSize: 60 });
  const cdm = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath });
  assert.ok(cdm);
  assert.deepStrictEqual(cdm.getCleanData(), []);
})) passed++; else failed++;

if (test('requireLido defaults to false', () => {
  const ds = createDataStoreWithData();
  const strategy = new MinuteBinStrategy({ binSize: 60 });
  const cdm = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath });
  assert.strictEqual(cdm.requireLido, false);
})) passed++; else failed++;

if (test('requireLido can be set to true', () => {
  const ds = createDataStoreWithData();
  const strategy = new MinuteBinStrategy({ binSize: 60 });
  const cdm = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath, requireLido: true });
  assert.strictEqual(cdm.requireLido, true);
})) passed++; else failed++;

// ========== BuildClean Tests ==========
console.log('\n--- BuildClean Tests ---');

if (test('buildClean produces clean data from swaps', () => {
  const now = Math.floor(Date.now() / 1000);
  const binSize = 60;
  const alignedNow = Math.floor(now / binSize) * binSize;

  const ds = createDataStoreWithData([
    { timestamp: alignedNow - 120, sqrtPriceX96: '79228162514264337593543950336', amount0: '1', amount1: '1', amountUSD: '100' },
    { timestamp: alignedNow - 60, sqrtPriceX96: '79228162514264337593543950336', amount0: '2', amount1: '2', amountUSD: '200' },
  ]);

  const strategy = new MinuteBinStrategy({ binSize });
  // Reset clean file
  fs.writeFileSync(cleanFilePath, '', 'utf8');
  const cdm = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath, requireLido: false });

  const clean = cdm.buildClean();
  assert.ok(clean.length >= 2, `Expected at least 2 bins, got ${clean.length}`);
})) passed++; else failed++;

if (test('buildClean sets lastMidPrice on records', () => {
  const now = Math.floor(Date.now() / 1000);
  const binSize = 60;
  const alignedNow = Math.floor(now / binSize) * binSize;

  // Use a swap well in the past to ensure it's in a completed bin
  const ds = createDataStoreWithData([
    { timestamp: alignedNow - 180, sqrtPriceX96: '79228162514264337593543950336', amount0: '1', amount1: '1', amountUSD: '100' },
    { timestamp: alignedNow - 120, sqrtPriceX96: '79228162514264337593543950336', amount0: '2', amount1: '2', amountUSD: '200' },
  ]);

  const strategy = new MinuteBinStrategy({ binSize });
  fs.writeFileSync(cleanFilePath, '', 'utf8');
  const cdm = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath, requireLido: false });

  const clean = cdm.buildClean();
  // Check that at least one record has a valid lastMidPrice (may be carried forward from swaps)
  const hasValidPrice = clean.some(r => typeof r.lastMidPrice === 'number' && r.lastMidPrice > 0);
  assert.ok(hasValidPrice, `Should have at least one record with lastMidPrice > 0, got: ${JSON.stringify(clean.map(r => r.lastMidPrice))}`);
})) passed++; else failed++;

if (test('buildClean persists to file', () => {
  const now = Math.floor(Date.now() / 1000);
  const binSize = 60;
  const alignedNow = Math.floor(now / binSize) * binSize;

  const ds = createDataStoreWithData([
    { timestamp: alignedNow - 60, sqrtPriceX96: '79228162514264337593543950336', amount0: '1', amount1: '1', amountUSD: '100' },
  ]);

  const strategy = new MinuteBinStrategy({ binSize });
  fs.writeFileSync(cleanFilePath, '', 'utf8');
  const cdm = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath, requireLido: false });

  cdm.buildClean();
  const content = fs.readFileSync(cleanFilePath, 'utf8');
  assert.ok(content.length > 0, 'File should have content');
  assert.ok(content.includes('"timestamp"'), 'File should contain timestamp');
})) passed++; else failed++;

// ========== Getter Tests ==========
console.log('\n--- Getter Tests ---');

if (test('getCleanData returns empty array initially', () => {
  const ds = createDataStoreWithData();
  const strategy = new MinuteBinStrategy({ binSize: 60 });
  const cdm = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath, requireLido: false });
  assert.deepStrictEqual(cdm.getCleanData(), []);
})) passed++; else failed++;

if (test('getCleanData returns clean data after buildClean', () => {
  const now = Math.floor(Date.now() / 1000);
  const binSize = 60;
  const alignedNow = Math.floor(now / binSize) * binSize;

  const ds = createDataStoreWithData([
    { timestamp: alignedNow - 60, sqrtPriceX96: '79228162514264337593543950336', amount0: '1', amount1: '1', amountUSD: '100' },
  ]);

  const strategy = new MinuteBinStrategy({ binSize });
  fs.writeFileSync(cleanFilePath, '', 'utf8');
  const cdm = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath, requireLido: false });

  cdm.buildClean();
  const clean = cdm.getCleanData();
  assert.ok(Array.isArray(clean));
  assert.ok(clean.length > 0);
})) passed++; else failed++;

if (test('getLatestClean returns null when empty', () => {
  const ds = createDataStoreWithData();
  const strategy = new MinuteBinStrategy({ binSize: 60 });
  const cdm = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath, requireLido: false });
  assert.strictEqual(cdm.getLatestClean(), null);
})) passed++; else failed++;

if (test('getLatestClean returns last clean record', () => {
  const now = Math.floor(Date.now() / 1000);
  const binSize = 60;
  const alignedNow = Math.floor(now / binSize) * binSize;

  const ds = createDataStoreWithData([
    { timestamp: alignedNow - 60, sqrtPriceX96: '79228162514264337593543950336', amount0: '1', amount1: '1', amountUSD: '100' },
  ]);

  const strategy = new MinuteBinStrategy({ binSize });
  fs.writeFileSync(cleanFilePath, '', 'utf8');
  const cdm = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath, requireLido: false });

  cdm.buildClean();
  const latest = cdm.getLatestClean();
  assert.ok(latest);
  assert.ok(latest.timestamp > 0);
})) passed++; else failed++;

// ========== TrimOld Tests ==========
console.log('\n--- TrimOld Tests ---');

if (test('trimOld removes old clean records', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 1 });
  const strategy = new MinuteBinStrategy({ binSize: 60 });
  fs.writeFileSync(cleanFilePath, '', 'utf8');
  const cdm = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath, requireLido: false });

  const now = Math.floor(Date.now() / 1000);
  cdm.cleanData = [
    { timestamp: now - 3 * 24 * 3600 }, // 3 days old - should be trimmed
    { timestamp: now - 100 }, // recent - should remain
  ];

  cdm.trimOld();
  assert.strictEqual(cdm.cleanData.length, 1);
  assert.strictEqual(cdm.cleanData[0].timestamp, now - 100);
})) passed++; else failed++;

// ========== UpdateClean Tests ==========
console.log('\n--- UpdateClean Tests ---');

if (test('updateClean throws if cleanData is empty', () => {
  const now = Math.floor(Date.now() / 1000);
  const ds = createDataStoreWithData([
    { timestamp: now - 60, sqrtPriceX96: '79228162514264337593543950336' },
  ]);
  const strategy = new MinuteBinStrategy({ binSize: 60 });
  fs.writeFileSync(cleanFilePath, '', 'utf8');
  const cdm = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath, requireLido: false });

  assert.throws(
    () => cdm.updateClean(),
    /requires non-empty cleanData/
  );
})) passed++; else failed++;

if (test('updateClean throws if swaps is empty', () => {
  const ds = createDataStoreWithData([], []);
  const strategy = new MinuteBinStrategy({ binSize: 60 });
  fs.writeFileSync(cleanFilePath, '', 'utf8');
  const cdm = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath, requireLido: false });

  // Manually set cleanData to bypass buildClean
  cdm.cleanData = [{ timestamp: Math.floor(Date.now() / 1000) - 60 }];

  assert.throws(
    () => cdm.updateClean(),
    /requires non-empty swaps/
  );
})) passed++; else failed++;

// ========== PersistCleanData Tests ==========
console.log('\n--- PersistCleanData Tests ---');

if (test('persistCleanData overwrites file when append=false', () => {
  const ds = createDataStoreWithData();
  const strategy = new MinuteBinStrategy({ binSize: 60 });

  // Write some initial content
  fs.writeFileSync(cleanFilePath, 'initial content\n', 'utf8');

  const cdm = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath, requireLido: false });
  cdm.cleanData = [{ timestamp: 123, value: 'test' }];

  cdm.persistCleanData(false);

  const content = fs.readFileSync(cleanFilePath, 'utf8');
  assert.ok(!content.includes('initial content'), 'Old content should be removed');
  assert.ok(content.includes('"timestamp":123'), 'New content should be present');
})) passed++; else failed++;

if (test('persistCleanData appends when append=true', () => {
  fs.writeFileSync(cleanFilePath, '{"existing":true}\n', 'utf8');

  const ds = createDataStoreWithData();
  const strategy = new MinuteBinStrategy({ binSize: 60 });
  const cdm = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath, requireLido: false });
  cdm.cleanData = [{ timestamp: 456, value: 'new' }];

  cdm.persistCleanData(true);

  const content = fs.readFileSync(cleanFilePath, 'utf8');
  assert.ok(content.includes('"existing":true'), 'Old content should remain');
  assert.ok(content.includes('"timestamp":456'), 'New content should be appended');
})) passed++; else failed++;

// Cleanup
fs.rmSync(tempDir, { recursive: true });

console.log();
console.log(`CleanDataManager tests completed: ${passed} passed, ${failed} failed`);

if (failed > 0) process.exit(1);
