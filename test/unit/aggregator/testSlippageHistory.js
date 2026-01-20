import { SlippageHistoryManager } from '../../../aggregator/slippageHistory.js';
import { address } from '../../../config/addresses.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Test slippageHistory.js - EWMA-based historical slippage tracking
 *
 * USAGE:
 *   cd ./
 *   node test/unit/aggregator/testSlippageHistory.js
 */

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertApproxEqual(a, b, tolerance, message) {
  if (Math.abs(a - b) > tolerance) {
    throw new Error(`Assertion failed: ${message} (${a} vs ${b}, diff: ${Math.abs(a - b)})`);
  }
}

// Test file path (use a separate test history file)
const TEST_HISTORY_FILE = path.join(__dirname, '../../../aggregator/data/slippage-history-test.json');

function cleanupTestFile() {
  if (fs.existsSync(TEST_HISTORY_FILE)) {
    fs.unlinkSync(TEST_HISTORY_FILE);
  }
}

async function testInitialization() {
  console.log('\n=== Test: Initialization ===');

  cleanupTestFile();

  const manager = new SlippageHistoryManager(0.1, TEST_HISTORY_FILE);

  assert(manager.alpha === 0.1, 'Alpha should be 0.1');
  assert(manager.history.meta.totalSwaps === 0, 'Total swaps should be 0');
  assert(Object.keys(manager.history.adapters).length === 0, 'Should have no adapter data initially');

  console.log(`✅ Initialized with alpha=${manager.alpha}`);
  console.log(`✅ Total swaps: ${manager.history.meta.totalSwaps}`);
}

async function testRecordSuccessfulSwap() {
  console.log('\n=== Test: Record Successful Swap ===');

  cleanupTestFile();
  const manager = new SlippageHistoryManager(0.1, TEST_HISTORY_FILE);

  const swap1 = {
    protocol: 'kyberswap',
    chain: 'base',
    fromToken: address.base.weth,
    toToken: address.base.usdc,
    amountIn: '1000000000000000000',
    quotedOutput: '3087000000',
    actualOutput: '3082000000', // Slightly less to show slippage
    quotedSlippage: 0.3,
    success: true,
    gasUsed: '150000',
    txHash: '0xabcd1234',
    timestamp: Date.now()
  };

  manager.recordSwap(swap1);

  assert(manager.history.meta.totalSwaps === 1, 'Total swaps should be 1');
  assert(manager.history.adapters.kyberswap !== undefined, 'KyberSwap adapter should exist');
  assert(manager.history.adapters.kyberswap.totalSwaps === 1, 'KyberSwap should have 1 swap');
  assert(manager.history.adapters.kyberswap.successfulSwaps === 1, 'KyberSwap should have 1 success');
  assert(manager.history.adapters.kyberswap.failedSwaps === 0, 'KyberSwap should have 0 failures');

  // Check EWMA values
  // actualSlippage is calculated from quotedOutput/actualOutput: (3087000000-3082000000)/3087000000 ≈ 0.162%
  const ewma = manager.history.adapters.kyberswap.ewma;
  assertApproxEqual(ewma.quotedSlippage, 0.3, 0.001, 'EWMA quoted slippage should be 0.3');
  assertApproxEqual(ewma.actualSlippage, 0.16, 0.02, 'EWMA actual slippage should be ~0.16');
  assertApproxEqual(ewma.successRate, 1.0, 0.001, 'EWMA success rate should be 1.0');

  console.log(`✅ Recorded successful swap`);
  console.log(`   Total swaps: ${manager.history.meta.totalSwaps}`);
  console.log(`   Success rate: ${ewma.successRate}`);
  console.log(`   EWMA actual slippage: ${ewma.actualSlippage}%`);
}

