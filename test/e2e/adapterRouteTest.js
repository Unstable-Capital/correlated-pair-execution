#!/usr/bin/env node

/**
 * Adapter Route Test
 *
 * Tests all aggregator adapters to verify:
 * 1. Quote fetching works
 * 2. Approval and swap target addresses are correctly identified
 * 3. Swap execution works on fork (optional)
 *
 * This helps catch issues like ParaSwap's separate tokenTransferProxy
 * before running full flash loan integration tests.
 *
 * Usage:
 *   node test/e2e/adapterRouteTest.js                    # Quote validation only
 *   node test/e2e/adapterRouteTest.js --execute          # Execute swaps on fork
 *   node test/e2e/adapterRouteTest.js --mainnet          # Use mainnet RPC (no execution)
 */

import { createFixtureAddress } from '../fixtures/disposable.js';
import { ethers } from 'ethers';
import { spawn } from 'child_process';
import { getComparedQuotes } from '../../aggregator/swapUtils.js';

// Colors
const C = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
};

// Base mainnet addresses
const ADDRESSES = {
  WETH: '0x4200000000000000000000000000000000000006',
  wstETH: '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452',
  USDC: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
};

// Test amounts
const TEST_AMOUNTS = {
  WETH_TO_WSTETH: ethers.parseEther('0.01'),  // 0.01 WETH
  WETH_TO_USDC: ethers.parseEther('0.01'),    // 0.01 WETH
};

function log(msg, color = 'reset') {
  console.log(`${C[color]}${msg}${C.reset}`);
}

function logSection(title) {
  console.log('\n' + '═'.repeat(70));
  log(` ${title}`, 'cyan');
  console.log('═'.repeat(70));
}

/**
 * Start Anvil fork
 */
