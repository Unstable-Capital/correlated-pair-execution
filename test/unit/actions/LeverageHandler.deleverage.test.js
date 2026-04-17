/**
 * Unit tests for LeverageHandler deleverage fallback when earning provider is missing.
 *
 * Tests that _executeDeleverage falls back to plain flashLoanDeleverage (non-combined)
 * when combined=true but no earning provider exists for the supply slot.
 *
 * Run with: node --experimental-test-module-mocks --test test/unit/actions/LeverageHandler.deleverage.test.js
 */

import { test, mock } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

if (typeof mock.module !== 'function') {
  console.log('# Skipping: requires --experimental-test-module-mocks');
  process.exit(0);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../../..');
const toURL = (rel) => pathToFileURL(path.resolve(projectRoot, rel)).href;

let lastCalledFn = null;

mock.module(toURL('leverage/flashLoanLeverage.js'), {
  namedExports: {
    flashLoanDeleverage: async () => { lastCalledFn = 'deleverage'; return { txHash: '0xdel' }; },
    flashLoanDeleverageAndSupply: async () => { lastCalledFn = 'deleverageAndSupply'; return { txHash: '0xdas' }; },
    flashLoanLeverage: async () => ({ txHash: '0xlev' }),
    flashLoanWithdrawAndLeverage: async () => ({ txHash: '0xwal' }),
  },
});

mock.module(toURL('leverage/flashLoan/index.js'), {
  namedExports: { useFlashLoan: () => true },
});

mock.module(toURL('leverage/operations.js'), {
  namedExports: {
    leverage: async () => ({}),
    deleverage: async () => ({}),
  },
});

const { LeverageHandler } = await import(toURL('services/actions/LeverageHandler.js'));
const { Action } = await import(toURL('services/constants.js'));

function makeContext(earningOverrides = {}) {
  return {
    tokenService: { getSymbol: (slot) => slot === 'token0' ? 'USDC' : 'savUSD' },
    signer: {},
    lendingProviderManager: {
      bestMarkets: {
        bestBorrow: {},
        bestEarning: { token0: { id: 'earning-usdc' }, ...earningOverrides },
      },
    },
    chain: 'mainnet',
    cfg: {
      flashLoanExecutor: { contractAddress: '0xabcd' },
      flashLoan: 'both',
      slippageMethod: 'targetBps',
      meanPrice: 1.0,
      estimateGas: false,
      pairIndex: 0,
    },
    signalPrice: 1.0,
    signal: 'TOKEN0_MEAN_REVERT',
    successfulTxHashes: [],
  };
}

test('CLOSE_LONG_TOKEN0_AND_SUPPLY: falls back to plain deleverage when token1 earning is missing', async () => {
  lastCalledFn = null;
  const handler = new LeverageHandler();
  const context = makeContext(); // token0 has earning, token1 does NOT

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    await handler.execute(Action.CLOSE_LONG_TOKEN0_AND_SUPPLY, context);
  } finally {
    console.warn = origWarn;
  }

  assert.strictEqual(lastCalledFn, 'deleverage', 'should call flashLoanDeleverage (not combined)');
  assert.ok(
    warnings.some(w => w.includes('falling back to plain deleverage')),
    'should log fallback warning',
  );
});

test('CLOSE_LONG_TOKEN1_AND_SUPPLY: uses combined path when token0 earning exists', async () => {
  lastCalledFn = null;
  const handler = new LeverageHandler();
  const context = makeContext(); // token0 has earning

  await handler.execute(Action.CLOSE_LONG_TOKEN1_AND_SUPPLY, context);

  assert.strictEqual(lastCalledFn, 'deleverageAndSupply', 'should call flashLoanDeleverageAndSupply');
});

test('CLOSE_LONG_TOKEN1_AND_SUPPLY: falls back when token0 earning is also missing', async () => {
  lastCalledFn = null;
  const handler = new LeverageHandler();
  const context = makeContext({ token0: undefined }); // no earning for either token

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    await handler.execute(Action.CLOSE_LONG_TOKEN1_AND_SUPPLY, context);
  } finally {
    console.warn = origWarn;
  }

  assert.strictEqual(lastCalledFn, 'deleverage', 'should call flashLoanDeleverage (not combined)');
  assert.ok(
    warnings.some(w => w.includes('falling back to plain deleverage')),
    'should log fallback warning',
  );
});

test('CLOSE_LONG_TOKEN0: non-combined deleverage is unaffected', async () => {
  lastCalledFn = null;
  const handler = new LeverageHandler();
  const context = makeContext(); // earning exists but irrelevant for non-combined

  await handler.execute(Action.CLOSE_LONG_TOKEN0, context);

  assert.strictEqual(lastCalledFn, 'deleverage', 'should call flashLoanDeleverage');
});
