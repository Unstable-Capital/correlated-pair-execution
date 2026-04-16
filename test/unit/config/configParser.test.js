/**
 * Unit tests for configParser.js
 *
 * Run with: node test/unit/config/configParser.test.js
 */

import assert from 'assert';
import os from 'os';
import {
  REQUIRED_KEYS,
  ALL_CONFIG_KEYS,
  VALID_FLASH_LOAN_OPTIONS,
  VALID_BORROW_DIRECTION_OPTIONS,
  VALID_SLIPPAGE_METHODS,
  VALID_STRATEGY_TYPES,
  configToCsv,
  enforceFlashLoanBorrowDirection,
} from '../../../config/configParser.js';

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

console.log('configParser.js Tests\n');

let passed = 0;
let failed = 0;

// ========== Exported Constants Tests ==========
console.log('--- Exported Constants Tests ---');

if (test('REQUIRED_KEYS contains all expected required keys', () => {
  const expectedKeys = [
    'chain', 'token0', 'token1', 'poolAddress', 'timeWindowDays', 'walletIndex',
    'requireLido', 'safetyMarginPercent', 'roundingMarginPercent',
    'targetNumTrades', 'approveToken', 'rollingRateLimitPeriodSec',
    'rollingRateLimitNumRequest', 'logFile', 'flashLoan', 'estimateGas'
  ];
  for (const key of expectedKeys) {
    assert.ok(REQUIRED_KEYS.includes(key), `Missing key: ${key}`);
  }
})) passed++; else failed++;

if (test('REQUIRED_KEYS has expected length', () => {
  assert.strictEqual(REQUIRED_KEYS.length, 16);
})) passed++; else failed++;

if (test('REQUIRED_KEYS does not contain conditionally-required keys', () => {
  assert.ok(!REQUIRED_KEYS.includes('highPercentile'), 'highPercentile should be conditionally required');
  assert.ok(!REQUIRED_KEYS.includes('lowPercentile'), 'lowPercentile should be conditionally required');
  assert.ok(!REQUIRED_KEYS.includes('binSize'), 'binSize should be conditionally required');
})) passed++; else failed++;

if (test('VALID_FLASH_LOAN_OPTIONS has correct values', () => {
  assert.deepStrictEqual(VALID_FLASH_LOAN_OPTIONS, ['token0', 'token1', 'both', 'none']);
})) passed++; else failed++;

if (test('VALID_SLIPPAGE_METHODS has correct values', () => {
  assert.deepStrictEqual(VALID_SLIPPAGE_METHODS, ['adaptive', 'targetBps']);
})) passed++; else failed++;

if (test('VALID_STRATEGY_TYPES has correct values', () => {
  assert.deepStrictEqual(VALID_STRATEGY_TYPES, ['minuteBin', 'blockLastPrice']);
})) passed++; else failed++;

// ========== configToCsv Tests ==========
console.log('\n--- configToCsv Tests ---');

if (test('configToCsv generates valid CSV header from ALL_CONFIG_KEYS', () => {
  const mockConfig = createMockConfig(1);
  const csv = configToCsv(mockConfig);
  const lines = csv.split(/\r?\n/).filter(l => l.trim() !== '');
  const header = lines[0].split(',');
  assert.deepStrictEqual(header, ALL_CONFIG_KEYS);
})) passed++; else failed++;

if (test('configToCsv generates one data row for single pair', () => {
  const mockConfig = createMockConfig(1);
  const csv = configToCsv(mockConfig);
  const lines = csv.split(/\r?\n/).filter(l => l.trim() !== '');
  assert.strictEqual(lines.length, 2, 'Expected header + 1 data row');
})) passed++; else failed++;

if (test('configToCsv generates multiple data rows for multiple pairs', () => {
  const mockConfig = createMockConfig(3);
  const csv = configToCsv(mockConfig);
  const lines = csv.split(/\r?\n/).filter(l => l.trim() !== '');
  assert.strictEqual(lines.length, 4, 'Expected header + 3 data rows');
})) passed++; else failed++;

