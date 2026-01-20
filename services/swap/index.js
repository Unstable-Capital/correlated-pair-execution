/**
 * Swap Execution Module
 *
 * Provides slippage strategies and unified swap execution.
 *
 * Usage:
 *   import { swapExecutor, createSlippageStrategy } from './swap/index.js';
 *
 *   // Update strategy for targetBps mode
 *   swapExecutor.updateSlippageStrategy({
 *     slippageMethod: 'targetBps',
 *     meanPrice: 2.97e-9,
 *     signalBps: 50,
 *   });
 *
 *   // Execute swap
 *   await swapExecutor.execute(params);
 *
 * For testing:
 *   import { createMockSwapExecutor } from './swap/index.js';
 *   const mockExecutor = createMockSwapExecutor({ execute: async () => ({ success: true }) });
 */

// Interface
export {
  ISwapExecutor,
  createMockSwapExecutor,
} from './ISwapExecutor.js';

// Slippage strategies
export {
  SlippageStrategy,
  AdaptiveSlippage,
  TargetBpsSlippage,
  createSlippageStrategy,
} from './SlippageStrategy.js';

// Executor (implements ISwapExecutor)
export {
  SwapExecutor,
  swapExecutor,
} from './SwapExecutor.js';

// Shared constants and utilities
export {
  TradeDirection,
  SLIPPAGE_BOUNDS,
  actionToSwapDirection,
  isBuyingToken0,
  isBuyingToken1,
  calculateTargetPrice,
  quoteMeetsTarget,
  calculateTargetBpsSlippage,
  applySlippageBounds,
} from './swapConstants.js';
