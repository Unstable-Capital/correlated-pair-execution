/**
 * Benchmark: Multicall RPC time vs number of sub-calls
 *
 * Tests whether multicall query time scales linearly with the number of sub-calls.
 * Uses simple read operations (balanceOf, getBlockNumber) to isolate RPC overhead.
 *
 * Usage: node test/benchmark/multicallTiming.js [chain]
 * Example: node test/benchmark/multicallTiming.js base
 */

import { createFixtureAddress } from '../fixtures/disposable.js';
import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { rpcUrl } from '../../config/urls.js';

const CHAIN = process.argv[2] || 'base';

// Well-known token addresses for testing (WETH on various chains)
const TEST_TOKENS = {
  base: '0x4200000000000000000000000000000000000006',      // WETH
  mainnet: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',  // WETH
  arbitrum: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', // WETH
};

// Test user address (doesn't need to have balance, just needs to be valid)
const TEST_USER = createFixtureAddress();

// Simple ABIs for test calls
const BALANCE_OF_ABI = ['function balanceOf(address owner) view returns (uint256)'];
const TOTAL_SUPPLY_ABI = ['function totalSupply() view returns (uint256)'];
const DECIMALS_ABI = ['function decimals() view returns (uint8)'];
const SYMBOL_ABI = ['function symbol() view returns (string)'];

// Multicall3 block number call (lightweight)
const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';
const BLOCK_NUMBER_ABI = ['function getBlockNumber() view returns (uint256)'];

/**
 * Generate N test calls for multicall
 */
function generateCalls(n, tokenAddress) {
  const calls = [];

  // Mix of different call types to simulate real usage
  const callTypes = [
    { abi: BALANCE_OF_ABI, method: 'balanceOf', args: [TEST_USER], target: tokenAddress },
    { abi: TOTAL_SUPPLY_ABI, method: 'totalSupply', args: [], target: tokenAddress },
    { abi: DECIMALS_ABI, method: 'decimals', args: [], target: tokenAddress },
    { abi: SYMBOL_ABI, method: 'symbol', args: [], target: tokenAddress },
    { abi: BLOCK_NUMBER_ABI, method: 'getBlockNumber', args: [], target: MULTICALL3_ADDRESS },
  ];

  for (let i = 0; i < n; i++) {
    const callType = callTypes[i % callTypes.length];
    calls.push({
      name: `call-${i}`,
      target: callType.target,
      abi: callType.abi,
      method: callType.method,
      args: callType.args,
    });
  }

  return calls;
}

/**
 * Run a single timing test
 */
async function runTimingTest(provider, numCalls, tokenAddress) {
  const calls = generateCalls(numCalls, tokenAddress);

  const startTime = performance.now();
  const result = await multicall(provider, calls, {
    context: 'Benchmark',
    logErrors: false,
  });
  const endTime = performance.now();

  const elapsed = endTime - startTime;
  const succeeded = result.allSucceeded;
  const failedCount = result.failedNames.length;

  return {
    numCalls,
    elapsedMs: elapsed,
    succeeded,
    failedCount,
    msPerCall: elapsed / numCalls,
  };
}

/**
 * Run benchmark with warmup and multiple iterations
 */
