import { executeSwap, getSwapQuote } from '../../../aggregator/swapUtils.js';
import { buildSigningWallet } from '../../../services/utils.js';
import { address } from '../../../config/addresses.js';
import { ethers } from 'ethers';
import { parseWalletsFromEnv } from '../../../services/wallets.js';

/**
 * Comprehensive aggregator test suite - covers all adapters and execution paths
 *
 * Tests:
 * 1. Quote-only (read-only, no gas required)
 * 2. Individual adapters (Odos, ParaSwap, KyberSwap)
 * 3. Smart approval checking (skips when not needed)
 * 4. Multiple token pairs
 * 5. All protocols comparison (compares all quotes, selects best after accounting for gas costs)
 *
 * USAGE:
 *   cd ./
 *   node test/integration/aggregator/testComprehensive.js [--quotes-only]
 */

const QUOTES_ONLY = process.argv.includes('--quotes-only');

async function runQuoteTests() {
  console.log('=== Quote-Only Tests (No Transactions) ===\n');

  const chain = 'base';
  const walletIndex = 1;
  const wallets = parseWalletsFromEnv(walletIndex + 1);
  const userAddress = wallets[walletIndex].pk;

  const adapters = ['odos', 'paraswap', 'kyberswap'];
  const results = [];

  for (const protocol of adapters) {
    console.log(`\n--- ${protocol.toUpperCase()}: WETH → USDC Quote ---`);
    try {
      const quote = await getSwapQuote(
        chain,
        address.base.weth,
        address.base.usdc,
        ethers.parseUnits('0.0001', 18).toString(),
        userAddress,
        protocol,
        '0.5'
      );

      const outputAmount = ethers.formatUnits(quote.amountReturned, 6);
      const rate = parseFloat(outputAmount) / 0.0001;

      console.log(`✅ Quote: 0.0001 WETH → ${outputAmount} USDC`);
      console.log(`   Rate: 1 WETH = ${rate.toFixed(2)} USDC`);
      console.log(`   Gas estimate: ${quote.estimatedGas || 'N/A'}`);

      results.push({ adapter: protocol, status: 'passed', rate });
    } catch (error) {
      console.error(`❌ Failed: ${error.message}`);
      results.push({ adapter: protocol, status: 'failed', error: error.message });
    }
  }

  return results;
}

