/**
 * Aggregator Timing Test
 *
 * Tests quote latency for Odos, ParaSwap, and KyberSwap across different amounts.
 * Runs 6 iterations spaced by ~1 minute to capture time variation.
 */

import { createFixtureAddress } from '../fixtures/disposable.js';
import axios from 'axios';
import fs from 'fs';

const WETH = '0x4200000000000000000000000000000000000006';
const wstETH = '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452';
const userAddr = createFixtureAddress();
const CHAIN_ID = 8453; // Base

const AMOUNTS = [
  { label: '0.1 ETH', wei: '100000000000000000' },
  { label: '1 ETH', wei: '1000000000000000000' },
  { label: '10 ETH', wei: '10000000000000000000' },
  { label: '100 ETH', wei: '100000000000000000000' },
];

const ITERATIONS = 6;
const DELAY_BETWEEN_AMOUNTS_MS = 2000; // 2 seconds between amounts
const DELAY_BETWEEN_ITERATIONS_MS = 60000; // 1 minute between iterations

// Results storage
const results = {
  odos: {},
  paraswap: {},
  kyberswap: {},
};

// Initialize results structure
for (const agg of ['odos', 'paraswap', 'kyberswap']) {
  for (const amount of AMOUNTS) {
    results[agg][amount.label] = [];
  }
}

async function quoteOdos(amount) {
  const start = Date.now();
  try {
    await axios.post('https://api.odos.xyz/sor/quote/v2', {
      chainId: CHAIN_ID,
      inputTokens: [{ tokenAddress: WETH, amount }],
      outputTokens: [{ tokenAddress: wstETH, proportion: 1 }],
      userAddr,
      slippageLimitPercent: 0.5,
      referralCode: 2101375859,
      disableRFQs: true,
      compact: true
    }, {
      headers: { 'Content-Type': 'application/json' },
      timeout: 30000
    });
    return { time: Date.now() - start, success: true };
  } catch (err) {
    return { time: Date.now() - start, success: false, error: err.code || err.message };
  }
}

async function quoteParaSwap(amount) {
  const start = Date.now();
  try {
    // Step 1: Get price
    const priceResp = await axios.get(
      `https://apiv5.paraswap.io/prices/?srcToken=${WETH}&destToken=${wstETH}&amount=${amount}&srcDecimals=18&destDecimals=18&partner=llamaswap&side=SELL&network=${CHAIN_ID}&excludeDEXS=ParaSwapPool,ParaSwapLimitOrders&version=6.2`,
      { timeout: 30000 }
    );

    // Step 2: Build tx
    await axios.post(
      `https://apiv5.paraswap.io/transactions/${CHAIN_ID}?ignoreChecks=true`,
      {
        srcToken: priceResp.data.priceRoute.srcToken,
        srcDecimals: priceResp.data.priceRoute.srcDecimals,
        destToken: priceResp.data.priceRoute.destToken,
        destDecimals: priceResp.data.priceRoute.destDecimals,
        slippage: 50, // 0.5%
        userAddress: userAddr,
        partner: 'llamaswap',
        takeSurplus: true,
        priceRoute: priceResp.data.priceRoute,
        isCapSurplus: true,
        srcAmount: priceResp.data.priceRoute.srcAmount
      },
      {
        headers: { 'Content-Type': 'application/json' },
        timeout: 30000
      }
    );

    return { time: Date.now() - start, success: true };
  } catch (err) {
    return { time: Date.now() - start, success: false, error: err.code || err.message };
  }
}

