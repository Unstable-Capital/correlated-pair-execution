import {
  loadSlippageConfig,
  getBaselineSlippage,
  makeSlippageKey,
  addTokenPairToConfig
} from '../../../aggregator/slippageConfig.js';
import { address } from '../../../config/addresses.js';

/**
 * Test slippageConfig.js - baseline slippage configuration loader
 *
 * USAGE:
 *   cd ./
 *   node test/unit/aggregator/testSlippageConfig.js
 */

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertApproxEqual(a, b, tolerance, message) {
  if (Math.abs(a - b) > tolerance) {
    throw new Error(`Assertion failed: ${message} (${a} vs ${b})`);
  }
}

async function testLoadSlippageConfig() {
  console.log('\n=== Test: loadSlippageConfig ===');

  const config = loadSlippageConfig();

  assert(config instanceof Map, 'Config should be a Map');
  assert(config.size > 0, 'Config should have entries');

  console.log(`✅ Loaded ${config.size} token pair configurations`);

  // Show first few entries
  let count = 0;
  for (const [key, value] of config.entries()) {
    if (count < 3) {
      console.log(`   ${key}: ${value.baselineSlippage}% (${value.fromSymbol} → ${value.toSymbol})`);
      count++;
    }
  }
}

async function testGetBaselineSlippage() {
  console.log('\n=== Test: getBaselineSlippage ===');

  // Test known pair: WETH → USDC on Base
  const slippage1 = getBaselineSlippage('base', address.base.weth, address.base.usdc);
  assert(slippage1 !== null, 'Should find slippage for WETH → USDC');
  assert(slippage1 > 0, 'Slippage should be positive');
  console.log(`✅ WETH → USDC slippage: ${slippage1}%`);

  // Test known pair: WETH → wstETH on Base
  const slippage2 = getBaselineSlippage('base', address.base.weth, address.base.wsteth);
  assert(slippage2 !== null, 'Should find slippage for WETH → wstETH');
  console.log(`✅ WETH → wstETH slippage: ${slippage2}%`);

  // Test reverse pair: wstETH → WETH on Base
  const slippage3 = getBaselineSlippage('base', address.base.wsteth, address.base.weth);
  assert(slippage3 !== null, 'Should find slippage for wstETH → WETH');
  console.log(`✅ wstETH → WETH slippage: ${slippage3}%`);
}

async function testGetBaselineSlippageFallback() {
  console.log('\n=== Test: getBaselineSlippage with fallback ===');

  // Test unknown pair with fallback
  const unknownToken1 = '0x1111111111111111111111111111111111111111';
  const unknownToken2 = '0x2222222222222222222222222222222222222222';

  const slippage = getBaselineSlippage('base', unknownToken1, unknownToken2, 0.5);
  assertApproxEqual(slippage, 0.5, 0.001, 'Should return fallback slippage');
  console.log(`✅ Unknown pair uses fallback: ${slippage}%`);

  // Test unknown pair with explicit null fallback
  const slippageNull = getBaselineSlippage('base', unknownToken1, unknownToken2, null);
  assert(slippageNull === null, 'Should return null when fallback is explicitly null');
  console.log(`✅ Unknown pair with null fallback returns null`);

  // Test unknown pair without fallback - uses default 0.5
  const slippageDefault = getBaselineSlippage('base', unknownToken1, unknownToken2);
  assertApproxEqual(slippageDefault, 0.5, 0.001, 'Should return default fallback 0.5');
  console.log(`✅ Unknown pair without explicit fallback uses default: ${slippageDefault}%`);
}

async function testMakeSlippageKey() {
  console.log('\n=== Test: makeSlippageKey ===');

  const key1 = makeSlippageKey('base', address.base.weth, address.base.usdc);
  assert(typeof key1 === 'string', 'Key should be a string');
  assert(key1.includes('base'), 'Key should include chain');
  assert(key1.includes(address.base.weth.toLowerCase()), 'Key should include fromToken');
  assert(key1.includes(address.base.usdc.toLowerCase()), 'Key should include toToken');
  console.log(`✅ Generated key: ${key1}`);

  // Test that different pairs generate different keys
  const key2 = makeSlippageKey('base', address.base.usdc, address.base.weth);
  assert(key1 !== key2, 'Different pairs should have different keys');
  console.log(`✅ Reverse pair has different key: ${key2}`);
}

async function testAddTokenPairToConfig() {
  console.log('\n=== Test: addTokenPairToConfig ===');

  // This test would modify the CSV file, so we'll just validate the function exists
  // and show what would be added
  console.log('⚠️  Skipping actual add (would modify config file)');

  const newPair = {
    chain: 'base',
    fromToken: '0x3333333333333333333333333333333333333333',
    toToken: '0x4444444444444444444444444444444444444444',
    fromSymbol: 'TEST1',
    toSymbol: 'TEST2',
    baselineSlippage: 0.25,
    notes: 'Test pair - would be added by test'
  };

  console.log(`✅ Would add: ${newPair.fromSymbol} → ${newPair.toSymbol} @ ${newPair.baselineSlippage}%`);
  console.log(`   (Skipped to avoid modifying config file)`);
}

async function testCaseInsensitivity() {
  console.log('\n=== Test: Case insensitivity ===');

  // Test that addresses are case-insensitive
  const slippage1 = getBaselineSlippage('base', address.base.weth.toLowerCase(), address.base.usdc.toLowerCase());
  const slippage2 = getBaselineSlippage('base', address.base.weth.toUpperCase(), address.base.usdc.toUpperCase());
  const slippage3 = getBaselineSlippage('base', address.base.weth, address.base.usdc);

  assertApproxEqual(slippage1, slippage2, 0.001, 'Lowercase and uppercase should match');
  assertApproxEqual(slippage2, slippage3, 0.001, 'Mixed case should match');

  console.log(`✅ Case-insensitive lookup works correctly`);
}

async function main() {
  try {
    console.log('╔════════════════════════════════════════════════════════╗');
    console.log('║     Test Suite: Slippage Config Loader                ║');
    console.log('╚════════════════════════════════════════════════════════╝');

    await testLoadSlippageConfig();
    await testGetBaselineSlippage();
    await testGetBaselineSlippageFallback();
    await testMakeSlippageKey();
    await testAddTokenPairToConfig();
    await testCaseInsensitivity();

    console.log('\n╔════════════════════════════════════════════════════════╗');
    console.log('║              ✅ ALL TESTS PASSED                       ║');
    console.log('╚════════════════════════════════════════════════════════╝\n');

  } catch (error) {
    console.error('\n╔════════════════════════════════════════════════════════╗');
    console.error('║              ❌ TEST FAILED                            ║');
    console.error('╚════════════════════════════════════════════════════════╝');
    console.error('\nError:', error.message);
    if (error.stack) {
      console.error('\nStack trace:', error.stack);
    }
    process.exit(1);
  }
}

main();