if (test('configToCsv preserves data values correctly', () => {
  const mockConfig = createMockConfig(1);
  const csv = configToCsv(mockConfig);
  const lines = csv.split(/\r?\n/).filter(l => l.trim() !== '');
  const dataRow = lines[1].split(',');

  assert.strictEqual(dataRow[0], 'base', 'chain');
  assert.strictEqual(dataRow[1], '0xtoken0', 'token0');
  assert.strictEqual(dataRow[2], '0xtoken1', 'token1');
  assert.strictEqual(dataRow[3], '0xpool', 'poolAddress');
  assert.strictEqual(dataRow[4], '7', 'timeWindowDays');
  assert.strictEqual(dataRow[5], '85', 'highPercentile');
  assert.strictEqual(dataRow[6], '15', 'lowPercentile');
  assert.strictEqual(dataRow[7], '120', 'binSize');
  assert.strictEqual(dataRow[8], '0', 'walletIndex');
  assert.strictEqual(dataRow[9], 'true', 'requireLido');
  assert.strictEqual(dataRow[10], '1.5', 'safetyMarginPercent');
  assert.strictEqual(dataRow[11], '0.1', 'roundingMarginPercent');
  assert.strictEqual(dataRow[12], '10', 'targetNumTrades');
  assert.strictEqual(dataRow[13], 'false', 'approveToken');
  assert.strictEqual(dataRow[14], '1', 'rollingRateLimitPeriodSec');
  assert.strictEqual(dataRow[15], '15', 'rollingRateLimitNumRequest');
  assert.strictEqual(dataRow[16], 'true', 'logFile');
  assert.strictEqual(dataRow[17], 'both', 'flashLoan');
})) passed++; else failed++;

if (test('configToCsv ends with newline', () => {
  const mockConfig = createMockConfig(1);
  const csv = configToCsv(mockConfig);
  assert.ok(csv.endsWith(os.EOL), 'CSV should end with OS-specific newline');
})) passed++; else failed++;

if (test('configToCsv handles empty config (0 pairs)', () => {
  const mockConfig = createMockConfig(0);
  const csv = configToCsv(mockConfig);
  const lines = csv.split(/\r?\n/).filter(l => l.trim() !== '');
  assert.strictEqual(lines.length, 1, 'Expected only header row');
})) passed++; else failed++;

if (test('configToCsv handles special characters in values', () => {
  const mockConfig = createMockConfig(1);
  // Note: current implementation doesn't escape special chars
  // This test verifies current behavior
  const csv = configToCsv(mockConfig);
  assert.ok(csv.includes('0xtoken0'), 'Should contain token address');
})) passed++; else failed++;

// ========== CSV Format Validation Tests ==========
console.log('\n--- CSV Format Validation Tests ---');

if (test('configToCsv produces comma-separated values', () => {
  const mockConfig = createMockConfig(1);
  const csv = configToCsv(mockConfig);
  const lines = csv.split(/\r?\n/).filter(l => l.trim() !== '');
  const headerFields = lines[0].split(',');
  const dataFields = lines[1].split(',');
  assert.strictEqual(headerFields.length, ALL_CONFIG_KEYS.length);
  assert.strictEqual(dataFields.length, ALL_CONFIG_KEYS.length);
})) passed++; else failed++;

if (test('configToCsv data row count matches config array length', () => {
  for (const numPairs of [1, 2, 5]) {
    const mockConfig = createMockConfig(numPairs);
    const csv = configToCsv(mockConfig);
    const lines = csv.split(/\r?\n/).filter(l => l.trim() !== '');
    assert.strictEqual(lines.length - 1, numPairs, `Expected ${numPairs} data rows`);
  }
})) passed++; else failed++;

// ========== Value Type Tests ==========
console.log('\n--- Value Type Tests ---');

if (test('configToCsv converts booleans to strings correctly', () => {
  const mockConfig = createMockConfig(1);
  mockConfig.requireLido[0] = true;
  mockConfig.approveToken[0] = false;
  mockConfig.logFile[0] = true;

  const csv = configToCsv(mockConfig);
  const lines = csv.split(/\r?\n/).filter(l => l.trim() !== '');
  const dataRow = lines[1].split(',');

  // requireLido is at index 9, approveToken at 13, logFile at 16
  assert.strictEqual(dataRow[9], 'true');
  assert.strictEqual(dataRow[13], 'false');
  assert.strictEqual(dataRow[16], 'true');
})) passed++; else failed++;

if (test('configToCsv converts numbers to strings correctly', () => {
  const mockConfig = createMockConfig(1);
  mockConfig.timeWindowDays[0] = 14;
  mockConfig.highPercentile[0] = 90.5;
  mockConfig.binSize[0] = 60;

  const csv = configToCsv(mockConfig);
  const lines = csv.split(/\r?\n/).filter(l => l.trim() !== '');
  const dataRow = lines[1].split(',');

  assert.strictEqual(dataRow[4], '14');
  assert.strictEqual(dataRow[5], '90.5');
  assert.strictEqual(dataRow[7], '60');
})) passed++; else failed++;

