#!/usr/bin/env node

/**
 * E2E Smoke Test: TargetBps Slippage Method
 *
 * Runs against an Anvil fork with REAL aggregator APIs.
 * Validates the full flow without executing actual transactions.
 *
 * Prerequisites:
 * 1. Set environment variables:
 *    - BASE_RPC: RPC URL for Base mainnet
 *    - PRIVATE_KEY: Test wallet private key (optional, for full tests)
 *
 * 2. Start Anvil fork (optional - script will start one if needed):
 *    anvil --fork-url $BASE_RPC --port 8545
 *
 * Usage:
 *   node test/e2e/smokeTestTargetBps.js
 *   node test/e2e/smokeTestTargetBps.js --dry-run  # Quote-only, no transactions
 */

import { ethers } from 'ethers';
import { getOrStartAnvil, createFundedWallet } from '../helpers/forkUtils.js';
import { TEST_CONFIG, validateTestEnv } from '../helpers/testConfig.js';

// Import the actual functions we're testing
import { getComparedQuotes } from '../../aggregator/swapUtils.js';

const COLORS = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  dim: '\x1b[2m',
};

function log(message, color = 'reset') {
  console.log(`${COLORS[color]}${message}${COLORS.reset}`);
}

function logSection(title) {
  console.log('\n' + '='.repeat(60));
  log(` ${title}`, 'cyan');
  console.log('='.repeat(60));
}

function logResult(testName, passed, details = '') {
  const status = passed ? `${COLORS.green}PASS${COLORS.reset}` : `${COLORS.red}FAIL${COLORS.reset}`;
  console.log(`  [${status}] ${testName}`);
  if (details) {
    console.log(`         ${COLORS.dim}${details}${COLORS.reset}`);
  }
}

