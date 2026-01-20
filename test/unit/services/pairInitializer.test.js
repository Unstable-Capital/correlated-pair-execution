/**
 * Unit tests for pairInitializer.js utilities.
 *
 * Run with: node test/unit/services/pairInitializer.test.js
 */

import assert from 'assert';
import { formatStartTimestamp } from '../../../services/pairInitializer.js';

// Test helper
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

console.log('pairInitializer.js Tests\n');

let passed = 0;
let failed = 0;

// ========== formatStartTimestamp Tests ==========
console.log('--- formatStartTimestamp Tests ---');

if (test('formatStartTimestamp returns string', () => {
  const result = formatStartTimestamp();
  assert.strictEqual(typeof result, 'string');
})) passed++; else failed++;

if (test('formatStartTimestamp has correct length (15 chars)', () => {
  const result = formatStartTimestamp();
  // Format: YYYYMMDD_HHMMSS = 15 characters
  assert.strictEqual(result.length, 15);
})) passed++; else failed++;

if (test('formatStartTimestamp has underscore at position 8', () => {
  const result = formatStartTimestamp();
  assert.strictEqual(result[8], '_');
})) passed++; else failed++;

if (test('formatStartTimestamp formats known date correctly', () => {
  const testDate = new Date(2024, 0, 15, 9, 30, 45); // Jan 15, 2024, 09:30:45
  const result = formatStartTimestamp(testDate);
  assert.strictEqual(result, '20240115_093045');
})) passed++; else failed++;

if (test('formatStartTimestamp pads single-digit values', () => {
  const testDate = new Date(2024, 2, 5, 1, 2, 3); // Mar 5, 2024, 01:02:03
  const result = formatStartTimestamp(testDate);
  assert.strictEqual(result, '20240305_010203');
})) passed++; else failed++;

if (test('formatStartTimestamp handles month correctly (0-indexed)', () => {
  const december = new Date(2024, 11, 25, 12, 0, 0); // December 25, 2024
  const result = formatStartTimestamp(december);
  assert.strictEqual(result.slice(4, 6), '12');
})) passed++; else failed++;

if (test('formatStartTimestamp handles midnight', () => {
  const midnight = new Date(2024, 5, 1, 0, 0, 0); // June 1, 2024, 00:00:00
  const result = formatStartTimestamp(midnight);
  assert.strictEqual(result, '20240601_000000');
})) passed++; else failed++;

if (test('formatStartTimestamp handles end of day', () => {
  const endOfDay = new Date(2024, 5, 1, 23, 59, 59); // June 1, 2024, 23:59:59
  const result = formatStartTimestamp(endOfDay);
  assert.strictEqual(result, '20240601_235959');
})) passed++; else failed++;

if (test('formatStartTimestamp uses current date by default', () => {
  const before = new Date();
  const result = formatStartTimestamp();
  const after = new Date();

  // The result year should match current year
  const year = parseInt(result.slice(0, 4), 10);
  assert.strictEqual(year, before.getFullYear());
})) passed++; else failed++;

if (test('formatStartTimestamp result is sortable', () => {
  const earlier = new Date(2024, 0, 1, 0, 0, 0);
  const later = new Date(2024, 11, 31, 23, 59, 59);

  const resultEarlier = formatStartTimestamp(earlier);
  const resultLater = formatStartTimestamp(later);

  // Lexicographic comparison should work for sorting
  assert.ok(resultEarlier < resultLater, 'Earlier timestamp should sort before later');
})) passed++; else failed++;

if (test('formatStartTimestamp result contains only valid characters', () => {
  const result = formatStartTimestamp();
  // Should only contain digits and underscore
  assert.ok(/^[0-9_]+$/.test(result), 'Should only contain digits and underscore');
})) passed++; else failed++;

// ========== Summary ==========
console.log('\n--- Summary ---');
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);

if (failed > 0) {
  process.exitCode = 1;
}