async function quoteKyberSwap(amount) {
  const start = Date.now();
  try {
    // Step 1: Get routes
    const routeResp = await axios.get(
      `https://aggregator-api.kyberswap.com/base/api/v1/routes?tokenIn=${WETH}&tokenOut=${wstETH}&amountIn=${amount}&gasInclude=true`,
      {
        headers: { 'x-client-id': 'llamaswap' },
        timeout: 30000
      }
    );

    // Step 2: Build tx
    await axios.post(
      'https://aggregator-api.kyberswap.com/base/api/v1/route/build',
      {
        routeSummary: routeResp.data.data.routeSummary,
        sender: userAddr,
        recipient: userAddr,
        slippageTolerance: 50, // 0.5%
        source: 'llamaswap'
      },
      {
        headers: { 'x-client-id': 'llamaswap', 'Content-Type': 'application/json' },
        timeout: 30000
      }
    );

    return { time: Date.now() - start, success: true };
  } catch (err) {
    return { time: Date.now() - start, success: false, error: err.code || err.message };
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function formatTime() {
  return new Date().toISOString().substr(11, 8);
}

async function runIteration(iterNum) {
  console.log(`\n=== Iteration ${iterNum + 1}/${ITERATIONS} at ${formatTime()} ===`);

  for (const amount of AMOUNTS) {
    console.log(`  ${formatTime()} - Testing ${amount.label}...`);

    // Query all aggregators in parallel for this amount
    const [odosResult, paraswapResult, kyberResult] = await Promise.all([
      quoteOdos(amount.wei),
      quoteParaSwap(amount.wei),
      quoteKyberSwap(amount.wei),
    ]);

    results.odos[amount.label].push(odosResult);
    results.paraswap[amount.label].push(paraswapResult);
    results.kyberswap[amount.label].push(kyberResult);

    const odosStr = odosResult.success ? `${odosResult.time}ms` : `FAIL(${odosResult.error})`;
    const paraStr = paraswapResult.success ? `${paraswapResult.time}ms` : `FAIL(${paraswapResult.error})`;
    const kyberStr = kyberResult.success ? `${kyberResult.time}ms` : `FAIL(${kyberResult.error})`;

    console.log(`    Odos: ${odosStr} | ParaSwap: ${paraStr} | KyberSwap: ${kyberStr}`);

    // Wait before next amount
    if (amount !== AMOUNTS[AMOUNTS.length - 1]) {
      await sleep(DELAY_BETWEEN_AMOUNTS_MS);
    }
  }
}

function generateMarkdown() {
  const lines = [];
  lines.push('# Aggregator Quote Timing Analysis');
  lines.push('');
  lines.push(`**Date**: ${new Date().toISOString()}`);
  lines.push(`**Chain**: Base (${CHAIN_ID})`);
  lines.push(`**Pair**: WETH → wstETH`);
  lines.push(`**Iterations**: ${ITERATIONS} (spaced ~1 minute apart)`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');

  // Summary table
  lines.push('| Amount | Aggregator | Min | Max | Avg | Failures |');
  lines.push('|--------|------------|-----|-----|-----|----------|');

  for (const amount of AMOUNTS) {
    for (const agg of ['odos', 'paraswap', 'kyberswap']) {
      const data = results[agg][amount.label];
      const successTimes = data.filter(r => r.success).map(r => r.time);
      const failures = data.filter(r => !r.success).length;

      if (successTimes.length > 0) {
        const min = Math.min(...successTimes);
        const max = Math.max(...successTimes);
        const avg = Math.round(successTimes.reduce((a, b) => a + b, 0) / successTimes.length);
        lines.push(`| ${amount.label} | ${agg} | ${min}ms | ${max}ms | ${avg}ms | ${failures}/${ITERATIONS} |`);
      } else {
        lines.push(`| ${amount.label} | ${agg} | - | - | - | ${failures}/${ITERATIONS} |`);
      }
    }
  }

  lines.push('');
  lines.push('## Detailed Results');
  lines.push('');

  // Detailed results per aggregator
  for (const agg of ['odos', 'paraswap', 'kyberswap']) {
    lines.push(`### ${agg.charAt(0).toUpperCase() + agg.slice(1)}`);
    lines.push('');
    lines.push('| Amount | Times (ms) | Avg |');
    lines.push('|--------|------------|-----|');

    for (const amount of AMOUNTS) {
      const data = results[agg][amount.label];
      const timesStr = data.map(r => r.success ? r.time : 'FAIL').join(', ');
      const successTimes = data.filter(r => r.success).map(r => r.time);
      const avg = successTimes.length > 0
        ? Math.round(successTimes.reduce((a, b) => a + b, 0) / successTimes.length) + 'ms'
        : '-';
      lines.push(`| ${amount.label} | [${timesStr}] | ${avg} |`);
    }
    lines.push('');
  }

  lines.push('## Raw Data');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(results, null, 2));
  lines.push('```');

  return lines.join('\n');
}

async function main() {
  console.log('=== Aggregator Timing Test ===');
  console.log(`Testing: Odos, ParaSwap, KyberSwap`);
  console.log(`Amounts: ${AMOUNTS.map(a => a.label).join(', ')}`);
  console.log(`Iterations: ${ITERATIONS} (spaced ~1 minute apart)`);
  console.log(`Total estimated time: ~${ITERATIONS} minutes`);
  console.log('');

  for (let i = 0; i < ITERATIONS; i++) {
    await runIteration(i);

    // Wait before next iteration (except for last one)
    if (i < ITERATIONS - 1) {
      console.log(`  Waiting ${DELAY_BETWEEN_ITERATIONS_MS / 1000}s before next iteration...`);
      await sleep(DELAY_BETWEEN_ITERATIONS_MS);
    }
  }

  console.log('\n=== Test Complete ===');
  console.log('Generating report...');

  const markdown = generateMarkdown();
  const outputPath = './test/swapTiming/aggregatorTimingResults.md';
  fs.writeFileSync(outputPath, markdown);

  console.log(`Report saved to: ${outputPath}`);
}

main().catch(console.error);
