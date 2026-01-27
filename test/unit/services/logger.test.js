import { describe, it, beforeEach, mock } from 'node:test';
import assert from 'node:assert';
import {
  startCycle,
  endCycle,
  logMilestone,
  getCurrentCycle,
  printCycleAnalysis,
  logRpc,
} from '../../../services/logger.js';

describe('Cycle Profiling', () => {
  beforeEach(() => {
    // End any existing cycle before each test
    endCycle();
  });

  describe('startCycle', () => {
    it('should create a new cycle with default label', () => {
      const cycleId = startCycle();

      assert.ok(cycleId.startsWith('CYCLE_'));
      const cycle = getCurrentCycle();
      assert.ok(cycle);
      assert.strictEqual(cycle.label, 'CYCLE');
      assert.ok(cycle.startTime > 0);
      assert.strictEqual(cycle.eventCount, 1); // CYCLE_START milestone
    });

    it('should create a new cycle with custom label', () => {
      const cycleId = startCycle('SIGNAL_RUN');

      assert.ok(cycleId.startsWith('SIGNAL_RUN_'));
      const cycle = getCurrentCycle();
      assert.strictEqual(cycle.label, 'SIGNAL_RUN');
    });

    it('should reset events when starting new cycle', () => {
      startCycle();
      logMilestone('TEST_1');
      logMilestone('TEST_2');

      let cycle = getCurrentCycle();
      assert.strictEqual(cycle.eventCount, 3); // CYCLE_START + 2 milestones

      // Start new cycle - should reset
      startCycle();
      cycle = getCurrentCycle();
      assert.strictEqual(cycle.eventCount, 1); // Just CYCLE_START
    });
  });

  describe('endCycle', () => {
    it('should return null when no cycle is active', () => {
      const result = endCycle();
      assert.strictEqual(result, null);
    });

    it('should return cycle results with events', () => {
      startCycle('TEST');
      logMilestone('ACTION_DETERMINED');
      logMilestone('ETHERS_TX_SENT');

      const result = endCycle();

      assert.ok(result);
      assert.ok(result.id.startsWith('TEST_'));
      assert.strictEqual(result.label, 'TEST');
      assert.ok(result.durationMs >= 0);
      assert.strictEqual(result.events.length, 4); // CYCLE_START + 2 + CYCLE_END
    });

    it('should clear cycle state after ending', () => {
      startCycle();
      endCycle();

      assert.strictEqual(getCurrentCycle(), null);
    });
  });

  describe('logMilestone', () => {
    it('should do nothing when no cycle is active', () => {
      // Should not throw
      logMilestone('TEST');
      assert.strictEqual(getCurrentCycle(), null);
    });

    it('should record milestone with elapsed time', async () => {
      startCycle();

      await new Promise(r => setTimeout(r, 10));
      logMilestone('ACTION_DETERMINED');

      const result = endCycle();
      const milestone = result.events.find(e => e.name === 'ACTION_DETERMINED');

      assert.ok(milestone);
      assert.strictEqual(milestone.type, 'MILESTONE');
      assert.ok(milestone.elapsed >= 10);
      assert.ok(milestone.timestamp > 0);
    });

    it('should include metadata in milestone', () => {
      startCycle();
      logMilestone('ACTION_DETERMINED', { action: 'INCREASE', targetBps: 500 });

      const result = endCycle();
      const milestone = result.events.find(e => e.name === 'ACTION_DETERMINED');

      assert.strictEqual(milestone.action, 'INCREASE');
      assert.strictEqual(milestone.targetBps, 500);
    });
  });

  describe('getCurrentCycle', () => {
    it('should return null when no cycle is active', () => {
      assert.strictEqual(getCurrentCycle(), null);
    });

    it('should return cycle info when active', () => {
      startCycle('TEST');
      const cycle = getCurrentCycle();

      assert.ok(cycle);
      assert.strictEqual(cycle.label, 'TEST');
      assert.ok(cycle.id.startsWith('TEST_'));
      assert.ok(cycle.startTime > 0);
      assert.ok(cycle.eventCount >= 1);
    });
  });

  describe('RPC recording in cycles', () => {
    it('should record RPC calls during active cycle', () => {
      startCycle();

      // logRpc is called by rateLimiter, simulate it
      logRpc('eth_call', 50, { timestamp: Date.now() });
      logRpc('eth_getTransactionCount', 30, { timestamp: Date.now() });

      const result = endCycle();
      const rpcs = result.events.filter(e => e.type === 'RPC');

      assert.strictEqual(rpcs.length, 2);
      assert.strictEqual(rpcs[0].name, 'eth_call');
      assert.strictEqual(rpcs[0].durationMs, 50);
      assert.strictEqual(rpcs[1].name, 'eth_getTransactionCount');
    });

    it('should not record RPC calls when no cycle is active', () => {
      // No cycle active
      logRpc('eth_call', 50, { timestamp: Date.now() });

      // Start cycle after
      startCycle();
      const result = endCycle();

      // Should only have CYCLE_START and CYCLE_END
      const rpcs = result.events.filter(e => e.type === 'RPC');
      assert.strictEqual(rpcs.length, 0);
    });
  });

  describe('printCycleAnalysis', () => {
    it('should print analysis without error', () => {
      // Capture output via custom print function
      const logs = [];
      const mockPrint = (...args) => logs.push(args.join(' '));

      startCycle('TEST');
      logMilestone('ACTION_DETERMINED');
      logRpc('eth_call', 50, { timestamp: Date.now() });
      logRpc('eth_getTransactionCount', 30, { timestamp: Date.now() });
      logMilestone('ETHERS_TX_SENT');

      const result = endCycle();
      printCycleAnalysis(result, mockPrint);

      // Verify key sections are present
      const output = logs.join('\n');
      assert.ok(output.includes('[Cycle Analysis] TEST'));
      assert.ok(output.includes('Critical Path Metrics'));
      assert.ok(output.includes('ACTION_DETERMINED → ETHERS_TX_SENT'));
      assert.ok(output.includes('RPC Summary'));
      assert.ok(output.includes('eth_call'));
    });

    it('should handle empty events', () => {
      const logs = [];
      const mockPrint = (...args) => logs.push(args.join(' '));

      printCycleAnalysis({ events: [], durationMs: 0, label: 'EMPTY' }, mockPrint);

      const output = logs.join('\n');
      assert.ok(output.includes('No events recorded'));
    });

    it('should handle missing milestones gracefully', () => {
      const logs = [];
      const mockPrint = (...args) => logs.push(args.join(' '));

      startCycle();
      // No ACTION_DETERMINED or ETHERS_TX_SENT
      const result = endCycle();
      printCycleAnalysis(result, mockPrint);

      const output = logs.join('\n');
      assert.ok(output.includes('milestone not found'));
    });
  });
});
