/**
 * Error Fix Action Handler
 *
 * Handles all FIX_* actions that correct error positions.
 * These are split into:
 * - Signal-independent fixes (deterministic target)
 * - Signal-dependent fixes (target encoded in action name)
 */

import { ActionHandler } from './ActionHandler.js';
import { Action } from '../constants.js';
import {
  fixSameTokenCollateralAndDebt,
  fixSingleCollateralBothDebt,
  fixBothCollateralNoDebtToToken0Supply,
  fixBothCollateralNoDebtToToken1Supply,
  fixBothCollateralToken0DebtToToken1,
  fixBothCollateralToken0DebtToToken0Supply,
  fixBothCollateralToken1DebtToToken0,
  fixBothCollateralToken1DebtToToken1Supply,
  fixBothDebtBothCollateralToToken0Debt,
  fixBothDebtBothCollateralToToken1Debt,
} from '../../leverage/operations.js';

export class ErrorFixHandler extends ActionHandler {
  constructor(config = {}) {
    super({ name: 'ErrorFixHandler', ...config });

    this.handledActions = new Set([
      // Signal-independent
      Action.FIX_TOKEN0_COLLATERAL_AND_DEBT,
      Action.FIX_TOKEN1_COLLATERAL_AND_DEBT,
      Action.FIX_BOTH_DEBT_TOKEN0_COLLATERAL,
      Action.FIX_BOTH_DEBT_TOKEN1_COLLATERAL,
      // Signal-dependent
      Action.FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN0_SUPPLY,
      Action.FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN1_SUPPLY,
      Action.FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN1,
      Action.FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN0_SUPPLY,
      Action.FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN0,
      Action.FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN1_SUPPLY,
      Action.FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN0_DEBT,
      Action.FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN1_DEBT,
    ]);
  }

  canHandle(action) {
    return this.handledActions.has(action);
  }

  async execute(action, context) {
    const commonParams = this._buildCommonParams(context);
    let txHash;
    let description;

    switch (action) {
      // Signal-independent fixes
      case Action.FIX_TOKEN0_COLLATERAL_AND_DEBT:
        description = 'TOKEN0_COLLATERAL_AND_DEBT → TOKEN0_SUPPLY';
        txHash = await fixSameTokenCollateralAndDebt({
          tokenSlot: 'token0',
          ...commonParams,
        });
        break;

      case Action.FIX_TOKEN1_COLLATERAL_AND_DEBT:
        description = 'TOKEN1_COLLATERAL_AND_DEBT → TOKEN1_SUPPLY';
        txHash = await fixSameTokenCollateralAndDebt({
          tokenSlot: 'token1',
          ...commonParams,
        });
        break;

      case Action.FIX_BOTH_DEBT_TOKEN0_COLLATERAL:
        description = 'BOTH_DEBT_TOKEN0_COLLATERAL → TOKEN0_COLLATERAL_AND_DEBT';
        txHash = await fixSingleCollateralBothDebt({
          collateralSlot: 'token0',
          ...commonParams,
        });
        break;

      case Action.FIX_BOTH_DEBT_TOKEN1_COLLATERAL:
        description = 'BOTH_DEBT_TOKEN1_COLLATERAL → TOKEN1_COLLATERAL_AND_DEBT';
        txHash = await fixSingleCollateralBothDebt({
          collateralSlot: 'token1',
          ...commonParams,
        });
        break;

      // Signal-dependent fixes - both collateral no debt
      case Action.FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN0_SUPPLY:
        description = 'BOTH_COLLATERAL_NO_DEBT → TOKEN0_SUPPLY';
        txHash = await fixBothCollateralNoDebtToToken0Supply({
          tokenService: context.tokenService,
          userAddress: context.signer.address,
          lendingProviderManager: context.lendingProviderManager,
          approveToken: context.approveToken === true,
        });
        break;

      case Action.FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN1_SUPPLY:
        description = 'BOTH_COLLATERAL_NO_DEBT → TOKEN1_SUPPLY';
        txHash = await fixBothCollateralNoDebtToToken1Supply({
          tokenService: context.tokenService,
          userAddress: context.signer.address,
          lendingProviderManager: context.lendingProviderManager,
          approveToken: context.approveToken === true,
        });
        break;

      // Signal-dependent fixes - both collateral with token0 debt
      case Action.FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN1:
        description = 'BOTH_COLLATERAL_TOKEN0_DEBT → TOKEN1';
        txHash = await fixBothCollateralToken0DebtToToken1(commonParams);
        break;

      case Action.FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN0_SUPPLY:
        description = 'BOTH_COLLATERAL_TOKEN0_DEBT → TOKEN0_SUPPLY';
        txHash = await fixBothCollateralToken0DebtToToken0Supply(commonParams);
        break;

      // Signal-dependent fixes - both collateral with token1 debt
      case Action.FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN0:
        description = 'BOTH_COLLATERAL_TOKEN1_DEBT → TOKEN0';
        txHash = await fixBothCollateralToken1DebtToToken0(commonParams);
        break;

      case Action.FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN1_SUPPLY:
        description = 'BOTH_COLLATERAL_TOKEN1_DEBT → TOKEN1_SUPPLY';
        txHash = await fixBothCollateralToken1DebtToToken1Supply(commonParams);
        break;

      // Signal-dependent fixes - both debt both collateral
      case Action.FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN0_DEBT:
        description = 'BOTH_DEBT_BOTH_COLLATERAL → BOTH_COLLATERAL_TOKEN0_DEBT';
        txHash = await fixBothDebtBothCollateralToToken0Debt(commonParams);
        break;

      case Action.FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN1_DEBT:
        description = 'BOTH_DEBT_BOTH_COLLATERAL → BOTH_COLLATERAL_TOKEN1_DEBT';
        txHash = await fixBothDebtBothCollateralToToken1Debt(commonParams);
        break;

      default:
        throw new Error(`[ErrorFixHandler] Unexpected action: ${action}`);
    }

    this._logStart(action, `Fixing ${description}...`);

    // Track successful tx hash for cache invalidation
    if (txHash && context.successfulTxHashes) {
      context.successfulTxHashes.push(txHash);
    }

    return { lastHash: txHash };
  }

  /**
   * Build common parameters for fix functions.
   * @private
   */
  _buildCommonParams(context) {
    return {
      tokenService: context.tokenService,
      userAddress: context.signer.address,
      lendingProviderManager: context.lendingProviderManager,
      signingWallet: context.signer,
      chain: context.chain,
      aggregator: 'kyberswap',
      slippage: '1.0',
      approveToken: context.approveToken === true,
      signalPrice: context.signalPrice,
    };
  }
}
