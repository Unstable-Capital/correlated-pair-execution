/**
 * Mock Aggregator
 *
 * Utilities for mocking aggregator quotes in tests.
 * Allows testing targetBps logic with controlled quote prices.
 */

import { ethers } from 'ethers';

// Store original functions for restoration
let originalGetQuote = null;
let originalSwap = null;
let mockQuotes = [];
let mockSwapResults = [];

/**
 * Mock quote configuration
 * @typedef {Object} MockQuoteConfig
 * @property {string} [protocol] - Specific protocol to mock (or all if not specified)
 * @property {number} price - Output/input price ratio
 * @property {number} [estimatedGas] - Gas estimate (default: 200000)
 * @property {boolean} [shouldFail] - Whether the quote should fail
 * @property {string} [errorMessage] - Error message if shouldFail is true
 */

/**
 * Set up mock quotes for aggregator
 *
 * @param {MockQuoteConfig[]} quotes - Array of quote configurations
 *
 * @example
 * // Mock all adapters to return same price
 * setupMockQuotes([{ price: 1.005 }]);
 *
 * @example
 * // Mock specific adapters with different prices
 * setupMockQuotes([
 *   { protocol: 'odos', price: 1.005 },
 *   { protocol: 'kyberswap', price: 1.003 },
 *   { protocol: 'paraswap', price: 1.001 },
 * ]);
 *
 * @example
 * // Mock one adapter to fail
 * setupMockQuotes([
 *   { protocol: 'odos', price: 1.005 },
 *   { protocol: 'kyberswap', shouldFail: true, errorMessage: 'No liquidity' },
 * ]);
 */
export function setupMockQuotes(quotes) {
  mockQuotes = quotes;
}

/**
 * Set up mock swap results
 *
 * @param {Object} result
 * @param {string} result.txHash - Transaction hash to return
 * @param {string} result.settledAmount - Actual output amount
 * @param {string} result.gasUsed - Gas used
 */
export function setupMockSwapResult(result) {
  mockSwapResults = [result];
}

/**
 * Create a mock getQuote function
 *
 * @param {Object} inputDecimals - Input token decimals
 * @param {Object} outputDecimals - Output token decimals
 * @returns {Function} Mock getQuote function
 */
export function createMockGetQuote(inputDecimals = 18, outputDecimals = 18) {
  return async function mockGetQuote(params) {
    const { protocol, amount } = params;

    // Find matching mock quote
    const mockConfig = mockQuotes.find(q =>
      !q.protocol || q.protocol.toLowerCase() === protocol.toLowerCase()
    ) || mockQuotes[0];

    if (!mockConfig) {
      throw new Error(`No mock quote configured for ${protocol}`);
    }

    if (mockConfig.shouldFail) {
      throw new Error(mockConfig.errorMessage || `Mock error for ${protocol}`);
    }

    // Calculate output based on price
    const inputAmount = BigInt(amount);
    const priceBigInt = BigInt(Math.floor(mockConfig.price * 1e18));
    const outputAmount = (inputAmount * priceBigInt) / BigInt(1e18);

    // Adjust for decimal differences
    let adjustedOutput = outputAmount;
    if (outputDecimals !== inputDecimals) {
      if (outputDecimals > inputDecimals) {
        adjustedOutput = outputAmount * BigInt(10 ** (outputDecimals - inputDecimals));
      } else {
        adjustedOutput = outputAmount / BigInt(10 ** (inputDecimals - outputDecimals));
      }
    }

    return {
      amountReturned: adjustedOutput.toString(),
      estimatedGas: (mockConfig.estimatedGas || 200000).toString(),
      tokenApprovalAddress: '0x' + '1'.repeat(40),
      rawQuote: {
        protocol,
        mocked: true,
        price: mockConfig.price,
      },
    };
  };
}

/**
 * Create a mock swap function
 */
export function createMockSwap() {
  return async function mockSwap(params) {
    const result = mockSwapResults[0] || {
      txHash: '0x' + 'a'.repeat(64),
      settledAmount: params.amount, // Return same as input for simplicity
      gasUsed: '150000',
    };

    return result;
  };
}

/**
 * Install mocks into aggregator module
 *
 * @param {Object} aggregatorModule - The aggregatorFunctions module
 * @param {Object} options
 * @param {number} [options.inputDecimals=18]
 * @param {number} [options.outputDecimals=18]
 */
export function installMocks(aggregatorModule, options = {}) {
  const { inputDecimals = 18, outputDecimals = 18 } = options;

  // Save originals
  originalGetQuote = aggregatorModule.getQuote;
  originalSwap = aggregatorModule.swap;

  // Install mocks
  aggregatorModule.getQuote = createMockGetQuote(inputDecimals, outputDecimals);
  aggregatorModule.swap = createMockSwap();

  console.log('[MockAggregator] Mocks installed');
}

/**
 * Restore original aggregator functions
 */
export function restoreMocks(aggregatorModule) {
  if (originalGetQuote) {
    aggregatorModule.getQuote = originalGetQuote;
    originalGetQuote = null;
  }
  if (originalSwap) {
    aggregatorModule.swap = originalSwap;
    originalSwap = null;
  }

  mockQuotes = [];
  mockSwapResults = [];

  console.log('[MockAggregator] Mocks restored');
}

/**
 * Clear mock configurations without restoring originals
 */
export function clearMocks() {
  mockQuotes = [];
  mockSwapResults = [];
}

/**
 * Helper: Create quotes that test targetBps filtering
 *
 * @param {Object} options
 * @param {number} options.targetPrice - The target price threshold
 * @param {number} options.aboveTarget - Price for quote above target
 * @param {number} options.belowTarget - Price for quote below target
 */
export function createTargetBpsTestQuotes({ targetPrice, aboveTarget, belowTarget }) {
  return [
    { protocol: 'odos', price: aboveTarget },      // Should pass
    { protocol: 'kyberswap', price: belowTarget }, // Should be filtered
    { protocol: 'paraswap', price: targetPrice },  // Edge case - exactly at target
  ];
}

/**
 * Helper: Create quotes where all fail target
 */
export function createAllBelowTargetQuotes(targetPrice) {
  const below = targetPrice * 0.99;
  return [
    { protocol: 'odos', price: below },
    { protocol: 'kyberswap', price: below * 0.99 },
    { protocol: 'paraswap', price: below * 0.98 },
  ];
}

/**
 * Helper: Create quotes where all pass target
 */
export function createAllAboveTargetQuotes(targetPrice) {
  return [
    { protocol: 'odos', price: targetPrice * 1.01 },
    { protocol: 'kyberswap', price: targetPrice * 1.005 },
    { protocol: 'paraswap', price: targetPrice * 1.002 },
  ];
}

/**
 * Get the current mock quotes (for debugging)
 */
export function getMockQuotes() {
  return [...mockQuotes];
}

export default {
  setupMockQuotes,
  setupMockSwapResult,
  createMockGetQuote,
  createMockSwap,
  installMocks,
  restoreMocks,
  clearMocks,
  createTargetBpsTestQuotes,
  createAllBelowTargetQuotes,
  createAllAboveTargetQuotes,
  getMockQuotes,
};
