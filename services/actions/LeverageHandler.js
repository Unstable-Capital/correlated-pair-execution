/**
 * Leverage/Deleverage Action Handler
 *
 * Handles LONG_TOKEN0, LONG_TOKEN1, CLOSE_LONG_TOKEN0, CLOSE_LONG_TOKEN1 actions.
 * Supports both regular and flash loan execution paths.
 */

import { ActionHandler } from './ActionHandler.js';
import { Action } from '../constants.js';
import { leverage, deleverage } from '../../leverage/operations.js';
import { flashLoanLeverage, flashLoanDeleverage } from '../../leverage/flashLoanLeverage.js';
import { useFlashLoan } from '../../leverage/flashLoan/index.js';

export class LeverageHandler extends ActionHandler {
  constructor(config = {}) {
    super({ name: 'LeverageHandler', ...config });

    this.handledActions = new Set([
      Action.LONG_TOKEN0,
      Action.LONG_TOKEN1,
      Action.CLOSE_LONG_TOKEN0,
      Action.CLOSE_LONG_TOKEN1,
    ]);
  }

  canHandle(action) {
    return this.handledActions.has(action);
  }

  async execute(action, context) {
    const { tokenService, signer, lendingProviderManager, chain, cfg } = context;
    const { approveToken, signalPrice, requireLido } = context;

    let result;

    switch (action) {
      case Action.LONG_TOKEN0:
        result = await this._executeLeverage('token0', context);
        break;

      case Action.LONG_TOKEN1:
        result = await this._executeLeverage('token1', context);
        break;

      case Action.CLOSE_LONG_TOKEN0:
        result = await this._executeDeleverage('token0', context);
        break;

      case Action.CLOSE_LONG_TOKEN1:
        result = await this._executeDeleverage('token1', context);
        break;

      default:
        throw new Error(`[LeverageHandler] Unexpected action: ${action}`);
    }

    return result;
  }

  async _executeLeverage(targetSlot, context) {
    const { tokenService, signer, lendingProviderManager, chain, cfg, gasFetchPromise } = context;
    const { approveToken, signalPrice, signal, requireLido } = context;

    const tokenSymbol = tokenService.getSymbol(targetSlot);
    const actionDesc = requireLido
      ? `LONG ${targetSlot === 'token0' ? 'wstETH' : 'ETH'} (leverage ${targetSlot})`
      : `LONG ${tokenSymbol} (leverage ${targetSlot})`;

    this._logStart(`${targetSlot.toUpperCase()}_LEVERAGE`, actionDesc);

    let txResult;
    if (cfg && useFlashLoan(cfg.flashLoan, targetSlot) && cfg.flashLoanExecutor) {
      console.log(`[LeverageHandler] Using flash loan for ${targetSlot} leverage`);
      // Debt token is opposite of targetSlot (we borrow to buy targetSlot)
      const debtSlot = targetSlot === 'token0' ? 'token1' : 'token0';
      txResult = await flashLoanLeverage({
        targetSlot,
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
        action: `LONG_TOKEN${targetSlot === 'token0' ? '0' : '1'}`,
        estimateGas: cfg.estimateGas,
        // Use cached provider from startup to skip redundant liquidity check
        forceFlashLoanProvider: cfg.flashLoanProviders?.[debtSlot],
        // Pre-fetched gas data (runs in parallel with quote fetching)
        gasFetchPromise,
      });
    } else {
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
      });
    }

    // Extract txHash from result (flash loan returns {txHash}, regular returns hash string)
    const lastHash = txResult?.txHash || txResult;

    // Track successful tx hash for cache invalidation
    if (lastHash && context.successfulTxHashes) {
      context.successfulTxHashes.push(lastHash);
    }

    return { lastHash };
  }

  async _executeDeleverage(collateralSlot, context) {
    const { tokenService, signer, lendingProviderManager, chain, cfg, gasFetchPromise } = context;
    const { approveToken, signalPrice, signal, requireLido } = context;

    const tokenSymbol = tokenService.getSymbol(collateralSlot);
    const actionDesc = requireLido
      ? `Deleverage ${collateralSlot} (close/reduce ${collateralSlot === 'token0' ? 'wstETH' : 'ETH'} position)`
      : `Deleverage ${collateralSlot} (close/reduce ${tokenSymbol} position)`;

    this._logStart(`${collateralSlot.toUpperCase()}_DELEVERAGE`, actionDesc);

    let txResult;
    if (cfg && useFlashLoan(cfg.flashLoan, collateralSlot) && cfg.flashLoanExecutor) {
      console.log(`[LeverageHandler] Using flash loan for ${collateralSlot} deleverage`);
      // Debt token is opposite of collateralSlot (we repay debt to free collateral)
      const debtSlot = collateralSlot === 'token0' ? 'token1' : 'token0';
      txResult = await flashLoanDeleverage({
        collateralSlot,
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
        action: `CLOSE_LONG_TOKEN${collateralSlot === 'token0' ? '0' : '1'}`,
        estimateGas: cfg.estimateGas,
        // Use cached provider from startup to skip redundant liquidity check
        forceFlashLoanProvider: cfg.flashLoanProviders?.[debtSlot],
        // Pre-fetched gas data (runs in parallel with quote fetching)
        gasFetchPromise,
      });
    } else {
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
      });
    }

    // Extract txHash from result (flash loan returns {txHash}, regular returns hash string)
    const lastHash = txResult?.txHash || txResult;

    // Track successful tx hash for cache invalidation
    if (lastHash && context.successfulTxHashes) {
      context.successfulTxHashes.push(lastHash);
    }

    return { lastHash };
  }
}