async function runSwapTests() {
  console.log('\n=== Full Swap Tests (With Transactions) ===\n');

  const chain = 'base';
  const walletIndex = 1;
  const signingWallet = buildSigningWallet(chain, walletIndex);

  console.log(`Wallet: ${signingWallet.address}`);
  console.log(`Network: ${chain}\n`);

  const results = [];

  // Test 1: All adapters with WETH → USDC
  console.log('Part 1: Testing All Adapters (WETH → USDC)\n');

  for (const protocol of ['odos', 'paraswap', 'kyberswap']) {
    console.log(`\n--- ${protocol.toUpperCase()}: WETH → USDC ---`);
    try {
      const result = await executeSwap(
        chain,
        address.base.weth,
        address.base.usdc,
        ethers.parseUnits('0.00003', 18).toString(),
        signingWallet,
        protocol,
        '0.5',
        false,
        true, // Smart approval - will skip if already approved
        {
          fromSymbol: 'WETH',
          toSymbol: 'USDC',
          fromDecimals: 18,
          toDecimals: 6,
          fromPriceUsd: 3087,
          toPriceUsd: 1
        }
      );

      console.log(`✅ Success - Tx: ${result.txHash}`);
      console.log(`   Output: ${ethers.formatUnits(result.settledAmount, 6)} USDC`);
      results.push({ test: `${protocol} WETH→USDC`, status: 'passed', tx: result.txHash });

      await new Promise(resolve => setTimeout(resolve, 5000));
    } catch (error) {
      console.error(`❌ Failed: ${error.message.substring(0, 100)}`);
      results.push({ test: `${protocol} WETH→USDC`, status: 'failed', error: error.message });
    }
  }

  // Test 2: Different token pair (WSTETH → WETH)
  console.log('\n\nPart 2: Different Token Pair (WSTETH → WETH)\n');

  for (const protocol of ['odos', 'paraswap', 'kyberswap']) {
    console.log(`\n--- ${protocol.toUpperCase()}: WSTETH → WETH ---`);
    try {
      const result = await executeSwap(
        chain,
        address.base.wsteth,
        address.base.weth,
        ethers.parseUnits('0.00005', 18).toString(),
        signingWallet,
        protocol,
        '0.5',
        false,
        true,
        {
          fromSymbol: 'WSTETH',
          toSymbol: 'WETH',
          fromDecimals: 18,
          toDecimals: 18,
          fromPriceUsd: 3600,
          toPriceUsd: 3087
        }
      );

      console.log(`✅ Success - Tx: ${result.txHash}`);
      console.log(`   Output: ${ethers.formatUnits(result.settledAmount, 18)} WETH`);
      results.push({ test: `${protocol} WSTETH→WETH`, status: 'passed', tx: result.txHash });

      await new Promise(resolve => setTimeout(resolve, 5000));
    } catch (error) {
      console.error(`❌ Failed: ${error.message.substring(0, 100)}`);
      results.push({ test: `${protocol} WSTETH→WETH`, status: 'failed', error: error.message });
    }
  }

  // Test 3: Verify approval reuse (second swap should skip approval)
  console.log('\n\nPart 3: Approval Reuse Test\n');
  console.log('--- Odos: WETH → USDC (Should skip approval) ---');

  try {
    const result = await executeSwap(
      chain,
      address.base.weth,
      address.base.usdc,
      ethers.parseUnits('0.00002', 18).toString(),
      signingWallet,
      'odos',
      '0.5',
      false,
      true, // Will check allowance and skip if sufficient
      {
        fromSymbol: 'WETH',
        toSymbol: 'USDC',
        fromDecimals: 18,
        toDecimals: 6,
        fromPriceUsd: 3087,
        toPriceUsd: 1
      }
    );

    console.log(`✅ Success - Tx: ${result.txHash}`);
    console.log(`   (Check logs above - should say "Token already approved")`);
    results.push({ test: 'Approval reuse', status: 'passed', tx: result.txHash });
  } catch (error) {
    console.error(`❌ Failed: ${error.message.substring(0, 100)}`);
    results.push({ test: 'Approval reuse', status: 'failed', error: error.message });
  }

  // Test 4: Compare all protocols and use best quote
  console.log('\n\nPart 4: All Protocols Comparison Test\n');
  console.log('--- Using ALL protocols: WETH → USDC (compares quotes, selects best, gas accounting via Chainlink) ---');

  try {
    const result = await executeSwap(
      chain,
      address.base.weth,
      address.base.usdc,
      ethers.parseUnits('0.00003', 18).toString(),
      signingWallet,
      null, // null = use all available protocols
      '0.5',
      false,
      true,
      {
        fromSymbol: 'WETH',
        toSymbol: 'USDC',
        fromDecimals: 18,
        toDecimals: 6,
        fromPriceUsd: 3087,
        toPriceUsd: 1,
        // nativeTokenPriceUsd will be fetched from Chainlink automatically
      }
    );

    console.log(`\n✅ Success - Tx: ${result.txHash}`);
    console.log(`   Protocol used: ${result.protocol}`);
    console.log(`   Output: ${ethers.formatUnits(result.settledAmount, 6)} USDC`);
    results.push({ test: 'All protocols comparison', status: 'passed', tx: result.txHash, protocol: result.protocol });

    await new Promise(resolve => setTimeout(resolve, 5000));
  } catch (error) {
    console.error(`❌ Failed: ${error.message.substring(0, 100)}`);
    results.push({ test: 'All protocols comparison', status: 'failed', error: error.message });
  }

  return results;
}

async function main() {
  try {
    console.log('=== Comprehensive Aggregator Test Suite ===\n');

    let quoteResults = [];
    let swapResults = [];

    // Always run quote tests (they're free)
    quoteResults = await runQuoteTests();

    if (!QUOTES_ONLY) {
      swapResults = await runSwapTests();
    } else {
      console.log('\n\n[--quotes-only mode: Skipping swap tests]\n');
    }

    // Summary
    console.log('\n\n' + '='.repeat(80));
    console.log('TEST SUMMARY');
    console.log('='.repeat(80));

    const quotePassed = quoteResults.filter(r => r.status === 'passed').length;
    const swapPassed = swapResults.filter(r => r.status === 'passed').length;

    console.log(`\nQuote Tests: ${quotePassed}/${quoteResults.length} passed`);
    if (!QUOTES_ONLY) {
      console.log(`Swap Tests: ${swapPassed}/${swapResults.length} passed`);
      console.log(`\nTotal: ${quotePassed + swapPassed}/${quoteResults.length + swapResults.length} passed`);
    }

    // Detailed results
    if (quoteResults.some(r => r.status === 'failed') || swapResults.some(r => r.status === 'failed')) {
      console.log('\n❌ Failed Tests:');
      [...quoteResults, ...swapResults]
        .filter(r => r.status === 'failed')
        .forEach(r => {
          console.log(`   - ${r.adapter || r.test}: ${r.error.substring(0, 80)}...`);
        });
    }

    if (swapResults.length > 0) {
      console.log('\n✅ Successful Transactions:');
      swapResults
        .filter(r => r.status === 'passed')
        .forEach(r => {
          console.log(`   - ${r.test}: https://basescan.org/tx/${r.tx}`);
        });
    }

    console.log('\n=== Test Suite Complete ===\n');

  } catch (error) {
    console.error('\n=== Test Suite Failed ===');
    console.error('Error:', error);
    process.exit(1);
  }
}

main();