async function testRecordFailedSwap() {
  console.log('\n=== Test: Record Failed Swap ===');

  cleanupTestFile();
  const manager = new SlippageHistoryManager(0.1, TEST_HISTORY_FILE);

  const swap1 = {
    protocol: 'paraswap',
    chain: 'base',
    fromToken: address.base.weth,
    toToken: address.base.usdc,
    amountIn: '1000000000000000000',
    quotedOutput: '3087000000',
    actualOutput: null,
    quotedSlippage: 0.3,
    success: false,
    gasUsed: '0',
    error: 'Slippage too tight',
    timestamp: Date.now()
  };

  manager.recordSwap(swap1);

  assert(manager.history.adapters.paraswap.failedSwaps === 1, 'ParaSwap should have 1 failure');
  assert(manager.history.adapters.paraswap.successfulSwaps === 0, 'ParaSwap should have 0 successes');

  // Success rate should be 0 on first failed swap
  const ewma = manager.history.adapters.paraswap.ewma;
  assertApproxEqual(ewma.successRate, 0.0, 0.001, 'EWMA success rate should be 0.0 after failed swap');

  console.log(`✅ Recorded failed swap`);
  console.log(`   Total swaps: ${manager.history.meta.totalSwaps}`);
  console.log(`   Failed swaps: ${manager.history.adapters.paraswap.failedSwaps}`);
  console.log(`   Success rate: ${ewma.successRate}`);
}

async function testEWMACalculation() {
  console.log('\n=== Test: EWMA Calculation ===');

  cleanupTestFile();
  const alpha = 0.1;
  const manager = new SlippageHistoryManager(alpha, TEST_HISTORY_FILE);

  // Helper to calculate actualOutput for a desired slippage %
  // slippage = (quoted - actual) / quoted * 100
  // actual = quoted * (1 - slippage/100)
  const quotedOutput = '3087000000';
  const calcActualOutput = (slippagePct) => String(Math.floor(3087000000 * (1 - slippagePct / 100)));

  // Record first swap: 0.3% actual slippage
  manager.recordSwap({
    protocol: 'odos',
    chain: 'base',
    fromToken: address.base.weth,
    toToken: address.base.usdc,
    amountIn: '1000000000000000000',
    quotedOutput,
    actualOutput: calcActualOutput(0.3), // 3077739000
    quotedSlippage: 0.3,
    success: true,
    gasUsed: '150000',
    timestamp: Date.now()
  });

  let ewma1 = manager.history.adapters.odos.ewma.actualSlippage;
  assertApproxEqual(ewma1, 0.3, 0.01, 'First EWMA should be ~0.3');
  console.log(`   After swap 1: EWMA = ${ewma1.toFixed(4)}%`);

  // Record second swap: 0.1% actual slippage
  // EWMA = alpha * new + (1-alpha) * old = 0.1 * 0.1 + 0.9 * ewma1
  manager.recordSwap({
    protocol: 'odos',
    chain: 'base',
    fromToken: address.base.weth,
    toToken: address.base.usdc,
    amountIn: '1000000000000000000',
    quotedOutput,
    actualOutput: calcActualOutput(0.1), // 3083913000
    quotedSlippage: 0.3,
    success: true,
    gasUsed: '150000',
    timestamp: Date.now()
  });

  let ewma2 = manager.history.adapters.odos.ewma.actualSlippage;
  const expected2 = alpha * 0.1 + (1 - alpha) * ewma1;
  assertApproxEqual(ewma2, expected2, 0.01, 'Second EWMA should be weighted average');
  console.log(`   After swap 2: EWMA = ${ewma2.toFixed(4)}% (expected ${expected2.toFixed(4)}%)`);

  // Record third swap: 0.2% actual slippage
  // EWMA = 0.1 * 0.2 + 0.9 * ewma2
  manager.recordSwap({
    protocol: 'odos',
    chain: 'base',
    fromToken: address.base.weth,
    toToken: address.base.usdc,
    amountIn: '1000000000000000000',
    quotedOutput,
    actualOutput: calcActualOutput(0.2), // 3080826000
    quotedSlippage: 0.3,
    success: true,
    gasUsed: '150000',
    timestamp: Date.now()
  });

  let ewma3 = manager.history.adapters.odos.ewma.actualSlippage;
  const expected3 = alpha * 0.2 + (1 - alpha) * ewma2;
  assertApproxEqual(ewma3, expected3, 0.01, 'Third EWMA should be weighted average');
  console.log(`   After swap 3: EWMA = ${ewma3.toFixed(4)}% (expected ${expected3.toFixed(4)}%)`);

  console.log(`✅ EWMA calculation is correct`);
}

