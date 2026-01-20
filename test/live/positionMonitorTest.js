/**
 * Live Position Monitor Test (Level 2)
 *
 * Read-only test that verifies position reading works with real protocol data.
 * NO TRANSACTIONS - purely reads wallet and lending protocol positions.
 *
 * Tests:
 * 1. TokenService.create() with real RPC
 * 2. LendingProviderManager.build() with real protocol discovery
 * 3. tokenService.fetchPosition() - read wallet balances
 * 4. checkProtocolPosition() - read lending positions via indexer
 * 5. getPositions() - read positions via RPC
 * 6. Verify totalPosition aggregation is correct
 *
 * Environment variables:
 *   CHAIN - Chain to test (base, mainnet). Default: base
 *   POOL_ADDRESS - Pool address to get tokens from. Default: wstETH/WETH on Base
 *   PRIVATE_KEY - Wallet private key (for read-only operations)
 *
 * Run with: node test/live/positionMonitorTest.js
 */

import 'dotenv/config';
import assert from 'assert';
import { ethers, Contract } from 'ethers';
import { rpcUrl } from '../../config/urls.js';
import { uniswapPoolAbi as poolAbi } from '../../config/abis/index.js';
import { TokenService } from '../../services/TokenService.js';
import { LendingProviderManager } from '../../leverage/providers/index.js';
import { fetchPosition } from '../../services/utils.js';

// Configuration
const CHAIN = process.env.CHAIN || 'base';
const POOL_ADDRESS = process.env.POOL_ADDRESS || '0xd0b53D9277642d899DF5C87A3966A349A798F224'; // wstETH/WETH on Base
const PRIVATE_KEY = process.env.PRIVATE_KEY;

// Test results tracking
let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`✓ ${name}`);
    passed++;
    return true;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    failed++;
    return false;
  }
}

async function asyncTest(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    passed++;
    return true;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    failed++;
    return false;
  }
}

