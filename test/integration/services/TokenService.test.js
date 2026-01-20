/**
 * Integration test for TokenService.create()
 *
 * Tests on-chain token metadata fetching via Anvil fork.
 * Run: node test/integration/services/TokenService.test.js
 *
 * Requires: Anvil fork running on localhost:8545
 */

import { createFixtureAddress } from '../../fixtures/disposable.js';
import { ethers } from 'ethers';
import assert from 'assert';
import { TokenService } from '../../../services/TokenService.js';
import { TEST_CONFIG, getProviderUrl } from '../../helpers/testConfig.js';

// Test addresses (Base mainnet)
const ADDRESSES = {
  WETH: TEST_CONFIG.tokens.WETH,
  wstETH: TEST_CONFIG.tokens.wstETH,
  USDC: TEST_CONFIG.tokens.USDC,
};

async function runTests() {
  console.log('\n========================================');
  console.log('  TokenService Integration Tests');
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

  // Test 1: Create TokenService for WETH/wstETH pair
  console.log('Test 1: Create TokenService for WETH/wstETH pair');
  try {
    const tokenService = await TokenService.create(
      ADDRESSES.wstETH,
      ADDRESSES.WETH,
      provider
    );

    assert.strictEqual(tokenService.getSymbol('token0'), 'wstETH', 'token0 symbol should be wstETH');
    assert.strictEqual(tokenService.getSymbol('token1'), 'WETH', 'token1 symbol should be WETH');
    assert.strictEqual(tokenService.getDecimals('token0'), 18, 'wstETH decimals should be 18');
    assert.strictEqual(tokenService.getDecimals('token1'), 18, 'WETH decimals should be 18');
    assert.strictEqual(tokenService.getAddress('token0').toLowerCase(), ADDRESSES.wstETH.toLowerCase());
    assert.strictEqual(tokenService.getAddress('token1').toLowerCase(), ADDRESSES.WETH.toLowerCase());

    console.log(`  ✓ Created: ${tokenService.toString()}`);
    console.log(`    token0: ${tokenService.getSymbol('token0')} (${tokenService.getDecimals('token0')} decimals)`);
    console.log(`    token1: ${tokenService.getSymbol('token1')} (${tokenService.getDecimals('token1')} decimals)`);
    passed++;
  } catch (err) {
    console.error(`  ✗ Failed: ${err.message}`);
    failed++;
  }

  // Test 2: Create TokenService for WETH/USDC pair (different decimals)
  console.log('\nTest 2: Create TokenService for WETH/USDC pair (different decimals)');
  try {
    const tokenService = await TokenService.create(
      ADDRESSES.WETH,
      ADDRESSES.USDC,
      provider
    );

    assert.strictEqual(tokenService.getSymbol('token0'), 'WETH', 'token0 symbol should be WETH');
    assert.strictEqual(tokenService.getSymbol('token1'), 'USDC', 'token1 symbol should be USDC');
    assert.strictEqual(tokenService.getDecimals('token0'), 18, 'WETH decimals should be 18');
    assert.strictEqual(tokenService.getDecimals('token1'), 6, 'USDC decimals should be 6');

    console.log(`  ✓ Created: ${tokenService.toString()}`);
    console.log(`    token0: ${tokenService.getSymbol('token0')} (${tokenService.getDecimals('token0')} decimals)`);
    console.log(`    token1: ${tokenService.getSymbol('token1')} (${tokenService.getDecimals('token1')} decimals)`);
    passed++;
  } catch (err) {
    console.error(`  ✗ Failed: ${err.message}`);
    failed++;
  }

  // Test 3: Verify contract instances work
  console.log('\nTest 3: Verify contract instances can call balanceOf');
  try {
    const tokenService = await TokenService.create(
      ADDRESSES.wstETH,
      ADDRESSES.WETH,
      provider
    );

    const testAddress = createFixtureAddress();
    const balance0 = await tokenService.getContract('token0').balanceOf(testAddress);
    const balance1 = await tokenService.getContract('token1').balanceOf(testAddress);

    assert.ok(typeof balance0 === 'bigint', 'balanceOf should return bigint');
    assert.ok(typeof balance1 === 'bigint', 'balanceOf should return bigint');

    console.log(`  ✓ Contract calls work`);
    console.log(`    token0.balanceOf(disposable recipient) = ${balance0}`);
    console.log(`    token1.balanceOf(disposable recipient) = ${balance1}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ Failed: ${err.message}`);
    failed++;
  }

  // Test 4: Handle invalid address gracefully
  console.log('\nTest 4: Handle invalid address gracefully');
  try {
    const invalidAddress = '0x0000000000000000000000000000000000000000';
    await TokenService.create(invalidAddress, ADDRESSES.WETH, provider);
    console.error('  ✗ Should have thrown for zero address');
    failed++;
  } catch (err) {
    console.log(`  ✓ Correctly rejected invalid address`);
    console.log(`    Error: ${err.message.slice(0, 80)}...`);
    passed++;
  }

  // Test 5: getOpposite and getOppositeSlot methods
  console.log('\nTest 5: getOpposite and getOppositeSlot methods');
  try {
    const tokenService = await TokenService.create(
      ADDRESSES.wstETH,
      ADDRESSES.WETH,
      provider
    );

    const opposite0 = tokenService.getOpposite('token0');
    const opposite1 = tokenService.getOpposite('token1');
    const oppositeSlot0 = tokenService.getOppositeSlot('token0');
    const oppositeSlot1 = tokenService.getOppositeSlot('token1');

    assert.strictEqual(opposite0.symbol, 'WETH', 'opposite of token0 should be WETH');
    assert.strictEqual(opposite1.symbol, 'wstETH', 'opposite of token1 should be wstETH');
    assert.strictEqual(oppositeSlot0, 'token1', 'opposite slot of token0 should be token1');
    assert.strictEqual(oppositeSlot1, 'token0', 'opposite slot of token1 should be token0');

    console.log('  ✓ getOpposite and getOppositeSlot work correctly');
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
