/**
 * Swap Executor
 *
 * Provides a unified interface for executing swaps with:
 * - Configurable slippage strategies
 * - Aggregator selection
 * - Flash loan awareness
 * - Consistent logging and validation
 *
 * This abstracts away the complexity of swap execution from action handlers.
 */

import { executeSwap } from '../../aggregator/swapUtils.js';
import { createSlippageStrategy } from './SlippageStrategy.js';
import { SlippageMethod } from '../constants.js';
import { ISwapExecutor } from './ISwapExecutor.js';
import { TradeDirection } from './swapConstants.js';

/**
 * Unified swap executor with strategy pattern for slippage calculation.
 * Implements ISwapExecutor interface.
 */
export class SwapExecutor extends ISwapExecutor {
  /**
   * @param {Object} config
   * @param {string} [config.aggregator='kyberswap'] - Default aggregator
   * @param {Object} [config.slippageConfig] - Slippage strategy configuration
   */
  constructor(config = {}) {
    super();
    this.aggregator = config.aggregator ?? 'kyberswap';
    this.slippageStrategy = config.slippageConfig
      ? createSlippageStrategy(config.slippageConfig)
      : createSlippageStrategy(); // Default to adaptive
  }

  /**
   * Update slippage strategy (e.g., when mean price changes).
   * @param {Object} config - New slippage configuration
   */
  updateSlippageStrategy(config) {
    this.slippageStrategy = createSlippageStrategy(config);
  }

  /**
   * Execute a swap with the configured strategy.
   * @param {SwapParams} params
   * @returns {Promise<SwapResult>}
   */
  async execute(params) {
    const {
      chain,
      fromToken,
      toToken,
      amount,
      signer,
      approveToken = false,
      signalPrice,
      swapDirection,
      action,
      signal,
      // Token metadata
      fromSymbol,
      toSymbol,
      fromDecimals,
      toDecimals,
      fromPriceUsd,
      toPriceUsd,
    } = params;

    // Calculate slippage using strategy
    const slippageResult = this.slippageStrategy.calculate({
      signalPrice,
      action,
      swapDirection,
      signal,
    });

    console.log(`[SwapExecutor] Executing swap: ${fromSymbol} → ${toSymbol}`);
    console.log(`[SwapExecutor] Amount: ${amount}, Slippage: ${slippageResult.slippage}%`);
    if (slippageResult.targetPrice) {
      const targetType = slippageResult.isMeanRevert ? 'mean' : 'bps-adjusted';
      console.log(`[SwapExecutor] Target price (${targetType}): ${slippageResult.targetPrice.toFixed(10)}`);
    }

    // Build swap metadata
    const swapMeta = {
      signalPrice,
      swapDirection,
      fromSymbol,
      toSymbol,
      fromDecimals,
      toDecimals,
      fromPriceUsd,
      toPriceUsd,
      // Pass through slippage config for targetBps mode
      slippageMethod: slippageResult.method,
      meanPrice: slippageResult.meanPrice,
      executionSignalBpsDiff: slippageResult.executionSignalBpsDiff,
      thresholdMethod: slippageResult.thresholdMethod,
      signalBps: slippageResult.signalBps,
      signalThresholdPrice: slippageResult.signalThresholdPrice,
      action,
      signal,
      // Skip gas cost estimation RPC calls - aggregators already factor gas into routing
      skipGasCostEstimation: true,
    };

    // Execute the swap
    const result = await executeSwap(
      chain,
      fromToken,
      toToken,
      amount,
      signer,
      this.aggregator,
      slippageResult.slippage,
      false, // loopUntilLiquidatable
      approveToken,
      swapMeta
    );

    return {
      success: true,
      slippageUsed: slippageResult.slippage,
      targetPrice: slippageResult.targetPrice,
      ...result,
    };
  }

  /**
   * Build swap parameters for a leverage operation.
   * @param {Object} params
   * @param {string} params.targetSlot - 'token0' or 'token1'
   * @param {import('../TokenService.js').TokenService} params.tokenService - Token service
   * @param {string} params.chain
   * @param {Object} params.signer
   * @param {string} params.amount - Amount to swap
   * @param {Object} params.providerPosition - Position data with prices
   * @param {string} [params.signal] - Signal type for slippage calculation
   * @returns {SwapParams}
   */
  buildLeverageSwapParams(params) {
    const { targetSlot, tokenService, amount, chain, signer, providerPosition, approveToken, signalPrice, action, signal } = params;

    const borrowSlot = targetSlot === 'token0' ? 'token1' : 'token0';
    const targetToken = tokenService.get(targetSlot);
    const borrowToken = tokenService.get(borrowSlot);

    const swapDirection = targetSlot === 'token0'
      ? TradeDirection.TOKEN1_TO_TOKEN0
      : TradeDirection.TOKEN0_TO_TOKEN1;

    return {
      chain,
      fromToken: borrowToken.address,
      toToken: targetToken.address,
      amount,
      signer,
      approveToken,
      signalPrice,
      swapDirection,
      action,
      signal,
      fromSymbol: borrowToken.symbol,
      toSymbol: targetToken.symbol,
      fromDecimals: borrowToken.decimals,
      toDecimals: targetToken.decimals,
      fromPriceUsd: Number(providerPosition[borrowSlot].usdPrice),
      toPriceUsd: Number(providerPosition[targetSlot].usdPrice),
    };
  }

  /**
   * Build swap parameters for a deleverage operation.
   * @param {Object} params
   * @param {string} params.collateralSlot - 'token0' or 'token1'
   * @param {import('../TokenService.js').TokenService} params.tokenService - Token service
   * @param {string} params.amount - Amount to swap
   * @param {string} params.chain
   * @param {Object} params.signer
   * @param {Object} params.providerPosition - Position data with prices
   * @param {string} [params.signal] - Signal type for slippage calculation
   * @returns {SwapParams}
   */
  buildDeleverageSwapParams(params) {
    const { collateralSlot, tokenService, amount, chain, signer, providerPosition, approveToken, signalPrice, action, signal } = params;

    const loanSlot = collateralSlot === 'token0' ? 'token1' : 'token0';
    const collateralToken = tokenService.get(collateralSlot);
    const loanToken = tokenService.get(loanSlot);

    const swapDirection = collateralSlot === 'token0'
      ? TradeDirection.TOKEN0_TO_TOKEN1
      : TradeDirection.TOKEN1_TO_TOKEN0;

    return {
      chain,
      fromToken: collateralToken.address,
      toToken: loanToken.address,
      amount,
      signer,
      approveToken,
      signalPrice,
      swapDirection,
      action,
      signal,
      fromSymbol: collateralToken.symbol,
      toSymbol: loanToken.symbol,
      fromDecimals: collateralToken.decimals,
      toDecimals: loanToken.decimals,
      fromPriceUsd: Number(providerPosition[collateralSlot].usdPrice),
      toPriceUsd: Number(providerPosition[loanSlot].usdPrice),
    };
  }
}

// Types are defined in ISwapExecutor.js - import for JSDoc reference:
// @typedef {import('./ISwapExecutor.js').SwapParams} SwapParams
// @typedef {import('./ISwapExecutor.js').SwapResult} SwapResult

// Export singleton with default configuration
export const swapExecutor = new SwapExecutor();