async function testSuccessRateEWMA() {
  console.log('\n=== Test: Success Rate EWMA ===');

  cleanupTestFile();
  const alpha = 0.1;
  const manager = new SlippageHistoryManager(alpha, TEST_HISTORY_FILE);

  // 2 successes
  for (let i = 0; i < 2; i++) {
    manager.recordSwap({
      protocol: 'kyberswap',
      chain: 'base',
      fromToken: address.base.weth,
      toToken: address.base.usdc,
      amountIn: '1000000000000000000',
      quotedOutput: '3087000000',
      actualOutput: '3082000000',
      quotedSlippage: 0.3,
      success: true,
      gasUsed: '150000',
      timestamp: Date.now()
    });
  }

  let successRate1 = manager.history.adapters.kyberswap.ewma.successRate;
  assertApproxEqual(successRate1, 1.0, 0.001, 'Success rate after 2 successes should be 1.0');
  console.log(`   After 2 successes: ${(successRate1 * 100).toFixed(1)}%`);

  // 1 failure
  manager.recordSwap({
    protocol: 'kyberswap',
    chain: 'base',
    fromToken: address.base.weth,
    toToken: address.base.usdc,
    amountIn: '1000000000000000000',
    quotedOutput: '3087000000',
    actualOutput: null,
    quotedSlippage: 0.3,
    success: false,
    gasUsed: '0',
    error: 'Slippage too tight',
    timestamp: Date.now()
  });

  let successRate2 = manager.history.adapters.kyberswap.ewma.successRate;
  const expected = alpha * 0.0 + (1 - alpha) * 1.0;
  assertApproxEqual(successRate2, expected, 0.001, 'Success rate after 1 failure should decrease');
  console.log(`   After 1 failure: ${(successRate2 * 100).toFixed(1)}% (expected ${(expected * 100).toFixed(1)}%)`);

  // Verify raw counts
  const stats = manager.history.adapters.kyberswap;
  assert(stats.totalSwaps === 3, 'Total should be 3');
  assert(stats.successfulSwaps === 2, 'Successes should be 2');
  assert(stats.failedSwaps === 1, 'Failures should be 1');
  console.log(`   Raw stats: ${stats.successfulSwaps}/${stats.totalSwaps} = ${(stats.successfulSwaps / stats.totalSwaps * 100).toFixed(1)}%`);

  console.log(`✅ Success rate EWMA is correct`);
}

async function testGetHistoricalSlippage() {
  console.log('\n=== Test: getHistoricalSlippage ===');

  cleanupTestFile();
  const manager = new SlippageHistoryManager(0.1, TEST_HISTORY_FILE);

  // No history yet
  const slippage1 = manager.getHistoricalSlippage('kyberswap', 'base', address.base.weth, address.base.usdc);
  assert(slippage1 === null, 'Should return null when no history');
  console.log(`✅ Returns null when no history`);

  // Record 5 swaps (minimum for adapter-wide average fallback)
  for (let i = 0; i < 5; i++) {
    manager.recordSwap({
      protocol: 'kyberswap',
      chain: 'base',
      fromToken: address.base.weth,
      toToken: address.base.usdc,
      amountIn: '1000000000000000000',
      quotedOutput: '3087000000',
      actualOutput: '3082000000', // ~0.16% slippage
      quotedSlippage: 0.3,
      success: true,
      gasUsed: '150000',
      timestamp: Date.now() + i
    });
  }

  // Should return adapter-wide average (need 5+ swaps)
  const slippage2 = manager.getHistoricalSlippage('kyberswap', 'base', address.base.weth, address.base.usdc);
  assertApproxEqual(slippage2, 0.16, 0.02, 'Should return adapter-wide slippage');
  console.log(`✅ Returns adapter-wide slippage: ${slippage2}%`);

  // Different pair should fall back to adapter average
  const slippage3 = manager.getHistoricalSlippage('kyberswap', 'base', address.base.weth, address.base.wsteth);
  assertApproxEqual(slippage3, 0.16, 0.02, 'Should fall back to adapter average');
  console.log(`✅ Falls back to adapter average for unknown pair: ${slippage3}%`);
}

