/**
 * Unit tests for DataStore.
 *
 * Run with: node test/unit/services/DataStore.test.js
 */

import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DataStore } from '../../../services/dataStore.js';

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

async function testAsync(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    return true;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    return false;
  }
}

// Create temp files for testing
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'datastore-test-'));
const swapFilePath = path.join(tempDir, 'swaps.ndjson');
const lidoFilePath = path.join(tempDir, 'lido.ndjson');

// Initialize temp files
fs.writeFileSync(swapFilePath, '', 'utf8');
fs.writeFileSync(lidoFilePath, '', 'utf8');

console.log('DataStore Unit Tests\n');

let passed = 0;
let failed = 0;

// ========== Constructor Tests ==========
console.log('--- Constructor Tests ---');

if (test('throws if swapFilePath missing', () => {
  assert.throws(
    () => new DataStore({ lidoFilePath: '/tmp/l.ndjson', timeWindowDays: 7 }),
    /swapFilePath is required/
  );
})) passed++; else failed++;

if (test('throws if lidoFilePath missing', () => {
  assert.throws(
    () => new DataStore({ swapFilePath: '/tmp/s.ndjson', timeWindowDays: 7 }),
    /lidoFilePath is required/
  );
})) passed++; else failed++;

if (test('throws if neither timeWindowDays nor windowBlocks provided', () => {
  assert.throws(
    () => new DataStore({ swapFilePath: '/tmp/s.ndjson', lidoFilePath: '/tmp/l.ndjson' }),
    /Either config.timeWindowDays or config.windowBlocks is required/
  );
})) passed++; else failed++;

if (test('creates with timeWindowDays config', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  assert.ok(ds);
  assert.deepStrictEqual(ds.getSwaps(), []);
  assert.deepStrictEqual(ds.getLido(), []);
})) passed++; else failed++;

if (test('creates with windowBlocks config', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, windowBlocks: 1000 });
  assert.ok(ds);
  assert.strictEqual(ds.windowBlocks, 1000);
  assert.deepStrictEqual(ds.getSwaps(), []);
})) passed++; else failed++;

if (test('creates with both timeWindowDays and windowBlocks', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7, windowBlocks: 1000 });
  assert.ok(ds);
  assert.strictEqual(ds.timeWindowDays, 7);
  assert.strictEqual(ds.windowBlocks, 1000);
})) passed++; else failed++;

// ========== Initialize Tests ==========
console.log('\n--- Initialize Tests ---');

if (test('initialize loads historical swaps', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const now = Math.floor(Date.now() / 1000);
  const swaps = [
    { timestamp: now - 100, sqrtPriceX96: '79228162514264337593543950336' },
    { timestamp: now - 50, sqrtPriceX96: '79228162514264337593543950336' },
  ];
  ds.initialize(swaps, []);
  assert.strictEqual(ds.getSwaps().length, 2);
})) passed++; else failed++;

if (test('initialize loads historical Lido records', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const now = Math.floor(Date.now() / 1000);
  const lido = [
    { timestamp: now - 100, totalPooledEther: 1000, totalShares: 900 },
    { timestamp: now - 50, totalPooledEther: 1100, totalShares: 990 },
  ];
  ds.initialize([], lido);
  assert.strictEqual(ds.getLido().length, 2);
})) passed++; else failed++;

if (test('initialize calculates midPrice from sqrtPriceX96', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const now = Math.floor(Date.now() / 1000);
  ds.initialize([{ timestamp: now - 100, sqrtPriceX96: '79228162514264337593543950336' }], []);
  const swap = ds.getSwaps()[0];
  assert.ok(swap.midPrice > 0);
  assert.ok(Math.abs(swap.midPrice - 1) < 0.001, 'midPrice should be ~1 for sqrt(1)*2^96');
})) passed++; else failed++;

if (test('initialize trims old data beyond window', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 1 });
  const now = Math.floor(Date.now() / 1000);
  const swaps = [
    { timestamp: now - 2 * 24 * 3600, sqrtPriceX96: '1' }, // 2 days old - should be trimmed
    { timestamp: now - 100, sqrtPriceX96: '2' }, // recent - should remain
  ];
  ds.initialize(swaps, []);
  assert.strictEqual(ds.getSwaps().length, 1);
  assert.strictEqual(ds.getSwaps()[0].sqrtPriceX96, '2');
})) passed++; else failed++;