async function runBenchmark(provider, tokenAddress) {
  const callCounts = [1, 2, 5, 10, 20, 30, 50, 75, 100];
  const iterations = 3;

  console.log('='.repeat(70));
  console.log('Multicall Timing Benchmark');
  console.log('='.repeat(70));
  console.log(`Chain: ${CHAIN}`);
  console.log(`Token: ${tokenAddress}`);
  console.log(`Iterations per test: ${iterations}`);
  console.log(`Test sizes: ${callCounts.join(', ')} calls`);
  console.log('');

  // Warmup - single call to establish connection
  console.log('Warming up connection...');
  await runTimingTest(provider, 1, tokenAddress);
  await runTimingTest(provider, 1, tokenAddress);
  console.log('Warmup complete.\n');

  const results = [];

  for (const numCalls of callCounts) {
    const timings = [];

    for (let i = 0; i < iterations; i++) {
      const result = await runTimingTest(provider, numCalls, tokenAddress);
      timings.push(result);

      // Small delay between iterations to avoid rate limiting
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    // Calculate statistics
    const times = timings.map(t => t.elapsedMs);
    const avg = times.reduce((a, b) => a + b, 0) / times.length;
    const min = Math.min(...times);
    const max = Math.max(...times);
    const allSucceeded = timings.every(t => t.succeeded);

    results.push({
      numCalls,
      avgMs: avg,
      minMs: min,
      maxMs: max,
      avgMsPerCall: avg / numCalls,
      allSucceeded,
    });

    console.log(
      `${numCalls.toString().padStart(3)} calls: ` +
      `avg ${avg.toFixed(1).padStart(7)}ms, ` +
      `min ${min.toFixed(1).padStart(7)}ms, ` +
      `max ${max.toFixed(1).padStart(7)}ms, ` +
      `per-call ${(avg / numCalls).toFixed(2).padStart(5)}ms ` +
      `${allSucceeded ? '✓' : '✗'}`
    );
  }

  console.log('');
  console.log('='.repeat(70));
  console.log('Analysis');
  console.log('='.repeat(70));

  // Calculate linear regression to see if time scales linearly
  const n = results.length;
  const sumX = results.reduce((s, r) => s + r.numCalls, 0);
  const sumY = results.reduce((s, r) => s + r.avgMs, 0);
  const sumXY = results.reduce((s, r) => s + r.numCalls * r.avgMs, 0);
  const sumX2 = results.reduce((s, r) => s + r.numCalls * r.numCalls, 0);

  const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);
  const intercept = (sumY - slope * sumX) / n;

  // Calculate R² (coefficient of determination)
  const meanY = sumY / n;
  const ssTotal = results.reduce((s, r) => s + Math.pow(r.avgMs - meanY, 2), 0);
  const ssResidual = results.reduce((s, r) => {
    const predicted = intercept + slope * r.numCalls;
    return s + Math.pow(r.avgMs - predicted, 2);
  }, 0);
  const rSquared = 1 - (ssResidual / ssTotal);

  console.log(`Linear regression: time = ${intercept.toFixed(1)}ms + ${slope.toFixed(2)}ms × numCalls`);
  console.log(`R² = ${rSquared.toFixed(4)} (1.0 = perfect linear fit)`);
  console.log('');
  console.log(`Base overhead (intercept): ${intercept.toFixed(1)}ms`);
  console.log(`Marginal cost per call:    ${slope.toFixed(2)}ms`);
  console.log('');

  // Compare first and last
  const first = results[0];
  const last = results[results.length - 1];
  const timeRatio = last.avgMs / first.avgMs;
  const callRatio = last.numCalls / first.numCalls;

  console.log(`Scaling factor: ${first.numCalls} calls → ${last.numCalls} calls (${callRatio}x)`);
  console.log(`Time scaling:   ${first.avgMs.toFixed(1)}ms → ${last.avgMs.toFixed(1)}ms (${timeRatio.toFixed(1)}x)`);

  if (timeRatio < callRatio * 0.5) {
    console.log('\n→ Multicall scales sub-linearly (good batching efficiency)');
  } else if (timeRatio < callRatio * 1.2) {
    console.log('\n→ Multicall scales roughly linearly with call count');
  } else {
    console.log('\n→ Multicall scales super-linearly (possible overhead issues)');
  }

  console.log('');
  return results;
}

async function main() {
  const tokenAddress = TEST_TOKENS[CHAIN];
  if (!tokenAddress) {
    console.error(`Unknown chain: ${CHAIN}. Supported: ${Object.keys(TEST_TOKENS).join(', ')}`);
    process.exit(1);
  }

  const url = rpcUrl[CHAIN];
  if (!url) {
    console.error(`No RPC URL configured for chain: ${CHAIN}`);
    process.exit(1);
  }

  console.log(`Connecting to ${CHAIN}...`);
  const provider = new ethers.JsonRpcProvider(url);

  // Verify connection
  const blockNumber = await provider.getBlockNumber();
  console.log(`Connected. Current block: ${blockNumber}\n`);

  await runBenchmark(provider, tokenAddress);
}

main().catch(err => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