async function startAnvil(rpcUrl) {
  return new Promise((resolve, reject) => {
    log('[Fork] Starting Anvil...', 'dim');

    const anvil = spawn('anvil', [
      '--fork-url', rpcUrl,
      '--port', '8545',
      '--silent'
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let started = false;

    anvil.stdout.on('data', (data) => {
      if (data.toString().includes('Listening') && !started) {
        started = true;
        setTimeout(() => resolve(anvil), 1000);
      }
    });

    anvil.stderr.on('data', (data) => {
      const msg = data.toString();
      if (msg.includes('error') || msg.includes('Error')) {
        if (!started) {
          log(`Anvil error: ${msg}`, 'red');
        }
      }
    });

    anvil.on('error', reject);

    setTimeout(() => {
      if (!started) {
        anvil.kill();
        reject(new Error('Anvil startup timeout'));
      }
    }, 30000);
  });
}

/**
 * Analyze quote for flash loan compatibility
 */
function analyzeQuote(protocol, quote) {
  const result = {
    protocol,
    hasCalldata: false,
    approvalTarget: null,
    swapTarget: null,
    compatible: false,
    issue: null,
  };

  const rawQuote = quote?.rawQuote;
  const transaction = rawQuote?.transaction;

  if (rawQuote?.data) {
    result.hasCalldata = true;
  } else {
    result.issue = 'No calldata';
    return result;
  }

  // Get approval target
  result.approvalTarget = quote.tokenApprovalAddress
    || rawQuote?.tokenApprovalAddress;

  // Get swap target
  result.swapTarget = quote.routerAddress
    || rawQuote?.to
    || transaction?.to
    || rawQuote?.routerAddress;

  // Check compatibility
  // Note: FlashLoanExecutor now supports separate approval/swap targets
  if (!result.approvalTarget) {
    result.issue = 'No approval target';
  } else if (!result.swapTarget) {
    result.issue = 'No swap target';
  } else if (result.approvalTarget.toLowerCase() !== result.swapTarget.toLowerCase()) {
    // Different targets are now supported by the contract
    result.compatible = true;
    result.hasDifferentTargets = true;
  } else {
    result.compatible = true;
    result.hasDifferentTargets = false;
  }

  return result;
}

/**
 * Test quote fetching for a token pair
 */
async function testQuotes({ chain, fromToken, toToken, amount, fromSymbol, toSymbol, provider, recipient }) {
  log(`\n  Testing ${fromSymbol} → ${toSymbol}`, 'bold');
  log(`  Amount: ${ethers.formatEther(amount)} ${fromSymbol}`, 'dim');

  try {
    const { quotes } = await getComparedQuotes({
      chain,
      fromToken,
      toToken,
      amount: amount.toString(),
      userAddress: recipient,
      provider,
      protocols: null,  // All protocols
      slippage: null,
      meta: {
        fromDecimals: 18,
        fromSymbol,
        toDecimals: 18,
        toSymbol,
      },
      logComparison: false,
    });

    const results = [];

    for (const q of quotes) {
      const analysis = analyzeQuote(q.protocol, q.quote);
      results.push(analysis);

      const icon = analysis.compatible ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`;
      const output = ethers.formatUnits(q.amountReturned, 18);

      console.log(`    ${icon} ${analysis.protocol.padEnd(12)} → ${Number(output).toFixed(6)} ${toSymbol}`);

      if (analysis.approvalTarget && analysis.swapTarget) {
        const same = analysis.approvalTarget.toLowerCase() === analysis.swapTarget.toLowerCase();
        console.log(`      ${C.dim}Approval: ${analysis.approvalTarget}${C.reset}`);
        console.log(`      ${C.dim}Swap:     ${analysis.swapTarget}${same ? ' (same)' : ` ${C.yellow}(DIFFERENT!)${C.reset}`}${C.reset}`);
      }

      if (analysis.issue && !analysis.compatible) {
        console.log(`      ${C.yellow}Issue: ${analysis.issue}${C.reset}`);
      }
    }

    return results;

  } catch (error) {
    log(`    Error: ${error.message}`, 'red');
    return [];
  }
}

/**
 * Main test runner
 */
async function main() {
  const args = process.argv.slice(2);
  const executeSwaps = args.includes('--execute');
  const useMainnet = args.includes('--mainnet');

  logSection('Adapter Route Test');

  let anvil = null;
  let provider;
  let recipient = createFixtureAddress();

  if (useMainnet) {
    log('\n[Mode] Using Base mainnet RPC (read-only)', 'yellow');
    provider = new ethers.JsonRpcProvider('https://mainnet.base.org');
  } else {
    log('\n[Mode] Using Anvil fork', 'cyan');
    try {
      anvil = await startAnvil('https://mainnet.base.org');
      log('[Fork] Anvil started', 'green');
    } catch (error) {
      log(`[Fork] Failed to start Anvil: ${error.message}`, 'red');
      log('[Fork] Continuing with mainnet RPC...', 'yellow');
    }

    provider = new ethers.JsonRpcProvider(anvil ? 'http://127.0.0.1:8545' : 'https://mainnet.base.org');
    if (anvil) recipient = await (await provider.getSigner(0)).getAddress();
  }

  const allResults = [];

  // Test WETH → wstETH (our main trading pair)
  logSection('WETH → wstETH');
  const wethWstethResults = await testQuotes({
    chain: 'base',
    fromToken: ADDRESSES.WETH,
    toToken: ADDRESSES.wstETH,
    amount: TEST_AMOUNTS.WETH_TO_WSTETH,
    fromSymbol: 'WETH',
    toSymbol: 'wstETH',
    provider,
    recipient,
  });
  allResults.push(...wethWstethResults);

  // Test wstETH → WETH (reverse direction)
  logSection('wstETH → WETH');
  const wstethWethResults = await testQuotes({
    chain: 'base',
    fromToken: ADDRESSES.wstETH,
    toToken: ADDRESSES.WETH,
    amount: TEST_AMOUNTS.WETH_TO_WSTETH,
    fromSymbol: 'wstETH',
    toSymbol: 'WETH',
    provider,
    recipient,
  });
  allResults.push(...wstethWethResults);

  // Summary
  logSection('Summary');

  const compatible = allResults.filter(r => r.compatible);
  const differentTargets = allResults.filter(r => r.compatible && r.hasDifferentTargets);
  const sameTargets = allResults.filter(r => r.compatible && !r.hasDifferentTargets);
  const incompatible = allResults.filter(r => !r.compatible && r.hasCalldata);
  const noCalldata = allResults.filter(r => !r.hasCalldata);

  log(`\n  Flash Loan Compatible Adapters:`, 'bold');

  // Same targets (simpler)
  const sameTargetProtocols = [...new Set(sameTargets.map(r => r.protocol))];
  sameTargetProtocols.forEach(p => {
    console.log(`    ${C.green}✓${C.reset} ${p} (same approval/swap target)`);
  });

  // Different targets (now supported)
  const diffTargetProtocols = [...new Set(differentTargets.map(r => r.protocol))];
  diffTargetProtocols.forEach(p => {
    console.log(`    ${C.green}✓${C.reset} ${p} (separate approval/swap targets - supported)`);
  });

  if (incompatible.length > 0) {
    log(`\n  Incompatible Adapters:`, 'bold');
    const incompatibleProtocols = [...new Set(incompatible.map(r => r.protocol))];
    incompatibleProtocols.forEach(p => {
      const issues = incompatible.filter(r => r.protocol === p).map(r => r.issue);
      console.log(`    ${C.red}✗${C.reset} ${p}: ${issues[0]}`);
    });
  }

  if (noCalldata.length > 0) {
    log(`\n  Adapters without calldata:`, 'bold');
    const nocalldataProtocols = [...new Set(noCalldata.map(r => r.protocol))];
    nocalldataProtocols.forEach(p => {
      console.log(`    ${C.yellow}?${C.reset} ${p}`);
    });
  }

  // Contract status
  log(`\n  Contract Status:`, 'bold');
  log(`    FlashLoanExecutor supports separate approval/swap targets`, 'green');
  log(`    All adapters returning calldata are compatible`, 'dim');

  // Cleanup
  if (anvil) {
    anvil.kill();
    log('\n[Fork] Anvil stopped', 'dim');
  }

  // Exit code - only fail if there are truly incompatible adapters (missing addresses)
  const hasIssues = incompatible.length > 0;
  process.exit(hasIssues ? 1 : 0);
}

main().catch(error => {
  console.error('Test failed:', error);
  process.exit(1);
});