// ========== Normalize Tests ==========
console.log('\n--- Normalize Tests ---');

if (test('normalizeSwap converts timestamp to number', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const normalized = ds.normalizeSwap({ timestamp: '1234567890', sqrtPriceX96: '1' });
  assert.strictEqual(normalized.timestamp, 1234567890);
})) passed++; else failed++;

if (test('normalizeSwap calculates midPrice from sqrtPriceX96', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const normalized = ds.normalizeSwap({
    timestamp: '1234567890',
    sqrtPriceX96: '79228162514264337593543950336', // sqrt(1) * 2^96
  });
  assert.ok(Math.abs(normalized.midPrice - 1) < 0.001, 'midPrice should be ~1');
})) passed++; else failed++;

if (test('normalizeSwap preserves existing midPrice', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const normalized = ds.normalizeSwap({
    timestamp: 1234567890,
    midPrice: 2.5,
    sqrtPriceX96: '79228162514264337593543950336',
  });
  assert.strictEqual(normalized.midPrice, 2.5);
})) passed++; else failed++;

if (test('normalizeSwap extracts blockNumber from transaction', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const normalized = ds.normalizeSwap({
    timestamp: 1234567890,
    sqrtPriceX96: '1',
    transaction: { blockNumber: '12345' },
  });
  assert.strictEqual(normalized.blockNumber, 12345);
})) passed++; else failed++;

if (test('normalizeSwap uses direct blockNumber if present', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const normalized = ds.normalizeSwap({
    timestamp: 1234567890,
    sqrtPriceX96: '1',
    blockNumber: 99999,
  });
  assert.strictEqual(normalized.blockNumber, 99999);
})) passed++; else failed++;

if (test('normalizeLido calculates lidoPrice', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const normalized = ds.normalizeLido({
    timestamp: '1234567890',
    totalPooledEther: 1000,
    totalShares: 900,
  });
  assert.strictEqual(normalized.timestamp, 1234567890);
  assert.strictEqual(normalized.lidoPrice, 0.9);
})) passed++; else failed++;

if (test('normalizeLido preserves existing lidoPrice', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const normalized = ds.normalizeLido({
    timestamp: 1234567890,
    totalPooledEther: 1000,
    totalShares: 900,
    lidoPrice: 0.85,
  });
  assert.strictEqual(normalized.lidoPrice, 0.85);
})) passed++; else failed++;

if (test('normalizeLido uses blockTime for timestamp (GraphQL format)', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const normalized = ds.normalizeLido({
    blockTime: 1234567890,
    block: 12345,
    totalPooledEther: 1000,
    totalShares: 900,
  });
  assert.strictEqual(normalized.timestamp, 1234567890);
  assert.strictEqual(normalized.blockNumber, 12345);
})) passed++; else failed++;

if (test('normalizeLido extracts blockNumber from block field', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const normalized = ds.normalizeLido({
    timestamp: 1234567890,
    block: '99999',
    totalPooledEther: 1000,
    totalShares: 900,
  });
  assert.strictEqual(normalized.blockNumber, 99999);
})) passed++; else failed++;

if (test('normalizeLido uses direct blockNumber if present', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const normalized = ds.normalizeLido({
    timestamp: 1234567890,
    blockNumber: 88888,
    totalPooledEther: 1000,
    totalShares: 900,
  });
  assert.strictEqual(normalized.blockNumber, 88888);
})) passed++; else failed++;

// ========== Getter Tests ==========
console.log('\n--- Getter Tests ---');

if (test('getLatestSwap returns null when empty', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  assert.strictEqual(ds.getLatestSwap(), null);
})) passed++; else failed++;

if (test('getLatestSwap returns last swap', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const now = Math.floor(Date.now() / 1000);
  ds.initialize([
    { timestamp: now - 100, sqrtPriceX96: '1' },
    { timestamp: now - 50, sqrtPriceX96: '2' },
  ], []);
  assert.strictEqual(ds.getLatestSwap().timestamp, now - 50);
})) passed++; else failed++;

if (test('getLatestLido returns null when empty', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  assert.strictEqual(ds.getLatestLido(), null);
})) passed++; else failed++;