async function runTests() {
  console.log('='.repeat(60));
  console.log('Live Position Monitor Test (Level 2)');
  console.log('='.repeat(60));
  console.log();
  console.log(`Chain: ${CHAIN}`);
  console.log(`Pool: ${POOL_ADDRESS}`);
  console.log();

  // ========== Setup ==========
  if (!PRIVATE_KEY) {
    console.error('ERROR: PRIVATE_KEY environment variable is required');
    console.error('This is needed to create a signer for contract calls (read-only)');
    process.exit(1);
  }

  const rpc = rpcUrl[CHAIN];
  if (!rpc) {
    console.error(`ERROR: No RPC URL configured for chain: ${CHAIN}`);
    process.exit(1);
  }

  console.log('Creating provider and signer...');
  const provider = new ethers.JsonRpcProvider(rpc);
  const signer = new ethers.Wallet(PRIVATE_KEY, provider);
  console.log(`Wallet address: ${signer.address}`);
  console.log();

  // ========== Get Pool Tokens ==========
  console.log('-'.repeat(60));
  console.log('1. Pool Token Discovery');
  console.log('-'.repeat(60));

  let token0Address, token1Address;

  await asyncTest('Can read pool.token0() and pool.token1()', async () => {
    const pool = new Contract(POOL_ADDRESS, poolAbi, provider);
    token0Address = await pool.token0();
    token1Address = await pool.token1();
    console.log(`  token0: ${token0Address}`);
    console.log(`  token1: ${token1Address}`);
    assert.ok(ethers.isAddress(token0Address), 'token0 should be valid address');
    assert.ok(ethers.isAddress(token1Address), 'token1 should be valid address');
  });

  if (!token0Address || !token1Address) {
    console.error('Failed to get pool tokens, cannot continue');
    process.exit(1);
  }

  // ========== TokenService ==========
  console.log();
  console.log('-'.repeat(60));
  console.log('2. TokenService Initialization');
  console.log('-'.repeat(60));

  let tokenService;

  await asyncTest('TokenService.create() succeeds', async () => {
    tokenService = await TokenService.create(token0Address, token1Address, signer);
    assert.ok(tokenService, 'TokenService should be created');
  });

  if (!tokenService) {
    console.error('Failed to create TokenService, cannot continue');
    process.exit(1);
  }

  test('TokenService has correct token0 address', () => {
    assert.strictEqual(
      ethers.getAddress(tokenService.getAddress('token0')),
      ethers.getAddress(token0Address)
    );
  });

  test('TokenService has correct token1 address', () => {
    assert.strictEqual(
      ethers.getAddress(tokenService.getAddress('token1')),
      ethers.getAddress(token1Address)
    );
  });

  test('TokenService has symbols', () => {
    const symbol0 = tokenService.getSymbol('token0');
    const symbol1 = tokenService.getSymbol('token1');
    console.log(`  token0: ${symbol0}, token1: ${symbol1}`);
    assert.ok(symbol0 && symbol0.length > 0, 'token0 symbol should exist');
    assert.ok(symbol1 && symbol1.length > 0, 'token1 symbol should exist');
  });

  test('TokenService has decimals', () => {
    const decimals0 = tokenService.getDecimals('token0');
    const decimals1 = tokenService.getDecimals('token1');
    console.log(`  token0: ${decimals0} decimals, token1: ${decimals1} decimals`);
    assert.ok(decimals0 >= 0 && decimals0 <= 18, 'token0 decimals should be valid');
    assert.ok(decimals1 >= 0 && decimals1 <= 18, 'token1 decimals should be valid');
  });

  test('TokenService has contract instances', () => {
    const contract0 = tokenService.getContract('token0');
    const contract1 = tokenService.getContract('token1');
    assert.ok(contract0, 'token0 contract should exist');
    assert.ok(contract1, 'token1 contract should exist');
  });

  // ========== Wallet Position ==========
  console.log();
  console.log('-'.repeat(60));
  console.log('3. Wallet Position Query');
  console.log('-'.repeat(60));

  let walletPosition;

  await asyncTest('tokenService.fetchPosition() succeeds', async () => {
    walletPosition = await tokenService.fetchPosition(signer.address);
    assert.ok(walletPosition, 'walletPosition should be returned');
    assert.ok('token0' in walletPosition, 'should have token0 field');
    assert.ok('token1' in walletPosition, 'should have token1 field');
  });

  if (walletPosition) {
    test('Wallet position has correct schema', () => {
      // Check token0
      assert.ok(typeof walletPosition.token0.wallet === 'number', 'token0.wallet should be number');
      assert.ok(typeof walletPosition.token0.symbol === 'string', 'token0.symbol should be string');
      assert.ok(typeof walletPosition.token0.decimals === 'number', 'token0.decimals should be number');

      // Check token1
      assert.ok(typeof walletPosition.token1.wallet === 'number', 'token1.wallet should be number');
      assert.ok(typeof walletPosition.token1.symbol === 'string', 'token1.symbol should be string');

      console.log(`  ${walletPosition.token0.symbol}: ${walletPosition.token0.wallet.toFixed(6)}`);
      console.log(`  ${walletPosition.token1.symbol}: ${walletPosition.token1.wallet.toFixed(6)}`);
    });
  }

  // ========== LendingProviderManager ==========
  console.log();
  console.log('-'.repeat(60));
  console.log('4. LendingProviderManager Discovery');
  console.log('-'.repeat(60));

  let lendingProviderManager;

  await asyncTest('LendingProviderManager.build() succeeds', async () => {
    lendingProviderManager = await LendingProviderManager.build({
      chain: CHAIN,
      tokenService,
      signingWallet: signer,
      safetyMarginPercent: 5,
      roundingMarginPercent: 1,
      targetNumTrades: 5,
      walletPosition,
      userAddress: signer.address,
    });
    assert.ok(lendingProviderManager, 'lendingProviderManager should be created');
  });

  if (!lendingProviderManager) {
    console.error('Failed to build LendingProviderManager, cannot continue');
    process.exit(1);
  }

  test('LendingProviderManager has provider map', () => {
    const providers = Object.keys(lendingProviderManager.providerMap);
    console.log(`  Available providers: ${providers.length > 0 ? providers.join(', ') : 'none'}`);
    // It's OK to have no providers if no markets exist for this pair
  });

  test('LendingProviderManager has totalPosition', () => {
    const totalPos = lendingProviderManager.totalPosition;
    assert.ok(totalPos, 'totalPosition should exist');
    assert.ok('token0' in totalPos, 'totalPosition should have token0');
    assert.ok('token1' in totalPos, 'totalPosition should have token1');
  });

  test('totalPosition has correct schema', () => {
    const pos = lendingProviderManager.totalPosition;
    for (const slot of ['token0', 'token1']) {
      const p = pos[slot];
      assert.ok(typeof p.collateral === 'number', `${slot}.collateral should be number`);
      assert.ok(typeof p.debt === 'number', `${slot}.debt should be number`);
      assert.ok(typeof p.asset === 'number', `${slot}.asset should be number`);
      assert.ok(typeof p.net === 'number', `${slot}.net should be number`);
    }
    console.log(`  token0: collateral=${pos.token0.collateral.toFixed(6)}, debt=${pos.token0.debt.toFixed(6)}, asset=${pos.token0.asset.toFixed(6)}`);
    console.log(`  token1: collateral=${pos.token1.collateral.toFixed(6)}, debt=${pos.token1.debt.toFixed(6)}, asset=${pos.token1.asset.toFixed(6)}`);
  });

  // ========== Protocol Position On-Chain ==========
  console.log();
  console.log('-'.repeat(60));
  console.log('5. Protocol Position On-Chain Query');
  console.log('-'.repeat(60));

  let onchainPosition;

  await asyncTest('checkProtocolPositionOnchain() succeeds', async () => {
    await lendingProviderManager.checkProtocolPositionOnchain(signer.address);
    onchainPosition = lendingProviderManager.totalPosition;
    assert.ok(onchainPosition, 'onchainPosition should be returned');
  });

  if (onchainPosition) {
    test('On-chain position matches expected schema', () => {
      for (const slot of ['token0', 'token1']) {
        const p = onchainPosition[slot];
        assert.ok(typeof p.collateral === 'number', `${slot}.collateral should be number`);
        assert.ok(typeof p.debt === 'number', `${slot}.debt should be number`);
      }
      console.log(`  token0: collateral=${onchainPosition.token0.collateral.toFixed(6)}, debt=${onchainPosition.token0.debt.toFixed(6)}`);
      console.log(`  token1: collateral=${onchainPosition.token1.collateral.toFixed(6)}, debt=${onchainPosition.token1.debt.toFixed(6)}`);
    });
  }

  // ========== Full Position (Wallet + Protocol) ==========
  console.log();
  console.log('-'.repeat(60));
  console.log('6. Full Position Query (Wallet + Protocol)');
  console.log('-'.repeat(60));

  let fullPosition;

  await asyncTest('fetchPosition() succeeds', async () => {
    fullPosition = await fetchPosition({
      tokenService,
      userAddress: signer.address,
      lendingProviderManager,
    });
    assert.ok(fullPosition, 'fullPosition should be returned');
  });

  if (fullPosition) {
    test('Full position has wallet balance included', () => {
      assert.ok(typeof fullPosition.token0.wallet === 'number', 'token0.wallet should be number');
      assert.ok(typeof fullPosition.token1.wallet === 'number', 'token1.wallet should be number');
    });

    test('Full position has net calculation', () => {
      const t0 = fullPosition.token0;
      const t1 = fullPosition.token1;

      // net = wallet + collateral + asset - debt
      const expectedNet0 = t0.wallet + (t0.collateral ?? 0) + (t0.asset ?? 0) - (t0.debt ?? 0);
      const expectedNet1 = t1.wallet + (t1.collateral ?? 0) + (t1.asset ?? 0) - (t1.debt ?? 0);

      console.log(`  token0: wallet=${t0.wallet.toFixed(6)}, net=${t0.net.toFixed(6)}, expected=${expectedNet0.toFixed(6)}`);
      console.log(`  token1: wallet=${t1.wallet.toFixed(6)}, net=${t1.net.toFixed(6)}, expected=${expectedNet1.toFixed(6)}`);

      // Allow small floating point differences
      const tolerance = 1e-10;
      assert.ok(Math.abs(t0.net - expectedNet0) < tolerance, `token0 net mismatch: ${t0.net} vs ${expectedNet0}`);
      assert.ok(Math.abs(t1.net - expectedNet1) < tolerance, `token1 net mismatch: ${t1.net} vs ${expectedNet1}`);
    });

    test('Full position has USD values', () => {
      const t0 = fullPosition.token0;
      const t1 = fullPosition.token1;

      // usdNet may be undefined if no price available
      if (t0.usdNet !== undefined) {
        console.log(`  token0 USD: $${t0.usdNet.toFixed(2)} @ price $${t0.usdPrice?.toFixed(4)}`);
      } else {
        console.log(`  token0 USD: not available (no oracle price)`);
      }
      if (t1.usdNet !== undefined) {
        console.log(`  token1 USD: $${t1.usdNet.toFixed(2)} @ price $${t1.usdPrice?.toFixed(4)}`);
      } else {
        console.log(`  token1 USD: not available (no oracle price)`);
      }
    });
  }

  // ========== Trading LTVs ==========
  console.log();
  console.log('-'.repeat(60));
  console.log('7. Trading LTV Configuration');
  console.log('-'.repeat(60));

  test('getActiveMarketTradingLtv() returns valid LTVs', () => {
    const ltvs = lendingProviderManager.getActiveMarketTradingLtv();
    console.log(`  token0 LTV: ${(ltvs.token0 * 100).toFixed(2)}%`);
    console.log(`  token1 LTV: ${(ltvs.token1 * 100).toFixed(2)}%`);
    // LTVs should be between 0 and 1 (or null if no market)
    if (ltvs.token0 !== null) {
      assert.ok(ltvs.token0 >= 0 && ltvs.token0 <= 1, 'token0 LTV should be between 0 and 1');
    }
    if (ltvs.token1 !== null) {
      assert.ok(ltvs.token1 >= 0 && ltvs.token1 <= 1, 'token1 LTV should be between 0 and 1');
    }
  });

  test('getActiveMarketTargetLtv() returns valid target LTVs', () => {
    const ltvs = lendingProviderManager.getActiveMarketTargetLtv();
    console.log(`  token0 target LTV: ${(ltvs.token0 * 100).toFixed(2)}%`);
    console.log(`  token1 target LTV: ${(ltvs.token1 * 100).toFixed(2)}%`);
  });

  // ========== Non-Zero Markets ==========
  console.log();
  console.log('-'.repeat(60));
  console.log('8. Market Position Tracking');
  console.log('-'.repeat(60));

  test('nonZeroMarketIds tracks active positions', () => {
    const marketIds = lendingProviderManager.nonZeroMarketIds;
    console.log(`  Non-zero market IDs: ${marketIds.size > 0 ? [...marketIds].join(', ') : 'none'}`);
    // This is informational - having no positions is valid
  });

  // ========== Summary ==========
  console.log();
  console.log('='.repeat(60));
  console.log(`Results: ${passed} passed, ${failed} failed`);
  console.log('='.repeat(60));

  if (failed > 0) {
    process.exit(1);
  }

  console.log();
  console.log('Position Monitor Test completed successfully!');
  console.log('All read-only position queries work correctly.');
}

runTests().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
