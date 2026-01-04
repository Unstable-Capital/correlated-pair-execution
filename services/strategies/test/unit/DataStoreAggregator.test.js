/**
 * Unit tests for DataStore and CleanDataManager.
 *
 * Run with: node services/strategies/test/unit/DataStoreAggregator.test.js
 */

import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DataStore } from '../../../dataStore.js';
import { CleanDataManager } from '../../../cleanDataManager.js';
import { MinuteBinStrategy } from '../../aggregation/MinuteBinStrategy.js';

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
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'datastore-test-'));
const swapFilePath = path.join(tempDir, 'swaps.ndjson');
const lidoFilePath = path.join(tempDir, 'lido.ndjson');
const cleanFilePath = path.join(tempDir, 'clean.ndjson');

// Initialize temp files
fs.writeFileSync(swapFilePath, '', 'utf8');
fs.writeFileSync(lidoFilePath, '', 'utf8');
fs.writeFileSync(cleanFilePath, '', 'utf8');

console.log('DataStore & CleanDataManager Tests\n');

let passed = 0;
let failed = 0;

// ========== DataStore Tests ==========
console.log('--- DataStore Tests ---');

if (test('DataStore throws if swapFilePath missing', () => {
  assert.throws(() => new DataStore({ lidoFilePath: '/tmp/l.ndjson', timeWindowDays: 7 }), /swapFilePath is required/);
})) passed++; else failed++;

if (test('DataStore throws if lidoFilePath missing', () => {
  assert.throws(() => new DataStore({ swapFilePath: '/tmp/s.ndjson', timeWindowDays: 7 }), /lidoFilePath is required/);
})) passed++; else failed++;

if (test('DataStore throws if timeWindowDays invalid', () => {
  assert.throws(() => new DataStore({ swapFilePath: '/tmp/s.ndjson', lidoFilePath: '/tmp/l.ndjson', timeWindowDays: 0 }), /timeWindowDays must be positive/);
})) passed++; else failed++;

if (test('DataStore creates with valid config', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  assert.ok(ds);
  assert.deepStrictEqual(ds.getSwaps(), []);
  assert.deepStrictEqual(ds.getLido(), []);
})) passed++; else failed++;

if (test('DataStore.initialize loads historical data', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const now = Math.floor(Date.now() / 1000);
  const swaps = [
    { timestamp: now - 100, sqrtPriceX96: '79228162514264337593543950336' },
    { timestamp: now - 50, sqrtPriceX96: '79228162514264337593543950336' },
  ];
  const lido = [
    { timestamp: now - 100, totalPooledEther: 1000, totalShares: 900 },
  ];
  ds.initialize(swaps, lido);
  assert.strictEqual(ds.getSwaps().length, 2);
  assert.strictEqual(ds.getLido().length, 1);
  // Check midPrice calculated
  assert.ok(ds.getSwaps()[0].midPrice > 0);
})) passed++; else failed++;

if (test('DataStore.normalizeSwap calculates midPrice', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const normalized = ds.normalizeSwap({
    timestamp: '1234567890',
    sqrtPriceX96: '79228162514264337593543950336', // sqrt(1) * 2^96
  });
  assert.strictEqual(normalized.timestamp, 1234567890);
  assert.ok(Math.abs(normalized.midPrice - 1) < 0.001, 'midPrice should be ~1');
})) passed++; else failed++;

if (test('DataStore.normalizeLido calculates lidoPrice', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const normalized = ds.normalizeLido({
    timestamp: '1234567890',
    totalPooledEther: 1000,
    totalShares: 900,
  });
  assert.strictEqual(normalized.timestamp, 1234567890);
  assert.strictEqual(normalized.lidoPrice, 0.9);
})) passed++; else failed++;

if (test('DataStore.getLatestSwap returns null when empty', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  assert.strictEqual(ds.getLatestSwap(), null);
})) passed++; else failed++;

if (test('DataStore.getLatestSwap returns last swap', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const now = Math.floor(Date.now() / 1000);
  ds.initialize([
    { timestamp: now - 100, sqrtPriceX96: '1' },
    { timestamp: now - 50, sqrtPriceX96: '2' },
  ], []);
  assert.strictEqual(ds.getLatestSwap().timestamp, now - 50);
})) passed++; else failed++;

console.log();

// ========== CleanDataManager Tests ==========
console.log('--- CleanDataManager Tests ---');

if (test('CleanDataManager throws if strategy missing', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  assert.throws(() => new CleanDataManager({ dataStore: ds, cleanFilePath }), /strategy is required/);
})) passed++; else failed++;

if (test('CleanDataManager throws if dataStore missing', () => {
  const strategy = new MinuteBinStrategy({ binSize: 60 });
  assert.throws(() => new CleanDataManager({ strategy, cleanFilePath }), /dataStore is required/);
})) passed++; else failed++;

if (test('CleanDataManager throws if cleanFilePath missing', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const strategy = new MinuteBinStrategy({ binSize: 60 });
  assert.throws(() => new CleanDataManager({ strategy, dataStore: ds }), /cleanFilePath is required/);
})) passed++; else failed++;

if (test('CleanDataManager.buildClean produces clean data', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const now = Math.floor(Date.now() / 1000);
  const binSize = 60;
  const alignedNow = Math.floor(now / binSize) * binSize;

  ds.initialize([
    { timestamp: alignedNow - 120, sqrtPriceX96: '79228162514264337593543950336', amount0: '1', amount1: '1', amountUSD: '100' },
    { timestamp: alignedNow - 60, sqrtPriceX96: '79228162514264337593543950336', amount0: '2', amount1: '2', amountUSD: '200' },
  ], []);

  const strategy = new MinuteBinStrategy({ binSize });
  const cleanDataManager = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath, requireLido: false });

  const clean = cleanDataManager.buildClean();
  assert.ok(clean.length >= 2, `Expected at least 2 bins, got ${clean.length}`);
  assert.ok(clean[0].lastMidPrice > 0);
})) passed++; else failed++;

if (test('CleanDataManager.getCleanData returns clean data', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const now = Math.floor(Date.now() / 1000);
  ds.initialize([
    { timestamp: now - 60, sqrtPriceX96: '79228162514264337593543950336', amount0: '1', amount1: '1', amountUSD: '100' },
  ], []);

  const strategy = new MinuteBinStrategy({ binSize: 60 });
  const cleanDataManager = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath, requireLido: false });

  cleanDataManager.buildClean();
  const clean = cleanDataManager.getCleanData();
  assert.ok(Array.isArray(clean));
  assert.ok(clean.length > 0);
})) passed++; else failed++;

if (test('CleanDataManager.getLatestClean returns last clean record', () => {
  const ds = new DataStore({ swapFilePath, lidoFilePath, timeWindowDays: 7 });
  const now = Math.floor(Date.now() / 1000);
  ds.initialize([
    { timestamp: now - 60, sqrtPriceX96: '79228162514264337593543950336', amount0: '1', amount1: '1', amountUSD: '100' },
  ], []);

  const strategy = new MinuteBinStrategy({ binSize: 60 });
  const cleanDataManager = new CleanDataManager({ strategy, dataStore: ds, cleanFilePath, requireLido: false });

  cleanDataManager.buildClean();
  const latest = cleanDataManager.getLatestClean();
  assert.ok(latest);
  assert.ok(latest.timestamp > 0);
})) passed++; else failed++;

// Cleanup
fs.rmSync(tempDir, { recursive: true });

console.log();
console.log(`All tests completed: ${passed} passed, ${failed} failed`);

if (failed > 0) process.exit(1);