if (test('getLatestLido returns last Lido record', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const now = Math.floor(Date.now() / 1000);
  ds.initialize([], [
    { timestamp: now - 100, totalPooledEther: 1000, totalShares: 900 },
    { timestamp: now - 50, totalPooledEther: 1100, totalShares: 990 },
  ]);
  assert.strictEqual(ds.getLatestLido().timestamp, now - 50);
})) passed++; else failed++;

// ========== Append Tests ==========
console.log('\n--- Append Tests ---');

if (await testAsync('appendSwap adds swap to memory', async () => {
  // Reset temp file
  fs.writeFileSync(swapFilePath, '', 'utf8');
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const now = Math.floor(Date.now() / 1000);
  await ds.appendSwap({ timestamp: now, sqrtPriceX96: '79228162514264337593543950336' });
  assert.strictEqual(ds.getSwaps().length, 1);
})) passed++; else failed++;

if (await testAsync('appendSwap persists to file', async () => {
  // Reset temp file
  fs.writeFileSync(swapFilePath, '', 'utf8');
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const now = Math.floor(Date.now() / 1000);
  await ds.appendSwap({ timestamp: now, sqrtPriceX96: '79228162514264337593543950336' });
  const content = fs.readFileSync(swapFilePath, 'utf8');
  assert.ok(content.includes('"timestamp"'));
  assert.ok(content.includes('"midPrice"'));
})) passed++; else failed++;

if (await testAsync('appendLido adds record to memory', async () => {
  // Reset temp file
  fs.writeFileSync(lidoFilePath, '', 'utf8');
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const now = Math.floor(Date.now() / 1000);
  await ds.appendLido({ timestamp: now, totalPooledEther: 1000, totalShares: 900 });
  assert.strictEqual(ds.getLido().length, 1);
})) passed++; else failed++;

if (await testAsync('appendLido persists to file', async () => {
  // Reset temp file
  fs.writeFileSync(lidoFilePath, '', 'utf8');
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const now = Math.floor(Date.now() / 1000);
  await ds.appendLido({ timestamp: now, totalPooledEther: 1000, totalShares: 900 });
  const content = fs.readFileSync(lidoFilePath, 'utf8');
  assert.ok(content.includes('"lidoPrice"'));
})) passed++; else failed++;

// ========== Trim Tests (Time-based) ==========
console.log('\n--- Trim Tests (Time-based) ---');

if (test('trimByTime removes old records', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 1 });
  const now = Math.floor(Date.now() / 1000);
  const data = [
    { timestamp: now - 3 * 24 * 3600 }, // 3 days old
    { timestamp: now - 2 * 24 * 3600 }, // 2 days old
    { timestamp: now - 100 }, // recent
  ];
  ds.trimByTime(data);
  assert.strictEqual(data.length, 1);
  assert.strictEqual(data[0].timestamp, now - 100);
})) passed++; else failed++;

if (test('trimByTime keeps all records within window', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const now = Math.floor(Date.now() / 1000);
  const data = [
    { timestamp: now - 100 },
    { timestamp: now - 50 },
  ];
  ds.trimByTime(data);
  assert.strictEqual(data.length, 2);
})) passed++; else failed++;

// ========== Trim Tests (Block-based) ==========
console.log('\n--- Trim Tests (Block-based) ---');

if (test('trimSwaps uses block-based trimming when windowBlocks is set', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, windowBlocks: 100 });
  const now = Math.floor(Date.now() / 1000);
  ds.initialize([
    { timestamp: now - 300, blockNumber: 900, sqrtPriceX96: '1' },
    { timestamp: now - 200, blockNumber: 950, sqrtPriceX96: '1' },
    { timestamp: now - 100, blockNumber: 1000, sqrtPriceX96: '1' },
  ], []);
  // latestBlockNumber is 1000, windowBlocks is 100, so cutoff is 900
  // Block 900 should be included (>= 900)
  assert.strictEqual(ds.getSwaps().length, 3);
})) passed++; else failed++;

