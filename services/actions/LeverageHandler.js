/**
 * Leverage/Deleverage Action Handler
 *
 * Handles LONG_TOKEN0, LONG_TOKEN1, CLOSE_LONG_TOKEN0, CLOSE_LONG_TOKEN1 actions.
 * Supports both regular and flash loan execution paths.
 */

import { ActionHandler } from './ActionHandler.js';
import { Action } from '../constants.js';
import { leverage, deleverage } from '../../leverage/operations.js';
import {
  flashLoanLeverage,
  flashLoanDeleverage,
  flashLoanWithdrawAndLeverage,
  flashLoanDeleverageAndSupply,
} from '../../leverage/flashLoanLeverage.js';
import { useFlashLoan } from '../../leverage/flashLoan/index.js';

/**
 * Action dispatch table: maps action → { type, slot }
 * type: 'leverage' | 'deleverage' | 'withdrawAndLeverage' | 'deleverageAndSupply'
 */
const ACTION_DISPATCH = {
  [Action.LONG_TOKEN0]: { type: 'leverage', slot: 'token0' },
  [Action.LONG_TOKEN1]: { type: 'leverage', slot: 'token1' },
  [Action.CLOSE_LONG_TOKEN0]: { type: 'deleverage', slot: 'token0' },
  [Action.CLOSE_LONG_TOKEN1]: { type: 'deleverage', slot: 'token1' },
  [Action.WITHDRAW_AND_LONG_TOKEN0]: { type: 'withdrawAndLeverage', slot: 'token0' },
  [Action.WITHDRAW_AND_LONG_TOKEN1]: { type: 'withdrawAndLeverage', slot: 'token1' },
  [Action.CLOSE_LONG_TOKEN0_AND_SUPPLY]: { type: 'deleverageAndSupply', slot: 'token0' },
  [Action.CLOSE_LONG_TOKEN1_AND_SUPPLY]: { type: 'deleverageAndSupply', slot: 'token1' },
};

export class LeverageHandler extends ActionHandler {
  constructor(config = {}) {
    super({ name: 'LeverageHandler', ...config });
    this.handledActions = new Set(Object.keys(ACTION_DISPATCH));
  }

  canHandle(action) {
    return this.handledActions.has(action);
  }

  async execute(action, context) {
    const dispatch = ACTION_DISPATCH[action];
    if (!dispatch) {
      throw new Error(`[LeverageHandler] Unexpected action: ${action}`);
    }

    const { type, slot } = dispatch;
    let result;

    switch (type) {
      case 'leverage':
        result = await this._executeLeverage(slot, context);
        break;
      case 'deleverage':
        result = await this._executeDeleverage(slot, context);
        break;
      case 'withdrawAndLeverage':
        result = await this._executeLeverage(slot, context, { combined: true });
        break;
      case 'deleverageAndSupply':
        result = await this._executeDeleverage(slot, context, { combined: true });
        break;
    }

    return result;
  }

  /**
   * Build common flash loan params shared by all operations
   * @private
   */
  _buildFlashLoanParams(slot, context) {
    const { tokenService, signer, lendingProviderManager, chain, cfg } = context;
    const { signalPrice, signal, gasFetchPromise, nativeTokenPriceUsdPromise } = context;
    const debtSlot = slot === 'token0' ? 'token1' : 'token0';

    return {
      tokenService,
      lendingProviderManager,
      signingWallet: signer,
      chain,
      flashLoanExecutorAddress: cfg.flashLoanExecutor.contractAddress,
      signalPrice,
      signal,
      slippageMethod: cfg.slippageMethod,
      meanPrice: cfg.meanPrice,
      executionSignalBpsDiff: cfg.executionSignalBpsDiff,
      thresholdMethod: cfg.thresholdMethod,
      signalBps: cfg.signalBps,
      estimateGas: cfg.estimateGas,
      forceFlashLoanProvider: cfg.flashLoanProviders?.[debtSlot],
      // Pre-fetched gas data (runs in parallel with quote fetching)
      gasFetchPromise,
      // Pre-fetched Chainlink ETH/USD for net-of-gas quote ranking
      nativeTokenPriceUsdPromise,
      quoteNetGas: cfg.quoteNetGas,
      // Uniswap pool address for informational direct quote comparison
      poolAddress: cfg.poolAddress,
      // Pair index for IP pool binding
      pairIndex: cfg.pairIndex,
    };
  }

  /**
   * Handle result: extract txHash and track for cache invalidation
   * @private
   */
  _handleResult(txResult, context) {
    const lastHash = txResult?.txHash || txResult;
    if (lastHash && context.successfulTxHashes) {
      context.successfulTxHashes.push(lastHash);
    }
    const confirmedBlockNumber = txResult?.receipt?.blockNumber
      ? Number(txResult.receipt.blockNumber)
      : undefined;
    return { lastHash, confirmedBlockNumber };
  }

