/**
 * Live Action Execution Test (Level 4)
 *
 * Tests individual protocol actions with real mainnet transactions.
 * Uses percentage-based amounts adaptive to wallet balance.
 *
 * IMPORTANT: This test is designed to restore original state after completion.
 * It swaps tokens to create buffer for repayment, then swaps back.
 *
 * CAUTION: This test executes REAL transactions on mainnet.
 *
 * Environment variables:
 *   CHAIN         - Chain to test (default: base)
 *   WALLET_INDEX  - Wallet index to use (default: 2)
 *   PERCENTAGE    - Percentage of wallet balance to use (default: 10)
 *   ACTION        - Action to execute: supply, borrow, repay, withdraw, swap, all
 *   MAX_USD       - Maximum USD value for safety cap (default: 10)
 *   SKIP_CLEANUP  - Set to 'true' to skip position cleanup after test
 *
 * Usage:
 *   # Run specific action
 *   ACTION=supply node test/live/actionExecutionTest.js
 *
 *   # Run all actions in sequence (with auto-cleanup)
 *   ACTION=all node test/live/actionExecutionTest.js
 *
 *   # Use custom percentage
 *   PERCENTAGE=20 ACTION=supply node test/live/actionExecutionTest.js
 */

import 'dotenv/config';
import { runSupplyTest } from './actions/aaveSupplyTest.js';
import { runBorrowTest } from './actions/aaveBorrowTest.js';
import { runRepayTest } from './actions/aaveRepayTest.js';
import { runWithdrawTest } from './actions/aaveWithdrawTest.js';
import { runSwapTest } from './actions/swapTest.js';
import { runFullCycleTest } from './actions/fullCycleTest.js';
import { setupTestContext, printWalletBalances, printProtocolPosition } from './actions/common.js';

// Configuration
const CONFIG = {
  chain: process.env.CHAIN || 'base',
  walletIndex: parseInt(process.env.WALLET_INDEX || '2', 10),
  percentage: parseFloat(process.env.PERCENTAGE || '10'),
  action: process.env.ACTION || 'supply',
  maxUsd: parseFloat(process.env.MAX_USD || '10'),
  skipCleanup: process.env.SKIP_CLEANUP === 'true',
};

// Action registry
const ACTIONS = {
  supply: runSupplyTest,
  borrow: runBorrowTest,
  repay: runRepayTest,
  withdraw: runWithdrawTest,
  swap: runSwapTest,
  all: runFullCycleTest, // Full cycle with state restoration
};

async function main() {
  console.log('='.repeat(70));
  console.log('Live Action Execution Test (Level 4)');
  console.log('='.repeat(70));
  console.log();
  console.log('Configuration:');
  console.log(`  Chain:        ${CONFIG.chain}`);
  console.log(`  Wallet Index: ${CONFIG.walletIndex}`);
  console.log(`  Percentage:   ${CONFIG.percentage}%`);
  console.log(`  Action:       ${CONFIG.action}`);
  console.log(`  Max USD:      $${CONFIG.maxUsd}`);
  console.log(`  Skip Cleanup: ${CONFIG.skipCleanup}`);
  console.log();

  // Setup test context
  console.log('-'.repeat(70));
  console.log('Setting up test context...');
  console.log('-'.repeat(70));

  const context = await setupTestContext(CONFIG);

  console.log(`Wallet: ${context.signer.address}`);
  console.log(`Token0: ${context.token0Symbol} (${context.token0Address})`);
  console.log(`Token1: ${context.token1Symbol} (${context.token1Address})`);
  console.log();

  // Print initial balances
  console.log('-'.repeat(70));
  console.log('Initial Wallet Balances');
  console.log('-'.repeat(70));
  await printWalletBalances(context);

  // Print initial protocol position
  console.log();
  console.log('-'.repeat(70));
  console.log('Initial Protocol Position');
  console.log('-'.repeat(70));
  await printProtocolPosition(context);

  // Validate action
  const action = CONFIG.action;
  if (!ACTIONS[action]) {
    console.error(`Unknown action: ${action}`);
    console.error(`Available actions: ${Object.keys(ACTIONS).join(', ')}`);
    process.exit(1);
  }

  // Run action
  const results = [];
  console.log();
  console.log('='.repeat(70));
  console.log(`Executing: ${action.toUpperCase()}`);
  console.log('='.repeat(70));

  try {
    const result = await ACTIONS[action](context, CONFIG);
    results.push({ action, success: true, result });
    console.log(`\n[${action}] Completed successfully`);
  } catch (err) {
    results.push({ action, success: false, error: err.message });
    console.error(`\n[${action}] Failed: ${err.message}`);
    if (err.stack) {
      console.error(err.stack.split('\n').slice(0, 5).join('\n'));
    }
  }

  // Print final balances
  console.log();
  console.log('-'.repeat(70));
  console.log('Final Wallet Balances');
  console.log('-'.repeat(70));
  await printWalletBalances(context);

  // Print final protocol position
  console.log();
  console.log('-'.repeat(70));
  console.log('Final Protocol Position');
  console.log('-'.repeat(70));
  await printProtocolPosition(context);

  // Summary
  console.log();
  console.log('='.repeat(70));
  console.log('Summary');
  console.log('='.repeat(70));

  const passed = results.filter(r => r.success).length;
  const failed = results.filter(r => !r.success).length;

  for (const r of results) {
    const status = r.success ? '✓' : '✗';
    const detail = r.success ? '' : ` - ${r.error}`;
    console.log(`  ${status} ${r.action}${detail}`);
  }

  console.log();
  console.log(`Results: ${passed} passed, ${failed} failed`);

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