if (test('trimSwaps removes swaps outside block window', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, windowBlocks: 100 });
  const now = Math.floor(Date.now() / 1000);
  ds.initialize([
    { timestamp: now - 400, blockNumber: 800, sqrtPriceX96: '1' },  // outside window
    { timestamp: now - 300, blockNumber: 899, sqrtPriceX96: '1' },  // outside window
    { timestamp: now - 200, blockNumber: 950, sqrtPriceX96: '1' },  // inside window
    { timestamp: now - 100, blockNumber: 1000, sqrtPriceX96: '1' }, // inside window
  ], []);
  // latestBlockNumber is 1000, windowBlocks is 100, so cutoff is 900
  assert.strictEqual(ds.getSwaps().length, 2);
  assert.strictEqual(ds.getSwaps()[0].blockNumber, 950);
})) passed++; else failed++;

if (test('trimLido uses time-based trimming via lidoWindowSecs (even when windowBlocks set)', () => {
  // lidoWindowSecs=200 means keep Lido records from the last 200 seconds
  const ds = new DataStore({ swapFilePath, lidoFilePath, windowBlocks: 100, lidoWindowSecs: 200 });
  const now = Math.floor(Date.now() / 1000);
  ds.initialize([], [
    { blockTime: now - 300, block: 800, totalPooledEther: 1000, totalShares: 900 },  // outside (300s > 200s)
    { blockTime: now - 150, block: 950, totalPooledEther: 1000, totalShares: 900 },  // inside (150s < 200s)
    { blockTime: now - 100, block: 1000, totalPooledEther: 1000, totalShares: 900 }, // inside (100s < 200s)
  ]);
  assert.strictEqual(ds.getLido().length, 2);
  assert.strictEqual(ds.getLido()[0].blockNumber, 950);
})) passed++; else failed++;

if (test('initialize tracks latestBlockNumber for swaps', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, windowBlocks: 100 });
  const now = Math.floor(Date.now() / 1000);
  ds.initialize([
    { timestamp: now - 100, blockNumber: 500, sqrtPriceX96: '1' },
    { timestamp: now - 50, blockNumber: 1000, sqrtPriceX96: '1' },
  ], []);
  assert.strictEqual(ds.latestBlockNumber, 1000);
})) passed++; else failed++;

if (test('trimLido falls back to timeWindowDays when lidoWindowSecs not set', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 1 });
  const now = Math.floor(Date.now() / 1000);
  ds.initialize([], [
    { blockTime: now - 2 * 24 * 3600, block: 500, totalPooledEther: 1000, totalShares: 900 },  // 2 days old - outside
    { blockTime: now - 50, block: 2000, totalPooledEther: 1000, totalShares: 900 },  // recent - inside
  ]);
  assert.strictEqual(ds.getLido().length, 1);
  assert.strictEqual(ds.getLido()[0].blockNumber, 2000);
})) passed++; else failed++;

if (await testAsync('appendSwap updates latestBlockNumber', async () => {
  fs.writeFileSync(swapFilePath, '', 'utf8');
  const ds = new DataStore({ swapFilePath, lidoFilePath, windowBlocks: 100 });
  await ds.appendSwap({ timestamp: Math.floor(Date.now() / 1000), blockNumber: 5000, sqrtPriceX96: '1' });
  assert.strictEqual(ds.latestBlockNumber, 5000);
})) passed++; else failed++;

if (await testAsync('appendLido trims by lidoWindowSecs', async () => {
  fs.writeFileSync(lidoFilePath, '', 'utf8');
  const ds = new DataStore({ swapFilePath, lidoFilePath, windowBlocks: 100, lidoWindowSecs: 200 });
  const now = Math.floor(Date.now() / 1000);
  // Pre-populate with an old record
  ds.lido.push(ds.normalizeLido({ timestamp: now - 300, block: 5000, totalPooledEther: 1000, totalShares: 900 }));
  // Append a new record — should trigger trimming and remove the old one
  await ds.appendLido({ timestamp: now, block: 6000, totalPooledEther: 1000, totalShares: 900 });
  assert.strictEqual(ds.getLido().length, 1);
  assert.strictEqual(ds.getLido()[0].blockNumber, 6000);
})) passed++; else failed++;

// Cleanup
fs.rmSync(tempDir, { recursive: true });

console.log();
console.log(`DataStore tests completed: ${passed} passed, ${failed} failed`);

if (failed > 0) process.exit(1);
