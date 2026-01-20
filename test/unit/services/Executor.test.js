/**
 * Unit Tests: Executor
 *
 * Tests the orchestrator that wires components together and handles event flow.
 *
 * Run: node --test test/unit/services/Executor.test.js
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import EventEmitter from 'events';

import { Executor } from '../../../services/executor.js';

// Mock factories
function createMockDataStore(overrides = {}) {
  return {
    getSwaps: overrides.getSwaps ?? (() => []),
    getLido: overrides.getLido ?? (() => []),
    appendSwap: overrides.appendSwap ?? (async () => {}),
    appendLido: overrides.appendLido ?? (async () => {}),
    ...overrides,
  };
}

function createMockStrategy(overrides = {}) {
  const emitter = new EventEmitter();
  return {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
    onSwap: overrides.onSwap ?? (() => {}),
    onNewBlock: overrides.onNewBlock ?? (() => {}),
    stop: overrides.stop ?? (() => {}),
    stopBinTick: overrides.stopBinTick ?? (() => {}),
    startBinTick: overrides.startBinTick ?? (() => {}),
    recommendedDebounceSecs: overrides.recommendedDebounceSecs ?? 1,
    _emitter: emitter,
    ...overrides,
  };
}

function createMockCleanDataManager(strategy, overrides = {}) {
  return {
    strategy,
    buildClean: overrides.buildClean ?? (() => []),
    updateClean: overrides.updateClean ?? (() => []),
    getCleanData: overrides.getCleanData ?? (() => [{ timestamp: 1000, lastMidPrice: 1.0 }]),
    ...overrides,
  };
}

function createMockLidoFetcher(overrides = {}) {
  return {
    isInitialized: overrides.isInitialized ?? (() => true),
    initialize: overrides.initialize ?? (async () => {}),
    fetchCurrent: overrides.fetchCurrent ?? (async () => ({ timestamp: 1000, lidoPrice: 1.0 })),
    startPolling: overrides.startPolling ?? (() => {}),
    stopPolling: overrides.stopPolling ?? (() => {}),
    ...overrides,
  };
}

function createMockSignalExecutor(overrides = {}) {
  return {
    execute: overrides.execute ?? (async () => ({ position: 'NEUTRAL', action: 'NO_ACTION', signal: 'TOKEN0_BUY' })),
    getPositionState: overrides.getPositionState ?? (() => null),
    getPositionData: overrides.getPositionData ?? (async () => ({
      token0: { wallet: 0, collateral: 0, debt: 0, asset: 0 },
      token1: { wallet: 0, collateral: 0, debt: 0, asset: 0 },
    })),
    invalidateCaches: overrides.invalidateCaches ?? (() => {}),
    _determinePositionState: overrides._determinePositionState ?? (() => 'NEUTRAL'),
    getEntryRatio: overrides.getEntryRatio ?? (() => null),
    setEntryRatio: overrides.setEntryRatio ?? (() => {}),
    reset: overrides.reset ?? (() => {}),
    ...overrides,
  };
}

describe('Executor', () => {
  let executor;
  let mockDataStore;
  let mockStrategy;
  let mockCleanDataManager;
  let mockSignalExecutor;

  beforeEach(() => {
    mockDataStore = createMockDataStore();
    mockStrategy = createMockStrategy();
    mockCleanDataManager = createMockCleanDataManager(mockStrategy);
    mockSignalExecutor = createMockSignalExecutor();
  });

  afterEach(() => {
    if (executor) {
      executor.stop();
      executor = null;
    }
  });

  describe('constructor validation', () => {
    it('throws if dataStore is missing', () => {
      assert.throws(() => {
        new Executor({
          cleanDataManager: mockCleanDataManager,
          signalExecutor: mockSignalExecutor,
        });
      }, /dataStore is required/);
    });

    it('throws if cleanDataManager is missing', () => {
      assert.throws(() => {
        new Executor({
          dataStore: mockDataStore,
          signalExecutor: mockSignalExecutor,
        });
      }, /cleanDataManager is required/);
    });

    it('throws if signalExecutor is missing', () => {
      assert.throws(() => {
        new Executor({
          dataStore: mockDataStore,
          cleanDataManager: mockCleanDataManager,
        });
      }, /signalExecutor is required/);
    });

    it('throws if requireLido=true but lidoFetcher missing', () => {
      assert.throws(() => {
        new Executor({
          dataStore: mockDataStore,
          cleanDataManager: mockCleanDataManager,
          signalExecutor: mockSignalExecutor,
          requireLido: true,
        });
      }, /lidoFetcher is required/);
    });

    it('creates executor with valid config', () => {
      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
      });

      assert.ok(executor instanceof Executor);
      assert.strictEqual(executor.requireLido, false);
    });

    it('creates executor with requireLido and lidoFetcher', () => {
      const mockLidoFetcher = createMockLidoFetcher();

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
        requireLido: true,
        lidoFetcher: mockLidoFetcher,
      });

      assert.strictEqual(executor.requireLido, true);
      assert.strictEqual(executor.lidoFetcher, mockLidoFetcher);
    });
  });

  describe('initialization', () => {
    it('builds initial clean data on construction', () => {
      let buildCleanCalled = false;
      mockCleanDataManager.buildClean = () => { buildCleanCalled = true; return []; };

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
      });

      assert.strictEqual(buildCleanCalled, true);
    });

    it('starts bin tick if strategy supports it', () => {
      let startBinTickCalled = false;
      mockStrategy.startBinTick = () => { startBinTickCalled = true; };

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
      });

      assert.strictEqual(startBinTickCalled, true);
    });

    it('uses strategy recommendedDebounceSecs for queue initialization', () => {
      mockStrategy.recommendedDebounceSecs = 5;

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
        queueName: 'test-executor-debounce',
      });

      // Can't directly verify queue config, but construction should succeed
      assert.ok(executor);
    });

    it('uses default debounce if strategy does not specify', () => {
      delete mockStrategy.recommendedDebounceSecs;

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
        queueName: 'test-executor-default-debounce',
      });

      assert.ok(executor);
    });
  });

  describe('newSwap event handling', () => {
    it('appends swap to dataStore on newSwap event', async () => {
      let appendedSwap = null;
      mockDataStore.appendSwap = async (swap) => { appendedSwap = swap; };

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
      });

      const testSwap = { timestamp: 1000, blockNumber: 100, midPrice: 1.5 };
      executor.emit('newSwap', testSwap);

      // Wait for async handler
      await new Promise(r => setTimeout(r, 10));

      assert.deepStrictEqual(appendedSwap, testSwap);
    });

    it('forwards swap to strategy.onSwap', async () => {
      let forwardedSwap = null;
      mockStrategy.onSwap = (swap) => { forwardedSwap = swap; };
      // appendSwap must return the swap for it to be forwarded to strategy
      mockDataStore.appendSwap = async (swap) => swap;

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
      });

      const testSwap = { timestamp: 1000, blockNumber: 100, midPrice: 1.5 };
      executor.emit('newSwap', testSwap);

      await new Promise(r => setTimeout(r, 10));

      assert.deepStrictEqual(forwardedSwap, testSwap);
    });

    it('handles appendSwap errors gracefully', async () => {
      mockDataStore.appendSwap = async () => { throw new Error('append failed'); };

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
      });

      // Should not throw
      executor.emit('newSwap', { timestamp: 1000 });
      await new Promise(r => setTimeout(r, 10));

      assert.ok(true); // Reached here without throwing
    });
  });

  describe('newBlock event handling', () => {
    it('forwards block number to strategy.onNewBlock', () => {
      let forwardedBlock = null;
      mockStrategy.onNewBlock = (blockNum) => { forwardedBlock = blockNum; };

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
      });

      executor.emit('newBlock', 12345);

      assert.strictEqual(forwardedBlock, 12345);
    });

    it('handles onNewBlock errors gracefully', () => {
      mockStrategy.onNewBlock = () => { throw new Error('block handler failed'); };

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
      });

      // Should not throw
      executor.emit('newBlock', 12345);
      assert.ok(true);
    });

    it('does nothing if strategy has no onNewBlock', () => {
      delete mockStrategy.onNewBlock;

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
      });

      // Should not throw
      executor.emit('newBlock', 12345);
      assert.ok(true);
    });
  });

  describe('dataReady event handling', () => {
    it('triggers runPipeline on strategy dataReady event', async () => {
      let pipelineRan = false;
      mockCleanDataManager.updateClean = () => { pipelineRan = true; return []; };

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
        queueName: 'test-dataReady-' + Date.now(),
      });

      // Emit dataReady from strategy
      mockStrategy._emitter.emit('dataReady', { trigger: 'softFinalized' });

      // Wait for debounced execution
      await new Promise(r => setTimeout(r, 50));

      assert.strictEqual(pipelineRan, true);
    });

    it('calls signalExecutor.execute with clean data', async () => {
      const testCleanData = [{ timestamp: 1000, lastMidPrice: 1.5 }];
      mockCleanDataManager.getCleanData = () => testCleanData;

      let executeArgs = null;
      const testSignalExecutor = createMockSignalExecutor({
        execute: async (cleanData, config, requireLido) => {
          executeArgs = { cleanData, config, requireLido };
          return { position: 'NEUTRAL', action: 'NO_ACTION', signal: 'TOKEN0_BUY' };
        },
      });

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: testSignalExecutor,
        queueName: 'test-signalExecutor-' + Date.now(),
      });

      mockStrategy._emitter.emit('dataReady', { trigger: 'softFinalized' });
      await new Promise(r => setTimeout(r, 50));

      assert.deepStrictEqual(executeArgs.cleanData, testCleanData);
      assert.strictEqual(executeArgs.requireLido, false);
    });
  });

  describe('runPipeline', () => {
    it('calls updateClean then signalExecutor.execute', async () => {
      const callOrder = [];
      mockCleanDataManager.updateClean = () => { callOrder.push('updateClean'); return []; };

      const testSignalExecutor = createMockSignalExecutor({
        execute: async () => { callOrder.push('execute'); return { position: 'NEUTRAL' }; },
      });

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: testSignalExecutor,
      });

      await executor.runPipeline();

      assert.deepStrictEqual(callOrder, ['updateClean', 'execute']);
    });

    it('handles updateClean errors gracefully', async () => {
      mockCleanDataManager.updateClean = () => { throw new Error('updateClean failed'); };

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
      });

      // Should not throw
      await executor.runPipeline();
      assert.ok(true);
    });

    it('handles signalExecutor.execute errors gracefully', async () => {
      const failingExecutor = createMockSignalExecutor({
        execute: async () => { throw new Error('execute failed'); },
      });

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: failingExecutor,
      });

      // Should not throw
      await executor.runPipeline();
      assert.ok(true);
    });
  });

  describe('getCleanData', () => {
    it('returns clean data from cleanDataManager', () => {
      const testData = [{ timestamp: 1000, lastMidPrice: 2.0 }];
      mockCleanDataManager.getCleanData = () => testData;

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
      });

      assert.deepStrictEqual(executor.getCleanData(), testData);
    });
  });

  describe('stop', () => {
    it('stops strategy bin tick', () => {
      let stopBinTickCalled = false;
      mockStrategy.stopBinTick = () => { stopBinTickCalled = true; };

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
      });

      executor.stop();

      assert.strictEqual(stopBinTickCalled, true);
    });

    it('stops strategy timers', () => {
      let stopCalled = false;
      mockStrategy.stop = () => { stopCalled = true; };

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
      });

      executor.stop();

      assert.strictEqual(stopCalled, true);
    });

    it('stops Lido polling if enabled', () => {
      let stopPollingCalled = false;
      const mockLidoFetcher = createMockLidoFetcher({
        stopPolling: () => { stopPollingCalled = true; },
      });

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
        requireLido: true,
        lidoFetcher: mockLidoFetcher,
      });

      executor.stop();

      assert.strictEqual(stopPollingCalled, true);
    });
  });

  describe('Lido integration', () => {
    it('initializes LidoFetcher if not initialized', async () => {
      let initializeCalled = false;
      const mockLidoFetcher = createMockLidoFetcher({
        isInitialized: () => false,
        initialize: async () => { initializeCalled = true; },
      });

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
        requireLido: true,
        lidoFetcher: mockLidoFetcher,
      });

      // initLidoFetching is called in constructor
      await new Promise(r => setTimeout(r, 10));

      assert.strictEqual(initializeCalled, true);
    });

    it('fetches initial Lido data and appends to dataStore', async () => {
      let appendedLido = null;
      mockDataStore.appendLido = async (record) => { appendedLido = record; };

      const testLidoRecord = { timestamp: 1000, lidoPrice: 1.05 };
      const mockLidoFetcher = createMockLidoFetcher({
        fetchCurrent: async () => testLidoRecord,
      });

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
        requireLido: true,
        lidoFetcher: mockLidoFetcher,
      });

      await new Promise(r => setTimeout(r, 10));

      assert.deepStrictEqual(appendedLido, testLidoRecord);
    });

    it('starts Lido polling with callback', async () => {
      let pollingCallback = null;
      const mockLidoFetcher = createMockLidoFetcher({
        startPolling: (cb) => { pollingCallback = cb; },
      });

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
        requireLido: true,
        lidoFetcher: mockLidoFetcher,
      });

      await new Promise(r => setTimeout(r, 10));

      assert.ok(typeof pollingCallback === 'function');
    });

    it('polling callback appends Lido records to dataStore', async () => {
      let appendedRecords = [];
      mockDataStore.appendLido = async (record) => { appendedRecords.push(record); };

      let pollingCallback = null;
      const mockLidoFetcher = createMockLidoFetcher({
        startPolling: (cb) => { pollingCallback = cb; },
      });

      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
        requireLido: true,
        lidoFetcher: mockLidoFetcher,
      });

      await new Promise(r => setTimeout(r, 10));

      // Simulate polling callback
      const newRecord = { timestamp: 2000, lidoPrice: 1.06 };
      await pollingCallback(newRecord);

      // First is from fetchCurrent, second from callback
      assert.strictEqual(appendedRecords.length, 2);
      assert.deepStrictEqual(appendedRecords[1], newRecord);
    });
  });

  describe('queueName configuration', () => {
    it('uses provided queueName', () => {
      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
        queueName: 'custom-queue',
      });

      assert.strictEqual(executor.queueName, 'custom-queue');
    });

    it('defaults queueName to runSignal', () => {
      executor = new Executor({
        dataStore: mockDataStore,
        cleanDataManager: mockCleanDataManager,
        signalExecutor: mockSignalExecutor,
      });

      assert.strictEqual(executor.queueName, 'runSignal');
    });
  });
});
