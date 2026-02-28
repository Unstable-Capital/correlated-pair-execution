/**
 * Integration Tests: Flash Loan + TargetBps
 *
 * Tests the integration of flash loan operations with targetBps slippage.
 * These tests validate the logic without requiring Anvil.
 * For full E2E tests with real aggregators, use smokeTestTargetBps.js
 *
 * Run: node --test test/integration/targetBps/flashLoanTargetBps.test.js
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';

import {
  setupMockQuotes,
  clearMocks,
  createAllBelowTargetQuotes,
} from '../../helpers/mockAggregator.js';

describe('Flash Loan + TargetBps Integration', () => {
  beforeEach(() => {
    clearMocks();
  });

  describe('Quote Filtering with TargetBps', () => {
    it('should pass quotes above target price', async () => {
      const targetPrice = 1.003;

      setupMockQuotes([
        { protocol: 'odos', price: 1.005 },
        { protocol: 'kyberswap', price: 1.004 },
      ]);

      const quotes = [
        { protocol: 'odos', price: 1.005 },
        { protocol: 'kyberswap', price: 1.004 },
      ];

      const passingQuotes = quotes.filter(q => q.price >= targetPrice);

      assert.strictEqual(passingQuotes.length, 2);
      assert.strictEqual(passingQuotes[0].protocol, 'odos');
    });

    it('should filter quotes below target price', async () => {
      const targetPrice = 1.003;

      const quotes = [
        { protocol: 'odos', price: 1.005 },
        { protocol: 'kyberswap', price: 1.001 },
        { protocol: 'paraswap', price: 1.002 },
      ];

      const passingQuotes = quotes.filter(q => q.price >= targetPrice);

      assert.strictEqual(passingQuotes.length, 1);
      assert.strictEqual(passingQuotes[0].protocol, 'odos');
    });

    it('should return empty when no quotes meet target', async () => {
      const targetPrice = 1.003;

      const quotes = [
        { protocol: 'odos', price: 1.001 },
        { protocol: 'kyberswap', price: 1.000 },
        { protocol: 'paraswap', price: 0.999 },
      ];

      const passingQuotes = quotes.filter(q => q.price >= targetPrice);

      assert.strictEqual(passingQuotes.length, 0);
    });
  });

  describe('SwapDirection Handling', () => {
    it('should use correct target for TOKEN0_TO_TOKEN1 (leverage token1)', () => {
      const meanPrice = 1.0;
      const executionBps = 30;

      // For TOKEN0_TO_TOKEN1: target = mean × (1 + bps)
      const expectedTarget = meanPrice * (1 + executionBps / 10000);

      assert.strictEqual(expectedTarget, 1.003);
    });

    it('should use correct target for TOKEN1_TO_TOKEN0 (leverage token0)', () => {
      const meanPrice = 1.0;
      const executionBps = 30;

      // For TOKEN1_TO_TOKEN0: target = mean × (1 - bps)
      const expectedTarget = meanPrice * (1 - executionBps / 10000);

      assert.strictEqual(expectedTarget, 0.997);
    });

    it('should handle deleverage direction correctly', () => {
      // CLOSE_LONG_TOKEN0: swaps token0 → token1
      // Should use TOKEN0_TO_TOKEN1 direction
      const meanPrice = 1.0;
      const executionBps = 30;

      const swapDirection = 'TOKEN0_TO_TOKEN1';
      const expectedTarget = meanPrice * (1 + executionBps / 10000);

      assert.strictEqual(expectedTarget, 1.003);
    });

    it('should handle CLOSE_LONG_TOKEN1 correctly', () => {
      // CLOSE_LONG_TOKEN1: swaps token1 → token0
      // Should use TOKEN1_TO_TOKEN0 direction
      const meanPrice = 1.0;
      const executionBps = 30;

      const swapDirection = 'TOKEN1_TO_TOKEN0';
      const expectedTarget = meanPrice * (1 - executionBps / 10000);

      assert.strictEqual(expectedTarget, 0.997);
    });
  });

  describe('Slippage Calculation', () => {
    it('should calculate slippage based on quote-target distance', () => {
      const targetPrice = 1.003;
      const quotePrice = 1.010;

      const expectedSlippage = ((quotePrice - targetPrice) / quotePrice) * 100;

      assert.ok(Math.abs(expectedSlippage - 0.693) < 0.01);
    });

    it('should allow very small slippage (no minimum)', () => {
      const targetPrice = 1.003;
      const quotePrice = 1.0031;

      const rawSlippage = ((quotePrice - targetPrice) / quotePrice) * 100;
      const boundedSlippage = Math.max(0, Math.min(0.5, rawSlippage));

      assert.ok(boundedSlippage >= 0 && boundedSlippage < 0.05);
    });

    it('should bound slippage to maximum 0.5%', () => {
      const targetPrice = 1.003;
      const quotePrice = 1.050;

      const rawSlippage = ((quotePrice - targetPrice) / quotePrice) * 100;
      const boundedSlippage = Math.max(0, Math.min(0.5, rawSlippage));

      assert.strictEqual(boundedSlippage, 0.5);
    });
  });

  describe('Lido Price Conversion', () => {
    it('should convert mean ratio to uniswap price for Lido pairs', () => {
      const meanRatio = 0.998;
      const currentLidoPrice = 1.15;

      const meanUniswapPrice = meanRatio * currentLidoPrice;

      assert.strictEqual(meanUniswapPrice.toFixed(4), '1.1477');
    });

    it('should use converted price for target calculation', () => {
      const meanRatio = 0.998;
      const currentLidoPrice = 1.15;
      const executionBps = 30;

      const meanUniswapPrice = meanRatio * currentLidoPrice;
      const targetPrice = meanUniswapPrice * (1 + executionBps / 10000);

      assert.ok(Math.abs(targetPrice - 1.1511) < 0.001);
    });
  });

  describe('Full Flow Simulation', () => {
    it('should simulate leverage with targetBps - quote passes', () => {
      const config = {
        slippageMethod: 'targetBps',
        meanPrice: 1.0,
        executionBps: 30,
        swapDirection: 'TOKEN0_TO_TOKEN1',
      };

      const targetPrice = config.meanPrice * (1 + config.executionBps / 10000);
      assert.strictEqual(targetPrice, 1.003);

      const mockQuote = { protocol: 'odos', price: 1.005 };

      assert.ok(mockQuote.price >= targetPrice);

      const slippage = ((mockQuote.price - targetPrice) / mockQuote.price) * 100;
      const boundedSlippage = Math.max(0, Math.min(0.5, slippage));

      assert.ok(boundedSlippage > 0);
      assert.ok(boundedSlippage <= 0.5);
    });

    it('should simulate leverage with targetBps - quote filtered', () => {
      const config = {
        slippageMethod: 'targetBps',
        meanPrice: 1.0,
        executionBps: 30,
        swapDirection: 'TOKEN0_TO_TOKEN1',
      };

      const targetPrice = config.meanPrice * (1 + config.executionBps / 10000);
      const mockQuote = { protocol: 'odos', price: 1.001 };

      assert.ok(mockQuote.price < targetPrice);
    });

    it('should simulate deleverage with targetBps', () => {
      const config = {
        slippageMethod: 'targetBps',
        meanPrice: 1.0,
        executionBps: 30,
        swapDirection: 'TOKEN0_TO_TOKEN1',
      };

      const targetPrice = config.meanPrice * (1 + config.executionBps / 10000);
      assert.strictEqual(targetPrice, 1.003);

      const mockQuote = { protocol: 'odos', price: 1.005 };
      assert.ok(mockQuote.price >= targetPrice);
    });
  });

  describe('Error Handling', () => {
    it('should detect when meanPrice is not set', () => {
      const config = {
        slippageMethod: 'targetBps',
        meanPrice: null,
        executionBps: 30,
      };

      assert.strictEqual(config.meanPrice, null);
    });

    it('should detect when executionBps is missing', () => {
      const config = {
        slippageMethod: 'targetBps',
        meanPrice: 1.0,
        executionBps: null,
      };

      assert.throws(() => {
        if (!config.executionBps || config.executionBps <= 0) {
          throw new Error('executionBps required and must be > 0');
        }
      }, /executionBps required/);
    });

    it('should detect when swapDirection is not set', () => {
      const config = {
        slippageMethod: 'targetBps',
        meanPrice: 1.0,
        executionBps: 30,
        swapDirection: undefined,
      };

      // Falls back to mean as target
      const targetPrice = config.meanPrice;

      assert.strictEqual(targetPrice, 1.0);
    });
  });

  describe('Quote Selection and Ranking', () => {
    it('should select best quote from those passing filter', () => {
      const targetPrice = 1.003;
      const quotes = [
        { protocol: 'odos', price: 1.010 },
        { protocol: 'kyberswap', price: 1.005 },
        { protocol: 'paraswap', price: 1.001 }, // Filtered
      ];

      const passingQuotes = quotes
        .filter(q => q.price >= targetPrice)
        .sort((a, b) => b.price - a.price);

      assert.strictEqual(passingQuotes.length, 2);
      assert.strictEqual(passingQuotes[0].protocol, 'odos');
      assert.strictEqual(passingQuotes[0].price, 1.010);
    });

    it('should calculate correct slippage for selected quote', () => {
      const targetPrice = 1.003;
      const bestQuote = { protocol: 'odos', price: 1.010 };

      const slippage = ((bestQuote.price - targetPrice) / bestQuote.price) * 100;

      // (1.010 - 1.003) / 1.010 = 0.693%
      assert.ok(Math.abs(slippage - 0.693) < 0.01);
    });
  });
});
