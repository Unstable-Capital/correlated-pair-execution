/**
 * Flash Loan Manual Test
 *
 * This test file allows you to:
 * 1. Test quote fetching and comparison (no contract needed)
 * 2. Simulate flash loan operations (no contract needed)
 * 3. Execute actual flash loan operations (requires deployed contract)
 *
 * Usage:
 *   node leverage/flashLoan/test/testFlashLoan.js [command]
 *
 * Commands:
 *   quote     - Test quote fetching only
 *   simulate  - Simulate leverage operation
 *   execute   - Execute actual flash loan (requires contract)
 */

import { createFixtureAddress } from '../../../test/fixtures/disposable.js';
import { ethers } from 'ethers';
import { getOptimizedQuote, getContractSwapParams, encodeMorphoMarketParams } from '../quoteHelper.js';
import { FlashLoanExecutor, FlashLoanProvider, LendingProtocol, simulateLeverage } from '../executor.js';
import { buildSigningWallet, buildProvider } from '../../../services/utils.js';
import { address } from '../../../config/addressConfig.js';

const quoteRecipient = createFixtureAddress();

// ============================================================
// CONFIGURATION - Modify these for your test
// ============================================================

const CONFIG = {
  // Chain to test on
  chain: 'base',

  // Wallet index from .env
  walletIndex: 0,

  // Token addresses (Base mainnet)
  tokens: {
    WETH: '0x4200000000000000000000000000000000000006',
    wstETH: '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452',
    USDC: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
  },

  // Token metadata for USD calculations
  tokenMeta: {
    WETH: { decimals: 18, symbol: 'WETH', priceUsd: 3000 },
    wstETH: { decimals: 18, symbol: 'wstETH', priceUsd: 3600 },
    USDC: { decimals: 6, symbol: 'USDC', priceUsd: 1 }
  },

  // Flash loan executor contract address (set after deployment)
  executorAddress: null, // e.g., '0x...'

  // Known addresses on Base
  balancerVault: '0xBA12222222228d8Ba445958a75a0704d566BF2C8',
  aavePool: address.base?.aave?.poolProxy || '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',

  // Test parameters
  testFlashLoanAmountEth: '0.001', // Small amount for testing
};

// ============================================================
// TEST FUNCTIONS
// ============================================================

/**
 * Test 1: Quote Fetching
 *
 * Tests the quote helper without any contract interaction.
 * Useful for verifying aggregator integration.
 */
async function testQuoteFetching() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST: Quote Fetching');
  console.log('='.repeat(60) + '\n');

  const provider = buildProvider(CONFIG.chain);
  const amount = ethers.parseEther(CONFIG.testFlashLoanAmountEth);

  console.log(`Testing quote for ${CONFIG.testFlashLoanAmountEth} WETH → wstETH on ${CONFIG.chain}\n`);

  try {
    const quoteResult = await getOptimizedQuote({
      chain: CONFIG.chain,
      fromToken: CONFIG.tokens.WETH,
      toToken: CONFIG.tokens.wstETH,
      amount: amount.toString(),
      recipient: CONFIG.executorAddress || quoteRecipient, // Dummy if no contract
      protocols: null, // Use all available
      slippage: 0.5,
      provider: provider,
      meta: {
        fromDecimals: CONFIG.tokenMeta.WETH.decimals,
        fromSymbol: CONFIG.tokenMeta.WETH.symbol,
        fromPriceUsd: CONFIG.tokenMeta.WETH.priceUsd,
        toDecimals: CONFIG.tokenMeta.wstETH.decimals,
        toSymbol: CONFIG.tokenMeta.wstETH.symbol,
        toPriceUsd: CONFIG.tokenMeta.wstETH.priceUsd
      }
    });

    console.log('\n--- Best Quote ---');
    console.log(`Protocol: ${quoteResult.best.protocol}`);
    console.log(`Expected Output: ${ethers.formatEther(quoteResult.best.amountReturned)} wstETH`);
    console.log(`Min Output: ${ethers.formatEther(quoteResult.best.minOutputAmount)} wstETH`);
    console.log(`Router: ${quoteResult.best.routerAddress}`);
    console.log(`Calldata length: ${quoteResult.best.calldata.length} bytes`);
    console.log(`Estimated Gas: ${quoteResult.best.estimatedGas}`);
    console.log(`Slippage: ${quoteResult.best.slippage}%`);

    console.log('\n--- Contract-Ready Params ---');
    const contractParams = getContractSwapParams(quoteResult.best);
    console.log(JSON.stringify(contractParams, null, 2));

    console.log('\n✅ Quote fetching test passed!');
    return quoteResult;

  } catch (error) {
    console.error('\n❌ Quote fetching failed:', error.message);
    throw error;
  }
}