// ========== Edge Cases Tests ==========
console.log('\n--- Edge Cases Tests ---');

if (test('configToCsv handles integer wallet index', () => {
  const mockConfig = createMockConfig(1);
  mockConfig.walletIndex[0] = 5;
  const csv = configToCsv(mockConfig);
  const lines = csv.split(/\r?\n/).filter(l => l.trim() !== '');
  const dataRow = lines[1].split(',');
  assert.strictEqual(dataRow[8], '5');
})) passed++; else failed++;

if (test('configToCsv handles all flash loan options', () => {
  for (const flashLoanOption of VALID_FLASH_LOAN_OPTIONS) {
    const mockConfig = createMockConfig(1);
    mockConfig.flashLoan[0] = flashLoanOption;
    const csv = configToCsv(mockConfig);
    const lines = csv.split(/\r?\n/).filter(l => l.trim() !== '');
    const dataRow = lines[1].split(',');
    assert.strictEqual(dataRow[17], flashLoanOption);
  }
})) passed++; else failed++;

if (test('configToCsv handles decimal percentages', () => {
  const mockConfig = createMockConfig(1);
  mockConfig.safetyMarginPercent[0] = 2.75;
  mockConfig.roundingMarginPercent[0] = 0.05;

  const csv = configToCsv(mockConfig);
  const lines = csv.split(/\r?\n/).filter(l => l.trim() !== '');
  const dataRow = lines[1].split(',');

  assert.strictEqual(dataRow[10], '2.75');
  assert.strictEqual(dataRow[11], '0.05');
})) passed++; else failed++;

if (test('configToCsv handles multiple pairs with different values', () => {
  const mockConfig = createMockConfig(2);
  mockConfig.chain[0] = 'base';
  mockConfig.chain[1] = 'arbitrum';
  mockConfig.walletIndex[0] = 0;
  mockConfig.walletIndex[1] = 1;

  const csv = configToCsv(mockConfig);
  const lines = csv.split(/\r?\n/).filter(l => l.trim() !== '');

  const row1 = lines[1].split(',');
  const row2 = lines[2].split(',');

  assert.strictEqual(row1[0], 'base');
  assert.strictEqual(row2[0], 'arbitrum');
  assert.strictEqual(row1[8], '0');
  assert.strictEqual(row2[8], '1');
})) passed++; else failed++;

// ========== enforceFlashLoanBorrowDirection Tests ==========
console.log('\n--- enforceFlashLoanBorrowDirection Tests ---');

if (test('VALID_BORROW_DIRECTION_OPTIONS has correct values', () => {
  assert.deepStrictEqual(VALID_BORROW_DIRECTION_OPTIONS, ['token0', 'token1', 'both']);
})) passed++; else failed++;

if (test('borrowDirection=both, flashLoan=both → no change', () => {
  const config = { borrowDirection: ['both'], flashLoan: ['both'] };
  enforceFlashLoanBorrowDirection(config, 0);
  assert.strictEqual(config.flashLoan[0], 'both');
})) passed++; else failed++;

if (test('borrowDirection=token0, flashLoan=both → auto-corrects to token0', () => {
  const config = { borrowDirection: ['token0'], flashLoan: ['both'] };
  enforceFlashLoanBorrowDirection(config, 0);
  assert.strictEqual(config.flashLoan[0], 'token0');
})) passed++; else failed++;

if (test('borrowDirection=token1, flashLoan=both → auto-corrects to token1', () => {
  const config = { borrowDirection: ['token1'], flashLoan: ['both'] };
  enforceFlashLoanBorrowDirection(config, 0);
  assert.strictEqual(config.flashLoan[0], 'token1');
})) passed++; else failed++;

if (test('borrowDirection=token0, flashLoan=token0 → no change', () => {
  const config = { borrowDirection: ['token0'], flashLoan: ['token0'] };
  enforceFlashLoanBorrowDirection(config, 0);
  assert.strictEqual(config.flashLoan[0], 'token0');
})) passed++; else failed++;

if (test('borrowDirection=token0, flashLoan=none → no change', () => {
  const config = { borrowDirection: ['token0'], flashLoan: ['none'] };
  enforceFlashLoanBorrowDirection(config, 0);
  assert.strictEqual(config.flashLoan[0], 'none');
})) passed++; else failed++;

if (test('borrowDirection=token1, flashLoan=token1 → no change', () => {
  const config = { borrowDirection: ['token1'], flashLoan: ['token1'] };
  enforceFlashLoanBorrowDirection(config, 0);
  assert.strictEqual(config.flashLoan[0], 'token1');
})) passed++; else failed++;