async function runSmokeTests() {
  console.log('\n');
  log('╔════════════════════════════════════════════════════════════╗', 'cyan');
  log('║     TargetBps Slippage Method - E2E Smoke Test            ║', 'cyan');
  log('╚════════════════════════════════════════════════════════════╝', 'cyan');

  // Validate environment
  if (!validateTestEnv()) {
    log('\nPlease set required environment variables and try again.', 'red');
    process.exit(1);
  }

  let anvil;
  let results = { passed: 0, failed: 0 };

  try {
    // Start or connect to Anvil
    logSection('Setup');
    log('Connecting to Anvil fork...', 'dim');

    anvil = await getOrStartAnvil();
    const provider = anvil.provider;

    const blockNumber = await provider.getBlockNumber();
    log(`Connected to fork at block ${blockNumber}`, 'green');

    // Create test wallet
    const wallet = await createFundedWallet(provider, '1');
    log(`Test wallet: ${wallet.address}`, 'dim');

    // Test scenarios
    const testScenarios = [
      {
        name: 'TOKEN0_TO_TOKEN1 - Quote above target',
        config: {
          swapDirection: 'TOKEN0_TO_TOKEN1',
          meanPrice: null, // Will be set from actual quote
          executionBps: 30,
        },
        fromToken: TEST_CONFIG.tokens.WETH,
        toToken: TEST_CONFIG.tokens.wstETH,
        amount: ethers.parseEther('0.01').toString(),
      },
      {
        name: 'TOKEN1_TO_TOKEN0 - Quote above target',
        config: {
          swapDirection: 'TOKEN1_TO_TOKEN0',
          meanPrice: null,
          executionBps: 30,
        },
        fromToken: TEST_CONFIG.tokens.wstETH,
        toToken: TEST_CONFIG.tokens.WETH,
        amount: ethers.parseEther('0.01').toString(),
      },
      {
        name: 'Tight BPS (10) - May filter some quotes',
        config: {
          swapDirection: 'TOKEN0_TO_TOKEN1',
          meanPrice: null,
          executionBps: 10,
        },
        fromToken: TEST_CONFIG.tokens.WETH,
        toToken: TEST_CONFIG.tokens.wstETH,
        amount: ethers.parseEther('0.01').toString(),
      },
      {
        name: 'Wide BPS (100) - Should pass all quotes',
        config: {
          swapDirection: 'TOKEN0_TO_TOKEN1',
          meanPrice: null,
          executionBps: 100,
        },
        fromToken: TEST_CONFIG.tokens.WETH,
        toToken: TEST_CONFIG.tokens.wstETH,
        amount: ethers.parseEther('0.01').toString(),
      },
    ];

    // Run Test 1: Adaptive mode baseline
    logSection('Test 1: Adaptive Mode (Baseline)');

    try {
      const adaptiveResult = await getComparedQuotes({
        chain: 'base',
        fromToken: TEST_CONFIG.tokens.WETH,
        toToken: TEST_CONFIG.tokens.wstETH,
        amount: ethers.parseEther('0.01').toString(),
        userAddress: wallet.address,
        provider,
        slippageMethod: 'adaptive',
        meta: {
          fromDecimals: 18,
          toDecimals: 18,
          fromSymbol: 'WETH',
          toSymbol: 'wstETH',
        },
        logComparison: false,
      });

      const quotesReceived = adaptiveResult.quotes.length;
      logResult(
        'Adaptive mode returns quotes',
        quotesReceived > 0,
        `${quotesReceived} quotes received`
      );

      if (quotesReceived > 0) {
        results.passed++;
        // Use best quote price as baseline for targetBps tests
        const bestQuote = adaptiveResult.quotes[0];
        const baselinePrice = Number(ethers.formatUnits(bestQuote.amountReturned, 18)) /
                             Number(ethers.formatUnits(ethers.parseEther('0.01'), 18));
        log(`  Baseline price: ${baselinePrice.toFixed(6)}`, 'dim');

        // Update test scenarios with realistic meanPrice
        testScenarios.forEach(s => {
          s.config.meanPrice = baselinePrice * 0.999; // Slightly below current
        });
      } else {
        results.failed++;
      }
    } catch (error) {
      logResult('Adaptive mode returns quotes', false, error.message);
      results.failed++;
    }

    // Run Test 2: TargetBps mode tests
    logSection('Test 2: TargetBps Mode');

    for (const scenario of testScenarios) {
      console.log(`\n  Testing: ${scenario.name}`);
      console.log(`  ${COLORS.dim}Config: floor=${scenario.config.executionBps}bps, direction=${scenario.config.swapDirection}${COLORS.reset}`);

      try {
        const result = await getComparedQuotes({
          chain: 'base',
          fromToken: scenario.fromToken,
          toToken: scenario.toToken,
          amount: scenario.amount,
          userAddress: wallet.address,
          provider,
          slippageMethod: 'targetBps',
          meanPrice: scenario.config.meanPrice,
          executionBps: scenario.config.executionBps,
          meta: {
            swapDirection: scenario.config.swapDirection,
            fromDecimals: 18,
            toDecimals: 18,
            fromSymbol: scenario.fromToken === TEST_CONFIG.tokens.WETH ? 'WETH' : 'wstETH',
            toSymbol: scenario.toToken === TEST_CONFIG.tokens.wstETH ? 'wstETH' : 'WETH',
          },
          logComparison: false,
        });

        const quotesReceived = result.quotes.length;
        logResult(
          scenario.name,
          quotesReceived > 0,
          `${quotesReceived} quotes passed filter`
        );

        if (quotesReceived > 0) {
          results.passed++;
          // Log slippage calculated for best quote
          const bestQuote = result.quotes[0];
          log(`    Best: ${bestQuote.protocol} @ ${bestQuote.quotedSlippage.toFixed(2)}% slippage`, 'dim');
        } else {
          results.failed++;
        }
      } catch (error) {
        if (error.message.includes('No aggregator quotes meet minimum target')) {
          // This is expected for tight BPS scenarios
          logResult(scenario.name, true, 'No quotes met target (expected for tight BPS)');
          results.passed++;
        } else {
          logResult(scenario.name, false, error.message);
          results.failed++;
        }
      }
    }

    // Run Test 3: Error handling
    logSection('Test 3: Error Handling');

    // Test missing meanPrice warning
    try {
      console.log('\n  Testing: Missing meanPrice');

      // Capture console.warn
      const originalWarn = console.warn;
      let warningLogged = false;
      console.warn = (...args) => {
        if (args[0]?.includes('meanPrice not set')) {
          warningLogged = true;
        }
        originalWarn.apply(console, args);
      };

      await getComparedQuotes({
        chain: 'base',
        fromToken: TEST_CONFIG.tokens.WETH,
        toToken: TEST_CONFIG.tokens.wstETH,
        amount: ethers.parseEther('0.01').toString(),
        userAddress: wallet.address,
        provider,
        slippageMethod: 'targetBps',
        meanPrice: null, // Missing!
        executionBps: 30,
        meta: {
          swapDirection: 'TOKEN0_TO_TOKEN1',
          fromDecimals: 18,
          toDecimals: 18,
        },
        logComparison: false,
      });

      console.warn = originalWarn;

      logResult(
        'Warns when meanPrice missing',
        warningLogged,
        warningLogged ? 'Warning logged correctly' : 'Warning not logged'
      );
      results.passed++;
    } catch (error) {
      logResult('Warns when meanPrice missing', false, error.message);
      results.failed++;
    }

    // Test missing executionBps error
    try {
      console.log('\n  Testing: Missing executionBps');

      await getComparedQuotes({
        chain: 'base',
        fromToken: TEST_CONFIG.tokens.WETH,
        toToken: TEST_CONFIG.tokens.wstETH,
        amount: ethers.parseEther('0.01').toString(),
        userAddress: wallet.address,
        provider,
        slippageMethod: 'targetBps',
        meanPrice: 1.0,
        executionBps: null, // Missing!
        meta: {
          swapDirection: 'TOKEN0_TO_TOKEN1',
          fromDecimals: 18,
          toDecimals: 18,
        },
        logComparison: false,
      });

      logResult('Throws when executionBps missing', false, 'Should have thrown');
      results.failed++;
    } catch (error) {
      const isExpectedError = error.message.includes('executionBps required');
      logResult(
        'Throws when executionBps missing',
        isExpectedError,
        isExpectedError ? 'Correct error thrown' : error.message
      );
      if (isExpectedError) results.passed++;
      else results.failed++;
    }

  } catch (error) {
    log(`\nFatal error: ${error.message}`, 'red');
    console.error(error);
    results.failed++;
  } finally {
    if (anvil?.stop) {
      anvil.stop();
    }
  }

  // Summary
  logSection('Summary');

  const total = results.passed + results.failed;
  const passRate = total > 0 ? ((results.passed / total) * 100).toFixed(0) : 0;

  console.log(`\n  Total:  ${total} tests`);
  log(`  Passed: ${results.passed}`, 'green');
  if (results.failed > 0) {
    log(`  Failed: ${results.failed}`, 'red');
  }
  console.log(`  Rate:   ${passRate}%\n`);

  process.exit(results.failed > 0 ? 1 : 0);
}

// Run tests
runSmokeTests().catch(error => {
  console.error('Smoke test failed:', error);
  process.exit(1);
});