async function testGetSuccessRate() {
  console.log('\n=== Test: getSuccessRate ===');

  cleanupTestFile();
  const manager = new SlippageHistoryManager(0.1, TEST_HISTORY_FILE);

  // No history
  const rate1 = manager.getSuccessRate('odos');
  assert(rate1 === null, 'Should return null when no history');
  console.log(`✅ Returns null when no history`);

  // Record 3 swaps (minimum required for getSuccessRate)
  for (let i = 0; i < 3; i++) {
    manager.recordSwap({
      protocol: 'odos',
      chain: 'base',
      fromToken: address.base.weth,
      toToken: address.base.usdc,
      amountIn: '1000000000000000000',
      quotedOutput: '3087000000',
      actualOutput: '3082000000',
      quotedSlippage: 0.3,
      success: true,
      gasUsed: '150000',
      timestamp: Date.now() + i
    });
  }

  const rate2 = manager.getSuccessRate('odos');
  assertApproxEqual(rate2, 1.0, 0.001, 'Should return 1.0 after successful swaps');
  console.log(`✅ Returns success rate: ${(rate2 * 100).toFixed(1)}%`);
}

async function testPersistence() {
  console.log('\n=== Test: Persistence ===');

  cleanupTestFile();

  // Create manager and record swaps
  const manager1 = new SlippageHistoryManager(0.1, TEST_HISTORY_FILE);

  manager1.recordSwap({
    protocol: 'paraswap',
    chain: 'base',
    fromToken: address.base.weth,
    toToken: address.base.usdc,
    amountIn: '1000000000000000000',
    quotedOutput: '3087000000',
    actualOutput: '3082000000',
    quotedSlippage: 0.3,
        success: true,
    gasUsed: '150000',
    timestamp: Date.now()
  });

  const totalSwaps1 = manager1.history.meta.totalSwaps;
  const actualSlippage1 = manager1.history.adapters.paraswap.ewma.actualSlippage;

  assert(totalSwaps1 === 1, 'Should have 1 swap');
  console.log(`✅ First manager: ${totalSwaps1} swap(s), slippage ${actualSlippage1}%`);

  // Create new manager instance - should load from file
  const manager2 = new SlippageHistoryManager(0.1, TEST_HISTORY_FILE);

  const totalSwaps2 = manager2.history.meta.totalSwaps;
  const actualSlippage2 = manager2.history.adapters.paraswap.ewma.actualSlippage;

  assert(totalSwaps2 === 1, 'Should have loaded 1 swap from file');
  assertApproxEqual(actualSlippage2, actualSlippage1, 0.001, 'Slippage should match');
  console.log(`✅ Second manager loaded from file: ${totalSwaps2} swap(s), slippage ${actualSlippage2}%`);

  console.log(`✅ Persistence works correctly`);
}