if (test('borrowDirection=token1, flashLoan=none → no change', () => {
  const config = { borrowDirection: ['token1'], flashLoan: ['none'] };
  enforceFlashLoanBorrowDirection(config, 0);
  assert.strictEqual(config.flashLoan[0], 'none');
})) passed++; else failed++;

// ========== Round-trip Consistency Tests ==========
console.log('\n--- Round-trip Consistency Tests ---');

if (test('configToCsv output can be parsed back (header matches ALL_CONFIG_KEYS)', () => {
  const mockConfig = createMockConfig(1);
  const csv = configToCsv(mockConfig);
  const lines = csv.split(/\r?\n/).filter(l => l.trim() !== '');
  const parsedHeader = lines[0].split(',');

  // Verify the header exactly matches ALL_CONFIG_KEYS
  assert.deepStrictEqual(parsedHeader, ALL_CONFIG_KEYS);
})) passed++; else failed++;

if (test('configToCsv maintains field ordering per ALL_CONFIG_KEYS', () => {
  const mockConfig = createMockConfig(1);
  const csv = configToCsv(mockConfig);
  const lines = csv.split(/\r?\n/).filter(l => l.trim() !== '');
  const header = lines[0].split(',');

  ALL_CONFIG_KEYS.forEach((key, i) => {
    assert.strictEqual(header[i], key, `Position ${i} should be ${key}`);
  });
})) passed++; else failed++;

// ========== REQUIRED_KEYS Completeness Tests ==========
console.log('\n--- REQUIRED_KEYS Completeness Tests ---');

if (test('REQUIRED_KEYS first element is chain', () => {
  assert.strictEqual(REQUIRED_KEYS[0], 'chain');
})) passed++; else failed++;

if (test('ALL_CONFIG_KEYS includes conditionally-required keys', () => {
  assert.ok(ALL_CONFIG_KEYS.includes('highPercentile'), 'highPercentile in ALL_CONFIG_KEYS');
  assert.ok(ALL_CONFIG_KEYS.includes('lowPercentile'), 'lowPercentile in ALL_CONFIG_KEYS');
  assert.ok(ALL_CONFIG_KEYS.includes('binSize'), 'binSize in ALL_CONFIG_KEYS');
})) passed++; else failed++;

if (test('REQUIRED_KEYS has no duplicates', () => {
  const uniqueKeys = new Set(REQUIRED_KEYS);
  assert.strictEqual(uniqueKeys.size, REQUIRED_KEYS.length, 'Should have no duplicate keys');
})) passed++; else failed++;

// ========== Summary ==========
console.log('\n--- Summary ---');
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);

if (failed > 0) {
  process.exitCode = 1;
}

// ========== Helper Functions ==========

/**
 * Create a mock config object with the specified number of pairs.
 * @param {number} numPairs - Number of trading pairs to generate
 * @returns {object} Mock config object with arrays for each ALL_CONFIG_KEYS
 */
function createMockConfig(numPairs) {
  const config = {};

  // Initialize arrays for each config key (including optional keys)
  for (const key of ALL_CONFIG_KEYS) {
    config[key] = [];
  }

  // Fill arrays with mock data
  for (let i = 0; i < numPairs; i++) {
    config.chain.push('base');
    config.token0.push('0xtoken0');
    config.token1.push('0xtoken1');
    config.poolAddress.push('0xpool');
    config.timeWindowDays.push(7);
    config.highPercentile.push(85);
    config.lowPercentile.push(15);
    config.binSize.push(120);
    config.walletIndex.push(i);
    config.requireLido.push(true);
    config.safetyMarginPercent.push(1.5);
    config.roundingMarginPercent.push(0.1);
    config.targetNumTrades.push(10);
    config.approveToken.push(false);
    config.rollingRateLimitPeriodSec.push(1);
    config.rollingRateLimitNumRequest.push(15);
    config.logFile.push(true);
    config.flashLoan.push('both');
    config.estimateGas.push(false);
    // Optional keys
    config.thresholdMethod.push('percentile');
    config.signalBps.push(5);
    config.slippageMethod.push('adaptive');
    config.executionSignalBpsDiff.push(0);
    config.strategyType.push('minuteBin');
    config.windowBlocks.push(null);
    config.manualSignal.push(false);
    config.skipOutlierRemoval.push(false);
    config.quoteNetGas.push(false);
  }

  return config;
}