/**
 * Test 2: Simulate Leverage
 *
 * Simulates a leverage operation without executing.
 * Shows all the parameters that would be sent to the contract.
 */
async function testSimulateLeverage() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST: Simulate Leverage');
  console.log('='.repeat(60) + '\n');

  const provider = buildProvider(CONFIG.chain);
  const flashLoanAmount = ethers.parseEther(CONFIG.testFlashLoanAmountEth);

  console.log(`Simulating leverage: Flash loan ${CONFIG.testFlashLoanAmountEth} WETH, supply as wstETH\n`);

  try {
    const simulation = await simulateLeverage({
      chain: CONFIG.chain,
      flashLoanProvider: FlashLoanProvider.BALANCER,
      lendingProtocol: LendingProtocol.AAVE,
      borrowToken: CONFIG.tokens.WETH,
      collateralToken: CONFIG.tokens.wstETH,
      flashLoanAmount: flashLoanAmount.toString(),
      contractAddress: CONFIG.executorAddress || quoteRecipient,
      provider: provider,
      swapMeta: {
        fromDecimals: CONFIG.tokenMeta.WETH.decimals,
        fromSymbol: CONFIG.tokenMeta.WETH.symbol,
        fromPriceUsd: CONFIG.tokenMeta.WETH.priceUsd,
        toDecimals: CONFIG.tokenMeta.wstETH.decimals,
        toSymbol: CONFIG.tokenMeta.wstETH.symbol,
        toPriceUsd: CONFIG.tokenMeta.wstETH.priceUsd
      }
    });

    console.log('\n--- Simulation Result ---');
    console.log(`Operation: ${simulation.operation}`);
    console.log(`Flash Loan Provider: ${simulation.flashLoanProvider}`);
    console.log(`Lending Protocol: ${simulation.lendingProtocol}`);
    console.log(`Flash Loan Amount: ${ethers.formatEther(simulation.flashLoanAmount)} WETH`);

    console.log('\n--- Best Swap Quote ---');
    console.log(`Protocol: ${simulation.quote.protocol}`);
    console.log(`Expected Collateral: ${ethers.formatEther(simulation.quote.expectedOutput)} wstETH`);
    console.log(`Min Collateral: ${ethers.formatEther(simulation.quote.minOutput)} wstETH`);
    console.log(`Slippage: ${simulation.quote.slippage}%`);

    console.log('\n--- Contract Call Parameters ---');
    console.log(JSON.stringify(simulation.contractParams, (key, value) =>
      typeof value === 'bigint' ? value.toString() : value
    , 2));

    console.log('\n✅ Simulation test passed!');
    return simulation;

  } catch (error) {
    console.error('\n❌ Simulation failed:', error.message);
    throw error;
  }
}

/**
 * Test 3: Execute Flash Loan Leverage
 *
 * Actually executes a flash loan operation.
 * REQUIRES: Deployed contract and sufficient collateral/approvals.
 */
async function testExecuteLeverage() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST: Execute Flash Loan Leverage');
  console.log('='.repeat(60) + '\n');

  if (!CONFIG.executorAddress) {
    console.log('❌ No executor contract address configured!');
    console.log('   Set CONFIG.executorAddress after deploying the contract.');
    console.log('   Run with --simulate first to test without deployment.\n');
    return;
  }

  const signingWallet = buildSigningWallet(CONFIG.chain, CONFIG.walletIndex);
  const flashLoanAmount = ethers.parseEther(CONFIG.testFlashLoanAmountEth);

  console.log(`Wallet: ${signingWallet.address}`);
  console.log(`Contract: ${CONFIG.executorAddress}`);
  console.log(`Flash Loan: ${CONFIG.testFlashLoanAmountEth} WETH\n`);

  try {
    const executor = new FlashLoanExecutor(CONFIG.executorAddress, signingWallet);

    // Verify contract info
    const info = await executor.getInfo();
    console.log('--- Contract Info ---');
    console.log(`Owner: ${info.owner}`);
    console.log(`Balancer Vault: ${info.balancerVault}`);
    console.log(`Aave Pool: ${info.aavePool}`);

    // Check if we're the owner
    if (info.owner.toLowerCase() !== signingWallet.address.toLowerCase()) {
      throw new Error(`Wallet ${signingWallet.address} is not contract owner ${info.owner}`);
    }

    console.log('\n⚠️  About to execute real transaction!');
    console.log('   Press Ctrl+C within 5 seconds to cancel...\n');
    await new Promise(resolve => setTimeout(resolve, 5000));

    // Execute leverage
    const result = await executor.leverage({
      chain: CONFIG.chain,
      flashLoanProvider: FlashLoanProvider.BALANCER,
      lendingProtocol: LendingProtocol.AAVE,
      borrowToken: CONFIG.tokens.WETH,
      collateralToken: CONFIG.tokens.wstETH,
      flashLoanAmount: flashLoanAmount.toString(),
      swapMeta: {
        fromDecimals: CONFIG.tokenMeta.WETH.decimals,
        fromSymbol: CONFIG.tokenMeta.WETH.symbol,
        fromPriceUsd: CONFIG.tokenMeta.WETH.priceUsd,
        toDecimals: CONFIG.tokenMeta.wstETH.decimals,
        toSymbol: CONFIG.tokenMeta.wstETH.symbol,
        toPriceUsd: CONFIG.tokenMeta.wstETH.priceUsd
      }
    });

    console.log('\n✅ Flash loan leverage executed successfully!');
    console.log(`Transaction: ${result.txHash}`);
    console.log(`Block: ${result.receipt.blockNumber}`);
    console.log(`Gas Used: ${result.receipt.gasUsed.toString()}`);

    return result;

  } catch (error) {
    console.error('\n❌ Execution failed:', error.message);
    throw error;
  }
}