async function testGetStats() {
  console.log('\n=== Test: getStats ===');

  cleanupTestFile();
  const manager = new SlippageHistoryManager(0.1, TEST_HISTORY_FILE);

  // Helper to calculate actualOutput for a desired slippage %
  const quotedOutput = '3087000000';
  const calcActualOutput = (slippagePct) => String(Math.floor(3087000000 * (1 - slippagePct / 100)));

  // Record multiple swaps for different adapters
  const swaps = [
    { protocol: 'kyberswap', slippagePct: 0.15, success: true },
    { protocol: 'kyberswap', slippagePct: 0.12, success: true },
    { protocol: 'kyberswap', slippagePct: null, success: false },
    { protocol: 'odos', slippagePct: 0.05, success: true },
    { protocol: 'odos', slippagePct: 0.08, success: true },
  ];

  for (const swap of swaps) {
    manager.recordSwap({
      protocol: swap.protocol,
      chain: 'base',
      fromToken: address.base.weth,
      toToken: address.base.usdc,
      amountIn: '1000000000000000000',
      quotedOutput,
      actualOutput: swap.success ? calcActualOutput(swap.slippagePct) : null,
      quotedSlippage: 0.3,
      success: swap.success,
      gasUsed: swap.success ? '150000' : '0',
      error: swap.success ? null : 'Failed',
      timestamp: Date.now()
    });
  }

  const stats = manager.getStats();

  assert(stats.total === 5, 'Total should be 5');
  assert(stats.adapters.kyberswap.swaps === 3, 'KyberSwap should have 3 swaps');
  assert(stats.adapters.kyberswap.successes === 2, 'KyberSwap should have 2 successes');
  assert(stats.adapters.kyberswap.failures === 1, 'KyberSwap should have 1 failure');
  assert(stats.adapters.odos.swaps === 2, 'Odos should have 2 swaps');
  assert(stats.adapters.odos.successes === 2, 'Odos should have 2 successes');

  console.log(`✅ Stats generated correctly:`);
  console.log(`   Total: ${stats.total} swaps`);
  console.log(`   KyberSwap: ${stats.adapters.kyberswap.swaps} swaps, ${stats.adapters.kyberswap.successRate} success rate`);
  console.log(`   Odos: ${stats.adapters.odos.swaps} swaps, ${stats.adapters.odos.successRate} success rate`);
}

async function testSwapStorage() {
  console.log('\n=== Test: Swap Storage ===');

  cleanupTestFile();
  const manager = new SlippageHistoryManager(0.1, TEST_HISTORY_FILE);

  // Record 15 swaps
  for (let i = 0; i < 15; i++) {
    manager.recordSwap({
      protocol: 'kyberswap',
      chain: 'base',
      fromToken: address.base.weth,
      toToken: address.base.usdc,
      amountIn: '1000000000000000000',
      quotedOutput: '3087000000',
      actualOutput: '3082000000',
      quotedSlippage: 0.3,
      success: true,
      gasUsed: '150000',
      timestamp: Date.now() + i // Different timestamps
    });
  }

  // v2.0.0 stores all swaps in history.swaps (no per-adapter limit)
  assert(manager.history.swaps.length === 15, 'All swaps should be stored');
  assert(manager.history.meta.totalSwaps === 15, 'Total swaps meta should be 15');
  assert(manager.history.adapters.kyberswap.totalSwaps === 15, 'Adapter should count 15 swaps');
  console.log(`✅ All ${manager.history.swaps.length} swaps stored correctly`);
}

async function main() {
  try {
    console.log('╔════════════════════════════════════════════════════════╗');
    console.log('║     Test Suite: Slippage History Manager (EWMA)       ║');
    console.log('╚════════════════════════════════════════════════════════╝');

    await testInitialization();
    await testRecordSuccessfulSwap();
    await testRecordFailedSwap();
    await testEWMACalculation();
    await testSuccessRateEWMA();
    await testGetHistoricalSlippage();
    await testGetSuccessRate();
    await testPersistence();
    await testGetStats();
    await testSwapStorage();

    // Cleanup test file
    cleanupTestFile();

    console.log('\n╔════════════════════════════════════════════════════════╗');
    console.log('║              ✅ ALL TESTS PASSED                       ║');
    console.log('╚════════════════════════════════════════════════════════╝\n');

  } catch (error) {
    // Cleanup test file on error
    cleanupTestFile();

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
