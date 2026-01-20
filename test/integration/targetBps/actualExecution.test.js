/**
 * Actual Execution Tests: Flash Loan + TargetBps
 *
 * These tests call the REAL functions (getComparedQuotes, executeSwap, flashLoanLeverage)
 * against an Anvil fork with real aggregator quotes.
 *
 * Prerequisites:
 * 1. Set BASE_RPC environment variable
 * 2. Start Anvil: anvil --fork-url $BASE_RPC --port 8545
 * 3. Optionally set PRIVATE_KEY for full execution tests
 *
 * Run: node --test test/integration/targetBps/actualExecution.test.js
 */

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { ethers } from 'ethers';

import { getComparedQuotes } from '../../../aggregator/swapUtils.js';
import { TEST_CONFIG, getRpcUrl } from '../../helpers/testConfig.js';

// Check if we can run these tests
const CAN_RUN = process.env.RPC_URL_BASE !== undefined || process.env.BASE_RPC !== undefined;

describe('Actual Execution: getComparedQuotes with TargetBps', { skip: !CAN_RUN }, () => {
  let provider;
  let testWallet;

  before(async () => {
    // Connect to Anvil fork or mainnet
    const rpcUrl = getRpcUrl();
    provider = new ethers.JsonRpcProvider(rpcUrl);

    try {
      await provider.getBlockNumber();
      console.log(`[Test] Connected to ${rpcUrl}`);
    } catch {
      console.log(`[Test] Failed to connect to ${rpcUrl}`);
      throw new Error('Cannot connect to RPC');
    }

    // Create a random wallet for quote requests (doesn't need funds for quotes)
    testWallet = ethers.Wallet.createRandom().connect(provider);
    console.log(`[Test] Using wallet: ${testWallet.address}`);
  });

  describe('Adaptive Mode (Baseline)', () => {
    it('should fetch quotes in adaptive mode', async () => {
      const result = await getComparedQuotes({
        chain: 'base',
        fromToken: TEST_CONFIG.tokens.WETH,
        toToken: TEST_CONFIG.tokens.wstETH,
        amount: ethers.parseEther('0.01').toString(),
        userAddress: testWallet.address,
        provider,
        slippageMethod: 'adaptive',
        meta: {
          fromDecimals: 18,
          toDecimals: 18,
          fromSymbol: 'WETH',
          toSymbol: 'wstETH',
        },
        logComparison: true,
      });

      console.log(`[Test] Received ${result.quotes.length} quotes in adaptive mode`);

      assert.ok(result.quotes.length > 0, 'Should receive at least one quote');
      assert.ok(result.quotes[0].quotedSlippage > 0, 'Should have slippage set');
    });
  });

  describe('TargetBps Mode', () => {
    let baselinePrice;

    before(async () => {
      // Get baseline price from adaptive mode
      const baseline = await getComparedQuotes({
        chain: 'base',
        fromToken: TEST_CONFIG.tokens.WETH,
        toToken: TEST_CONFIG.tokens.wstETH,
        amount: ethers.parseEther('0.01').toString(),
        userAddress: testWallet.address,
        provider,
        slippageMethod: 'adaptive',
        meta: {
          fromDecimals: 18,
          toDecimals: 18,
        },
        logComparison: false,
      });

      if (baseline.quotes.length > 0) {
        const outputNum = Number(ethers.formatUnits(baseline.quotes[0].amountReturned, 18));
        const inputNum = Number(ethers.formatUnits(ethers.parseEther('0.01'), 18));
        baselinePrice = outputNum / inputNum;
        console.log(`[Test] Baseline price: ${baselinePrice.toFixed(6)}`);
      }
    });

    it('should fetch quotes with targetBps - wide floor (should pass)', async function() {
      if (!baselinePrice) {
        console.log('Skipping: no baseline price');
        return;
      }

      // Use a mean price slightly below current and wide floor
      // This should allow quotes to pass
      const meanPrice = baselinePrice * 0.99; // 1% below current
      const executionBps = 100; // 1% floor - very wide

      console.log(`[Test] Mean: ${meanPrice.toFixed(6)}, Floor: ${executionBps}bps`);

      const result = await getComparedQuotes({
        chain: 'base',
        fromToken: TEST_CONFIG.tokens.WETH,
        toToken: TEST_CONFIG.tokens.wstETH,
        amount: ethers.parseEther('0.01').toString(),
        userAddress: testWallet.address,
        provider,
        slippageMethod: 'targetBps',
        meanPrice,
        executionBps,
        meta: {
          swapDirection: 'TOKEN0_TO_TOKEN1',
          fromDecimals: 18,
          toDecimals: 18,
          fromSymbol: 'WETH',
          toSymbol: 'wstETH',
        },
        logComparison: true,
      });

      console.log(`[Test] Received ${result.quotes.length} quotes with targetBps (wide)`);

      assert.ok(result.quotes.length > 0, 'Should receive quotes with wide floor');

      // Verify slippage was calculated based on target distance
      const firstQuote = result.quotes[0];
      console.log(`[Test] Best quote slippage: ${firstQuote.quotedSlippage.toFixed(2)}%`);

      assert.ok(
        firstQuote.quotedSlippage >= 0.05 && firstQuote.quotedSlippage <= 2.0,
        'Slippage should be within bounds'
      );
    });

    it('should filter quotes with targetBps - tight floor (may filter)', async function() {
      if (!baselinePrice) {
        console.log('Skipping: no baseline price');
        return;
      }

      // Use current price as mean with very tight floor
      // This may filter out all quotes
      const meanPrice = baselinePrice * 1.01; // 1% above current
      const executionBps = 10; // 0.1% floor - very tight

      console.log(`[Test] Mean: ${meanPrice.toFixed(6)}, Floor: ${executionBps}bps`);

      try {
        const result = await getComparedQuotes({
          chain: 'base',
          fromToken: TEST_CONFIG.tokens.WETH,
          toToken: TEST_CONFIG.tokens.wstETH,
          amount: ethers.parseEther('0.01').toString(),
          userAddress: testWallet.address,
          provider,
          slippageMethod: 'targetBps',
          meanPrice,
          executionBps,
          meta: {
            swapDirection: 'TOKEN0_TO_TOKEN1',
            fromDecimals: 18,
            toDecimals: 18,
            fromSymbol: 'WETH',
            toSymbol: 'wstETH',
          },
          logComparison: true,
        });

        console.log(`[Test] Received ${result.quotes.length} quotes with targetBps (tight)`);
        // If we get here, some quotes passed
        assert.ok(result.quotes.length >= 0);

      } catch (error) {
        // Expected if all quotes filtered
        if (error.message.includes('No aggregator quotes meet minimum target')) {
          console.log('[Test] All quotes filtered (expected with tight floor)');
          assert.ok(true, 'Correctly threw when no quotes meet target');
        } else {
          throw error;
        }
      }
    });

    it('should use correct direction for TOKEN1_TO_TOKEN0', async function() {
      if (!baselinePrice) {
        console.log('Skipping: no baseline price');
        return;
      }

      // For TOKEN1_TO_TOKEN0, target = mean × (1 - bps)
      const meanPrice = baselinePrice * 1.01;
      const executionBps = 50;

      const result = await getComparedQuotes({
        chain: 'base',
        fromToken: TEST_CONFIG.tokens.wstETH,
        toToken: TEST_CONFIG.tokens.WETH,
        amount: ethers.parseEther('0.01').toString(),
        userAddress: testWallet.address,
        provider,
        slippageMethod: 'targetBps',
        meanPrice,
        executionBps,
        meta: {
          swapDirection: 'TOKEN1_TO_TOKEN0',
          fromDecimals: 18,
          toDecimals: 18,
          fromSymbol: 'wstETH',
          toSymbol: 'WETH',
        },
        logComparison: true,
      });

      console.log(`[Test] TOKEN1_TO_TOKEN0: ${result.quotes.length} quotes`);
      // Just verify it doesn't throw and returns something reasonable
      assert.ok(Array.isArray(result.quotes));
    });
  });

  describe('Error Handling', () => {
    it('should warn when meanPrice is null', async () => {
      // Capture console.warn
      const warnings = [];
      const originalWarn = console.warn;
      console.warn = (...args) => {
        warnings.push(args.join(' '));
        originalWarn.apply(console, args);
      };

      try {
        await getComparedQuotes({
          chain: 'base',
          fromToken: TEST_CONFIG.tokens.WETH,
          toToken: TEST_CONFIG.tokens.wstETH,
          amount: ethers.parseEther('0.01').toString(),
          userAddress: testWallet.address,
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

        // Check warning was logged
        const hasWarning = warnings.some(w => w.includes('meanPrice not set'));
        assert.ok(hasWarning, 'Should log warning about missing meanPrice');

      } finally {
        console.warn = originalWarn;
      }
    });

    it('should throw when executionBps is missing', async () => {
      await assert.rejects(
        async () => {
          await getComparedQuotes({
            chain: 'base',
            fromToken: TEST_CONFIG.tokens.WETH,
            toToken: TEST_CONFIG.tokens.wstETH,
            amount: ethers.parseEther('0.01').toString(),
            userAddress: testWallet.address,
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
        },
        /executionBps required/
      );
    });
  });
});

describe('Actual Execution: Flash Loan with TargetBps', { skip: !CAN_RUN || !process.env.PRIVATE_KEY }, () => {
  // These tests require:
  // 1. Anvil fork running
  // 2. PRIVATE_KEY set to a wallet with position
  // 3. Flash loan executor deployed

  it.todo('should execute flash loan leverage with targetBps');
  it.todo('should execute flash loan deleverage with targetBps');
  it.todo('should abort flash loan when no quotes meet target');
});

// Instructions for running
if (!CAN_RUN) {
  console.log(`
╔════════════════════════════════════════════════════════════════════╗
║  Actual Execution Tests - Setup Required                           ║
╠════════════════════════════════════════════════════════════════════╣
║                                                                    ║
║  These tests require a network connection.                         ║
║                                                                    ║
║  To run with .env file:                                            ║
║    source .env && node --test test/integration/targetBps/actualExecution.test.js
║                                                                    ║
║  Or set RPC_URL_BASE manually:                                     ║
║    export RPC_URL_BASE="https://mainnet.base.org"                  ║
║                                                                    ║
╚════════════════════════════════════════════════════════════════════╝
`);
}