  /**
   * Execute leverage operation (regular or combined with withdraw)
   * @param {string} targetSlot - 'token0' or 'token1'
   * @param {Object} context - Execution context
   * @param {Object} [options] - Options
   * @param {boolean} [options.combined=false] - If true, includes supply withdrawal
   */
  async _executeLeverage(targetSlot, context, { combined = false } = {}) {
    const { tokenService, signer, lendingProviderManager, chain, cfg } = context;
    const { approveToken, signalPrice, signal } = context;

    const tokenSymbol = tokenService.getSymbol(targetSlot);
    const actionName = combined ? `WITHDRAW_AND_LONG_${targetSlot.toUpperCase()}` : `${targetSlot.toUpperCase()}_LEVERAGE`;
    const actionDesc = combined
      ? `Withdraw supply + LONG ${tokenSymbol}`
      : `LONG ${tokenSymbol} (leverage ${targetSlot})`;

    this._logStart(actionName, actionDesc);

    // Combined actions require flash loan executor
    if (combined && !cfg?.flashLoanExecutor) {
      throw new Error('[LeverageHandler] Combined actions require flashLoanExecutor to be configured');
    }

    let txResult;

    // Flash loan path (required for combined, optional for regular)
    // flashLoan config is keyed by debt (borrow) slot after auto-correction, so check against debtSlot
    const debtSlot = targetSlot === 'token0' ? 'token1' : 'token0';
    if (combined || (cfg && useFlashLoan(cfg.flashLoan, debtSlot) && cfg.flashLoanExecutor)) {
      const flashLoanFn = combined ? flashLoanWithdrawAndLeverage : flashLoanLeverage;
      console.log(`[LeverageHandler] Using flash loan for ${targetSlot} ${combined ? 'withdraw+leverage' : 'leverage'}`);

      txResult = await flashLoanFn({
        targetSlot,
        ...this._buildFlashLoanParams(targetSlot, context),
        action: `LONG_TOKEN${targetSlot === 'token0' ? '0' : '1'}`,
      });
    } else {
      // Regular leverage (non-flash loan path)
      txResult = await leverage({
        targetSlot,
        tokenService,
        userAddress: signer.address,
        lendingProviderManager,
        signingWallet: signer,
        chain,
        aggregator: 'kyberswap',
        slippage: '0.5',
        approveToken: approveToken === true,
        signalPrice,
        signal,
        slippageMethod: cfg?.slippageMethod,
        meanPrice: cfg?.meanPrice,
        executionSignalBpsDiff: cfg?.executionSignalBpsDiff,
        thresholdMethod: cfg?.thresholdMethod,
        signalBps: cfg?.signalBps,
        action: `LONG_TOKEN${targetSlot === 'token0' ? '0' : '1'}`,
        poolAddress: cfg?.poolAddress,
      });
    }

    return this._handleResult(txResult, context);
  }

  /**
   * Execute deleverage operation (regular or combined with supply)
   * @param {string} collateralSlot - 'token0' or 'token1'
   * @param {Object} context - Execution context
   * @param {Object} [options] - Options
   * @param {boolean} [options.combined=false] - If true, deposits excess to supply
   */
  async _executeDeleverage(collateralSlot, context, { combined = false } = {}) {
    const { tokenService, signer, lendingProviderManager, chain, cfg } = context;
    const { approveToken, signalPrice, signal } = context;

    const tokenSymbol = tokenService.getSymbol(collateralSlot);
    const actionName = combined ? `CLOSE_LONG_${collateralSlot.toUpperCase()}_AND_SUPPLY` : `${collateralSlot.toUpperCase()}_DELEVERAGE`;
    const actionDesc = combined
      ? `Deleverage ${tokenSymbol} + supply`
      : `Deleverage ${collateralSlot} (close/reduce ${tokenSymbol} position)`;

    this._logStart(actionName, actionDesc);

    // Combined actions require flash loan executor
    if (combined && !cfg?.flashLoanExecutor) {
      throw new Error('[LeverageHandler] Combined actions require flashLoanExecutor to be configured');
    }

    let txResult;

    // Flash loan path (required for combined, optional for regular)
    // flashLoan config is keyed by debt (borrow) slot after auto-correction, so check against debtSlot
    const debtSlot = collateralSlot === 'token0' ? 'token1' : 'token0';
    if (combined || (cfg && useFlashLoan(cfg.flashLoan, debtSlot) && cfg.flashLoanExecutor)) {
      let useCombined = combined;

      if (combined) {
        const supplySlot = debtSlot;
        const hasEarning = !!lendingProviderManager.bestMarkets.bestEarning?.[supplySlot];
        if (!hasEarning) {
          console.warn(`[LeverageHandler] No earning provider for ${supplySlot} — falling back to plain deleverage (skipping supply step)`);
          useCombined = false;
        }
      }

      const flashLoanFn = useCombined ? flashLoanDeleverageAndSupply : flashLoanDeleverage;
      console.log(`[LeverageHandler] Using flash loan for ${collateralSlot} ${useCombined ? 'deleverage+supply' : 'deleverage'}`);

      txResult = await flashLoanFn({
        collateralSlot,
        ...this._buildFlashLoanParams(collateralSlot, context),
        action: `CLOSE_LONG_TOKEN${collateralSlot === 'token0' ? '0' : '1'}`,
      });
    } else {
      // Regular deleverage (non-flash loan path)
      txResult = await deleverage({
        collateralSlot,
        tokenService,
        userAddress: signer.address,
        lendingProviderManager,
        signingWallet: signer,
        chain,
        aggregator: 'kyberswap',
        slippage: '1.0',
        approveToken: approveToken === true,
        signalPrice,
        signal,
        slippageMethod: cfg?.slippageMethod,
        meanPrice: cfg?.meanPrice,
        executionSignalBpsDiff: cfg?.executionSignalBpsDiff,
        thresholdMethod: cfg?.thresholdMethod,
        signalBps: cfg?.signalBps,
        action: `CLOSE_LONG_TOKEN${collateralSlot === 'token0' ? '0' : '1'}`,
        poolAddress: cfg?.poolAddress,
      });
    }

    return this._handleResult(txResult, context);
  }
}
