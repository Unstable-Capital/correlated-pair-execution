/**
 * Unit tests for NdjsonLogger.
 *
 * Run with: node test/unit/services/dataCollection/NdjsonLogger.test.js
 */

import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { NdjsonLogger } from '../../../../services/dataCollection/NdjsonLogger.js';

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

console.log('NdjsonLogger Tests\n');

let passed = 0;
let failed = 0;

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndjson-test-'));

// ========== Constructor ==========
console.log('--- Constructor ---');

if (test('creates parent directory if missing', () => {
  const nestedDir = path.join(tempDir, 'nested', 'deep');
  const filePath = path.join(nestedDir, 'output.ndjson');
  const logger = new NdjsonLogger(filePath);
  assert.ok(fs.existsSync(nestedDir));
  assert.strictEqual(logger.outputPath, filePath);
})) passed++; else failed++;

// ========== Logging ==========
console.log('\n--- Logging ---');

if (await testAsync('log writes valid JSON line', async () => {
  const filePath = path.join(tempDir, 'test1.ndjson');
  const logger = new NdjsonLogger(filePath);
  const record = { blockNumber: 12345, signal: 'TOKEN0_BUY', mu: 0.0005 };
  logger.log(record);
  await logger.flush();
  const content = fs.readFileSync(filePath, 'utf8').trim();
  const parsed = JSON.parse(content);
  assert.strictEqual(parsed.blockNumber, 12345);
  assert.strictEqual(parsed.signal, 'TOKEN0_BUY');
  assert.strictEqual(parsed.mu, 0.0005);
})) passed++; else failed++;

if (await testAsync('log appends multiple records as separate lines', async () => {
  const filePath = path.join(tempDir, 'test2.ndjson');
  const logger = new NdjsonLogger(filePath);
  logger.log({ id: 1, value: 'first' });
  await logger.flush();
  logger.log({ id: 2, value: 'second' });
  await logger.flush();
  const lines = fs.readFileSync(filePath, 'utf8').trim().split(os.EOL);
  assert.strictEqual(lines.length, 2);
  assert.strictEqual(JSON.parse(lines[0]).id, 1);
  assert.strictEqual(JSON.parse(lines[1]).id, 2);
})) passed++; else failed++;

if (await testAsync('each line is valid JSON (NDJSON format)', async () => {
  const filePath = path.join(tempDir, 'test3.ndjson');
  const logger = new NdjsonLogger(filePath);
  for (let i = 0; i < 5; i++) {
    logger.log({ idx: i, ts: Date.now() });
    await logger.flush();
  }
  const lines = fs.readFileSync(filePath, 'utf8').trim().split(os.EOL);
  assert.strictEqual(lines.length, 5);
  for (const line of lines) {
    assert.doesNotThrow(() => JSON.parse(line));
  }
})) passed++; else failed++;

// ========== Flush ==========
console.log('\n--- Flush ---');

if (await testAsync('flush resolves when no pending write', async () => {
  const filePath = path.join(tempDir, 'test4.ndjson');
  const logger = new NdjsonLogger(filePath);
  await logger.flush(); // Should not throw
  assert.ok(true);
})) passed++; else failed++;

if (await testAsync('flush waits for pending write to complete', async () => {
  const filePath = path.join(tempDir, 'test5.ndjson');
  const logger = new NdjsonLogger(filePath);
  logger.log({ data: 'test' });
  await logger.flush();
  const content = fs.readFileSync(filePath, 'utf8').trim();
  assert.strictEqual(JSON.parse(content).data, 'test');
})) passed++; else failed++;

// ========== Cleanup ==========
fs.rmSync(tempDir, { recursive: true, force: true });

// ========== Summary ==========
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
