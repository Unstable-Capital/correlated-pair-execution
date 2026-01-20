/**
 * Integration test for checkFlashLoanLiquidityForToken()
 *
 * Tests flash loan liquidity checking across providers via Anvil fork.
 * Run: node test/integration/flashLoan/liquidityCheck.test.js
 *
 * Requires: Anvil fork running on localhost:8545
 */

import { ethers } from 'ethers';
import assert from 'assert';
import { checkFlashLoanLiquidityForToken } from '../../../leverage/flashLoan/index.js';
import { TEST_CONFIG, getProviderUrl } from '../../helpers/testConfig.js';

// Test addresses (Base mainnet)
const ADDRESSES = {
  WETH: TEST_CONFIG.tokens.WETH,
  wstETH: TEST_CONFIG.tokens.wstETH,
  USDC: TEST_CONFIG.tokens.USDC,
};

async function runTests() {
  console.log('\n========================================');
  console.log('  Flash Loan Liquidity Check Tests');
  console.log('========================================\n');

  const provider = new ethers.JsonRpcProvider(getProviderUrl());

  // Verify connection
  try {
    const blockNumber = await provider.getBlockNumber();
    console.log(`Connected to fork at block ${blockNumber}\n`);
  } catch (err) {
    console.error('Failed to connect to Anvil fork. Is it running?');
    console.error('Start with: anvil --fork-url $BASE_RPC --port 8545');
    process.exit(1);
  }

  let passed = 0;
  let failed = 0;

  // Test 1: Check WETH liquidity for small amount
  console.log('Test 1: Check WETH liquidity for small amount (0.1 WETH)');
  try {
    const amount = ethers.parseEther('0.1').toString();
    const result = await checkFlashLoanLiquidityForToken(
      ADDRESSES.WETH,
      amount,
      'base',
      provider,
      18
    );

    assert.ok(result, 'Result should exist');
    assert.ok(typeof result.available === 'boolean', 'available should be boolean');

    if (result.available) {
      assert.ok(result.provider, 'provider should exist when available');
      assert.ok(result.liquidity, 'liquidity should exist when available');
      console.log(`  ✓ Liquidity available`);
      console.log(`    Provider: ${result.provider}`);
      console.log(`    Liquidity: ${ethers.formatEther(result.liquidity)} WETH`);
    } else {
      console.log(`  ✓ No liquidity available (expected for some configurations)`);
      console.log(`    Error: ${result.error}`);
    }
    passed++;
  } catch (err) {
    console.error(`  ✗ Failed: ${err.message}`);
    failed++;
  }

  // Test 2: Check WETH liquidity for larger amount (10 WETH)
  console.log('\nTest 2: Check WETH liquidity for larger amount (10 WETH)');
  try {
    const amount = ethers.parseEther('10').toString();
    const result = await checkFlashLoanLiquidityForToken(
      ADDRESSES.WETH,
      amount,
      'base',
      provider,
      18
    );

    assert.ok(result, 'Result should exist');
    console.log(`  ✓ Query completed`);
    console.log(`    Available: ${result.available}`);
    if (result.available) {
      console.log(`    Provider: ${result.provider}`);
      console.log(`    Liquidity: ${ethers.formatEther(result.liquidity)} WETH`);
    } else {
      console.log(`    Reason: ${result.error || 'insufficient liquidity'}`);
    }
    passed++;
  } catch (err) {
    console.error(`  ✗ Failed: ${err.message}`);
    failed++;
  }

  // Test 3: Check wstETH liquidity
  console.log('\nTest 3: Check wstETH liquidity (0.1 wstETH)');
  try {
    const amount = ethers.parseEther('0.1').toString();
    const result = await checkFlashLoanLiquidityForToken(
      ADDRESSES.wstETH,
      amount,
      'base',
      provider,
      18
    );

    assert.ok(result, 'Result should exist');
    console.log(`  ✓ Query completed`);
    console.log(`    Available: ${result.available}`);
    if (result.available) {
      console.log(`    Provider: ${result.provider}`);
      console.log(`    Liquidity: ${ethers.formatEther(result.liquidity)} wstETH`);
    } else {
      console.log(`    Reason: ${result.error || 'insufficient liquidity'}`);
    }
    passed++;
  } catch (err) {
    console.error(`  ✗ Failed: ${err.message}`);
    failed++;
  }

  // Test 4: Check USDC liquidity (different decimals)
  console.log('\nTest 4: Check USDC liquidity (100 USDC)');
  try {
    const amount = ethers.parseUnits('100', 6).toString(); // USDC has 6 decimals
    const result = await checkFlashLoanLiquidityForToken(
      ADDRESSES.USDC,
      amount,
      'base',
      provider,
      6
    );

    assert.ok(result, 'Result should exist');
    console.log(`  ✓ Query completed`);
    console.log(`    Available: ${result.available}`);
    if (result.available) {
      console.log(`    Provider: ${result.provider}`);
      console.log(`    Liquidity: ${ethers.formatUnits(result.liquidity, 6)} USDC`);
    } else {
      console.log(`    Reason: ${result.error || 'insufficient liquidity'}`);
    }
    passed++;
  } catch (err) {
    console.error(`  ✗ Failed: ${err.message}`);
    failed++;
  }

  // Test 5: Check very large amount (should fail or show limited liquidity)
  console.log('\nTest 5: Check very large amount (1000000 WETH)');
  try {
    const amount = ethers.parseEther('1000000').toString();
    const result = await checkFlashLoanLiquidityForToken(
      ADDRESSES.WETH,
      amount,
      'base',
      provider,
      18
    );

    assert.ok(result, 'Result should exist');
    console.log(`  ✓ Query completed`);
    console.log(`    Available: ${result.available}`);
    if (!result.available) {
      console.log(`    Correctly rejected: ${result.error || 'insufficient liquidity'}`);
    } else {
      console.log(`    Provider: ${result.provider}`);
      console.log(`    Liquidity: ${ethers.formatEther(result.liquidity)} WETH`);
    }
    passed++;
  } catch (err) {
    console.error(`  ✗ Failed: ${err.message}`);
    failed++;
  }

  // Summary
  console.log('\n========================================');
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  console.log('========================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch(err => {
  console.error('Test runner failed:', err);
  process.exit(1);
});