/**
 * Test 4: Quote Multiple Pairs
 *
 * Tests quotes for different token pairs to verify aggregator coverage.
 */
async function testMultiplePairs() {
  console.log('\n' + '='.repeat(60));
  console.log('TEST: Multiple Token Pairs');
  console.log('='.repeat(60) + '\n');

  const provider = buildProvider(CONFIG.chain);
  const amount = ethers.parseEther('0.01');

  const pairs = [
    { from: 'WETH', to: 'wstETH' },
    { from: 'wstETH', to: 'WETH' },
    { from: 'WETH', to: 'USDC' },
    { from: 'USDC', to: 'WETH' }
  ];

  for (const pair of pairs) {
    console.log(`\nTesting ${pair.from} → ${pair.to}...`);

    const fromToken = CONFIG.tokens[pair.from];
    const toToken = CONFIG.tokens[pair.to];
    const fromMeta = CONFIG.tokenMeta[pair.from];
    const toMeta = CONFIG.tokenMeta[pair.to];

    // Adjust amount for USDC (6 decimals)
    const testAmount = pair.from === 'USDC'
      ? ethers.parseUnits('10', 6).toString()
      : amount.toString();

    try {
      const result = await getOptimizedQuote({
        chain: CONFIG.chain,
        fromToken,
        toToken,
        amount: testAmount,
        recipient: quoteRecipient,
        slippage: 0.5,
        provider,
        meta: {
          fromDecimals: fromMeta.decimals,
          fromSymbol: fromMeta.symbol,
          fromPriceUsd: fromMeta.priceUsd,
          toDecimals: toMeta.decimals,
          toSymbol: toMeta.symbol,
          toPriceUsd: toMeta.priceUsd
        }
      });

      const inputFormatted = pair.from === 'USDC'
        ? ethers.formatUnits(testAmount, 6)
        : ethers.formatEther(testAmount);
      const outputFormatted = ethers.formatUnits(result.best.amountReturned, toMeta.decimals);

      console.log(`  ✅ ${inputFormatted} ${pair.from} → ${outputFormatted} ${pair.to} via ${result.best.protocol}`);

    } catch (error) {
      console.log(`  ❌ Failed: ${error.message}`);
    }
  }

  console.log('\n✅ Multiple pairs test completed!');
}

// ============================================================
// MAIN
// ============================================================

async function main() {
  const command = process.argv[2] || 'quote';

  console.log('\n' + '█'.repeat(60));
  console.log('  FLASH LOAN TEST SUITE');
  console.log('█'.repeat(60));
  console.log(`\nChain: ${CONFIG.chain}`);
  console.log(`Command: ${command}`);
  console.log(`Test Amount: ${CONFIG.testFlashLoanAmountEth} ETH`);

  try {
    switch (command) {
      case 'quote':
        await testQuoteFetching();
        break;

      case 'simulate':
        await testSimulateLeverage();
        break;

      case 'execute':
        await testExecuteLeverage();
        break;

      case 'pairs':
        await testMultiplePairs();
        break;

      case 'all':
        await testQuoteFetching();
        await testSimulateLeverage();
        await testMultiplePairs();
        break;

      default:
        console.log(`\nUnknown command: ${command}`);
        console.log('\nAvailable commands:');
        console.log('  quote     - Test quote fetching');
        console.log('  simulate  - Simulate leverage operation');
        console.log('  execute   - Execute actual flash loan');
        console.log('  pairs     - Test multiple token pairs');
        console.log('  all       - Run all tests (except execute)');
    }

    console.log('\n' + '='.repeat(60));
    console.log('TEST COMPLETE');
    console.log('='.repeat(60) + '\n');

  } catch (error) {
    console.error('\n' + '='.repeat(60));
    console.error('TEST FAILED');
    console.error('='.repeat(60));
    console.error(error);
    process.exit(1);
  }
}

main();
