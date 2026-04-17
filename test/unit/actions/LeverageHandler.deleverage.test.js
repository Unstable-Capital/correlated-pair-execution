import { describe, it, mock, beforeEach } from 'node:test';
import assert from 'node:assert';

const flashLoanFns = {
  flashLoanDeleverage: mock.fn(async () => ({ txHash: '0xabc' })),
  flashLoanDeleverageAndSupply: mock.fn(async () => ({ txHash: '0xdef' })),
  flashLoanLeverage: mock.fn(async () => ({})),
  flashLoanWithdrawAndLeverage: mock.fn(async () => ({})),
};
mock.module('../../../leverage/flashLoanLeverage.js', { namedExports: flashLoanFns });
mock.module('../../../leverage/flashLoan/index.js', {
  namedExports: { useFlashLoan: () => true },
});

const { LeverageHandler } = await import('../../../services/actions/LeverageHandler.js');

function makeContext(bestEarning = {}) {
  return {
    tokenService: { getSymbol: (slot) => slot === 'token0' ? 'USDC' : 'savUSD' },
    signer: { address: '0x1234' },
    lendingProviderManager: {
      bestMarkets: {
        bestBorrow: { token0: { id: 'aave' }, token1: { id: 'aave' } },
        bestEarning,
      },
    },
    chain: 'mainnet',
    cfg: {
      flashLoan: 'both',
      flashLoanExecutor: { contractAddress: '0xexec' },
      slippageMethod: 'dynamic',
      meanPrice: 1.0,
      executionSignalBpsDiff: -50,
      thresholdMethod: 'bps',
      signalBps: 10,
      poolAddress: '0xpool',
      pairIndex: 0,
    },
    approveToken: false,
    signalPrice: 1.0,
    signal: 'TOKEN1_MEAN_REVERT',
    successfulTxHashes: [],
    gasFetchPromise: Promise.resolve({ maxFeePerGas: 1000000000n, maxPriorityFeePerGas: 100000000n }),
    nativeTokenPriceUsdPromise: Promise.resolve(3000),
  };
}

describe('LeverageHandler deleverage fallback', () => {
  beforeEach(() => {
    flashLoanFns.flashLoanDeleverage.mock.resetCalls();
    flashLoanFns.flashLoanDeleverageAndSupply.mock.resetCalls();
  });

  it('CLOSE_LONG_TOKEN0_AND_SUPPLY with no token1 earning falls back to plain deleverage', async () => {
    const handler = new LeverageHandler();
    const context = makeContext({});
    const warnMock = mock.method(console, 'warn');

    await handler.execute('CLOSE_LONG_TOKEN0_AND_SUPPLY', context);

    assert.strictEqual(flashLoanFns.flashLoanDeleverage.mock.callCount(), 1);
    assert.strictEqual(flashLoanFns.flashLoanDeleverageAndSupply.mock.callCount(), 0);

    const warnMessages = warnMock.mock.calls.map(c => c.arguments[0]);
    assert.ok(warnMessages.some(m => m.includes('falling back to plain deleverage')));
    warnMock.mock.restore();
  });

  it('CLOSE_LONG_TOKEN1_AND_SUPPLY with token0 earning present uses combined path', async () => {
    const handler = new LeverageHandler();
    const context = makeContext({ token0: { id: 'morpho-lulo' } });

    await handler.execute('CLOSE_LONG_TOKEN1_AND_SUPPLY', context);

    assert.strictEqual(flashLoanFns.flashLoanDeleverageAndSupply.mock.callCount(), 1);
    assert.strictEqual(flashLoanFns.flashLoanDeleverage.mock.callCount(), 0);
  });

  it('CLOSE_LONG_TOKEN1_AND_SUPPLY with no token0 earning falls back to plain deleverage', async () => {
    const handler = new LeverageHandler();
    const context = makeContext({});
    const warnMock = mock.method(console, 'warn');

    await handler.execute('CLOSE_LONG_TOKEN1_AND_SUPPLY', context);

    assert.strictEqual(flashLoanFns.flashLoanDeleverage.mock.callCount(), 1);
    assert.strictEqual(flashLoanFns.flashLoanDeleverageAndSupply.mock.callCount(), 0);

    const warnMessages = warnMock.mock.calls.map(c => c.arguments[0]);
    assert.ok(warnMessages.some(m => m.includes('falling back to plain deleverage')));
    warnMock.mock.restore();
  });

  it('CLOSE_LONG_TOKEN0 (non-combined) uses plain deleverage without earning check', async () => {
    const handler = new LeverageHandler();
    const context = makeContext({});
    const warnMock = mock.method(console, 'warn');

    await handler.execute('CLOSE_LONG_TOKEN0', context);

    assert.strictEqual(flashLoanFns.flashLoanDeleverage.mock.callCount(), 1);
    assert.strictEqual(flashLoanFns.flashLoanDeleverageAndSupply.mock.callCount(), 0);

    const warnMessages = warnMock.mock.calls.map(c => c.arguments[0]);
    assert.ok(!warnMessages.some(m => m.includes('falling back to plain deleverage')));
    warnMock.mock.restore();
  });
});
