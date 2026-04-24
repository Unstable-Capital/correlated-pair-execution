/**
 * Position State Machine
 *
 * Encapsulates all position determination, signal calculation, and action
 * selection logic in a single cohesive unit. This provides:
 *
 * 1. Pure state determination from position data
 * 2. Signal calculation from price thresholds
 * 3. Action selection based on (position, signal) pairs
 * 4. State transition validation
 *
 * The state machine is stateless - it doesn't hold position state itself,
 * but provides methods to determine state from external data.
 */

import { Position, Signal, Action, isErrorPosition, isToken0Signal, isToken1Signal } from './constants.js';

export class PositionStateMachine {
  /**
   * @param {Object} config
   * @param {number} [config.token0TargetLTV] - Target LTV for token0 position
   * @param {number} [config.token1TargetLTV] - Target LTV for token1 position
   * @param {boolean} [config.flashLoanMode] - Enable combined flashloan actions (eliminates NEUTRAL as resting state)
   */
  constructor(config = {}) {
    this.token0TargetLTV = config.token0TargetLTV ?? 0.8;
    this.token1TargetLTV = config.token1TargetLTV ?? 0.8;
    this.flashLoanMode = config.flashLoanMode ?? false;
  }

  /**
   * Update target LTVs (e.g., when switching markets).
   * @param {number} token0LTV
   * @param {number} token1LTV
   */
  setTargetLTVs(token0LTV, token1LTV) {
    this.token0TargetLTV = token0LTV;
    this.token1TargetLTV = token1LTV;
  }

  /**
   * Enable or disable flashloan mode.
   * When enabled, combined actions are used to transition directly between
   * SUPPLY and LEVERAGED positions, eliminating NEUTRAL as a resting state.
   * @param {boolean} enabled
   */
  setFlashLoanMode(enabled) {
    this.flashLoanMode = enabled;
    console.log(`[StateMachine] FlashLoan mode ${enabled ? 'enabled' : 'disabled'}`);
  }

  // ===========================================================================
  // SIGNAL DETERMINATION
  // ===========================================================================

  /**
   * Determine trading signal based on current value relative to thresholds and mean.
   * @param {number} thresholdHigh - Upper threshold value
   * @param {number} thresholdLow - Lower threshold value
   * @param {number} mu - Mean value
   * @param {number} currentValue - Current market value
   * @returns {string} - Signal enum value
   * @throws {Error} - If unable to determine signal due to invalid parameters
   */
  determineSignal(thresholdHigh, thresholdLow, mu, currentValue) {
    // Validate inputs
    if (typeof thresholdHigh !== 'number' || typeof thresholdLow !== 'number' ||
        typeof mu !== 'number' || typeof currentValue !== 'number') {
      throw new Error('[StateMachine] All parameters must be numbers');
    }

    if (!Number.isFinite(thresholdHigh) || !Number.isFinite(thresholdLow) ||
        !Number.isFinite(mu) || !Number.isFinite(currentValue)) {
      throw new Error('[StateMachine] All parameters must be finite numbers');
    }

    if (thresholdHigh <= thresholdLow) {
      throw new Error('[StateMachine] thresholdHigh must be greater than thresholdLow');
    }

    if (mu < thresholdLow || mu > thresholdHigh) {
      throw new Error('[StateMachine] mu must be between thresholdLow and thresholdHigh');
    }

    // Determine signal based on current value
    if (currentValue >= thresholdHigh) {
      console.log(`[Signal] TOKEN1_BUY: price (${currentValue.toFixed(10)}) >= thresholdHigh (${thresholdHigh.toFixed(10)})`);
      return Signal.TOKEN1_BUY;
    } else if (currentValue >= mu && currentValue < thresholdHigh) {
      console.log(`[Signal] TOKEN0_MEAN_REVERT: thresholdHigh (${thresholdHigh.toFixed(10)}) > price (${currentValue.toFixed(10)}) >= mu (${mu.toFixed(10)})`);
      return Signal.TOKEN0_MEAN_REVERT;
    } else if (currentValue > thresholdLow && currentValue < mu) {
      console.log(`[Signal] TOKEN1_MEAN_REVERT: mu (${mu.toFixed(10)}) > price (${currentValue.toFixed(10)}) > thresholdLow (${thresholdLow.toFixed(10)})`);
      return Signal.TOKEN1_MEAN_REVERT;
    } else if (currentValue <= thresholdLow) {
      console.log(`[Signal] TOKEN0_BUY: price (${currentValue.toFixed(10)}) <= thresholdLow (${thresholdLow.toFixed(10)})`);
      return Signal.TOKEN0_BUY;
    }

    // Should never reach here given the logic above
    throw new Error(`[StateMachine] Unable to categorize price (${currentValue}) with thresholds`);
  }

  // ===========================================================================
  // POSITION DETERMINATION
  // ===========================================================================

  /**
   * Determine position from provider-level data.
   * Delegates to individual provider's determinePosition() method.
   *
   * @param {Array} providers - Providers with non-zero positions (from getNonZeroProviders())
   * @param {Object} [walletPosition] - Wallet balances { token0: { wallet }, token1: { wallet } } (unused, for API compatibility)
   * @returns {string} - Position enum value
   */
  determinePosition(providers = [], walletPosition = {}) {
    // Filter to only providers with actual non-zero positions
    let activeProviders = providers.filter(p => p.hasNonZeroPosition());

    // Euler dedup: when a lending provider has active debt, its collateral vault shares
    // also appear in the earning provider for the same vault. Exclude the earning provider
    // to avoid false MULTI_MARKET detection.
    // Edge cases that still trigger MULTI_MARKET (all practically impossible via normal pipeline):
    //   - Both token0 and token1 earning vaults have deposits (no debt) → MULTI_MARKET
    //   - Leveraged position + earning deposit in the OTHER vault → MULTI_MARKET
    // These would require manual deposits and are correctly flagged for manual resolution.
    const eulerCollateralVaults = new Set();
    for (const p of activeProviders) {
      if (p.protocol === 'euler' && p.marketType === 'lending') {
        try {
          const pos = p.readPosition();
          const hasDebt = Number(pos.token0?.debt || 0) > 0 || Number(pos.token1?.debt || 0) > 0;
          if (hasDebt && p.collateralVaultAddress) {
            eulerCollateralVaults.add(p.collateralVaultAddress);
          }
        } catch { /* cache incomplete */ }
      }
    }
    if (eulerCollateralVaults.size > 0) {
      activeProviders = activeProviders.filter(p =>
        !(p.protocol === 'euler' && p.marketType === 'earning' && eulerCollateralVaults.has(p.vaultAddress))
      );
    }

    // MULTI-MARKET ERROR SCENARIO
    if (activeProviders.length > 1) {
      console.log(`[Position] MULTI_MARKET: ${activeProviders.length} active providers`);
      return Position.MULTI_MARKET;
    }

    // NO ACTIVE PROVIDERS
    if (activeProviders.length === 0) {
      console.log('[Position] NEUTRAL: no active providers');
      return Position.NEUTRAL;
    }

    // SINGLE PROVIDER - delegate to provider's determinePosition
    const provider = activeProviders[0];
    const position = provider.determinePosition(this.token0TargetLTV, this.token1TargetLTV);
    console.log(`[Position] ${position}: delegated to provider ${provider.id}`);
    return position;
  }

  // ===========================================================================
  // ACTION DETERMINATION
  // ===========================================================================

  /**
   * Determine action based on position and signal.
   * @param {string} position - Current position enum value
   * @param {string} signal - Trading signal enum value
   * @param {Object} [context] - Additional context for multi-market scenarios
   * @param {Object} [context.marketToUnwind] - Market to unwind for MULTI_MARKET position
   * @returns {string} - Action enum value
   */
  determineAction(position, signal, context = {}) {
    // MULTI-MARKET ERROR SCENARIO
    if (position === Position.MULTI_MARKET) {
      const { marketToUnwind } = context;
      if (!marketToUnwind) {
        throw new Error('[StateMachine] MULTI_MARKET requires context.marketToUnwind');
      }
      return this._getMultiMarketAction(marketToUnwind);
    }

    // SINGLE-MARKET ERROR POSITIONS
    const errorAction = this._getErrorPositionAction(position, signal);
    if (errorAction) {
      return errorAction;
    }

    // VALID POSITIONS - table-driven lookup handles both regular and flashloan modes
    return this._getValidPositionAction(position, signal);
  }

  /**
   * Get action for multi-market error position.
   * @private
   */
  _getMultiMarketAction(marketToUnwind) {
    const { token, marketType, marketId } = marketToUnwind;

    if (marketType === 'earning') {
      if (token === 'token0') {
        console.log(`[Action] Unwind token0 from earning market ${marketId} -> TOKEN0_WITHDRAW`);
        return Action.TOKEN0_WITHDRAW;
      } else {
        console.log(`[Action] Unwind token1 from earning market ${marketId} -> TOKEN1_WITHDRAW`);
        return Action.TOKEN1_WITHDRAW;
      }
    } else if (marketType === 'lending') {
      if (token === 'token0') {
        console.log(`[Action] Unwind token0 from lending market ${marketId} -> CLOSE_LONG_TOKEN0`);
        return Action.CLOSE_LONG_TOKEN0;
      } else {
        console.log(`[Action] Unwind token1 from lending market ${marketId} -> CLOSE_LONG_TOKEN1`);
        return Action.CLOSE_LONG_TOKEN1;
      }
    }

    throw new Error(`[StateMachine] Unknown marketType ${marketType} for unwinding`);
  }

  /**
   * Get action for error positions.
   * @private
   */
  _getErrorPositionAction(position, signal) {
    // Same-token collateral and debt errors (signal-independent)
    if (position === Position.TOKEN0_COLLATERAL_AND_DEBT) {
      console.log(`[Action] FIX_TOKEN0_COLLATERAL_AND_DEBT: position=${position}`);
      return Action.FIX_TOKEN0_COLLATERAL_AND_DEBT;
    }
    if (position === Position.TOKEN1_COLLATERAL_AND_DEBT) {
      console.log(`[Action] FIX_TOKEN1_COLLATERAL_AND_DEBT: position=${position}`);
      return Action.FIX_TOKEN1_COLLATERAL_AND_DEBT;
    }

    // Both collateral errors (signal-dependent)
    if (position === Position.BOTH_COLLATERAL_NO_DEBT) {
      if (isToken1Signal(signal)) {
        console.log(`[Action] FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN1_SUPPLY: position=${position}, signal=${signal}`);
        return Action.FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN1_SUPPLY;
      }
      console.log(`[Action] FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN0_SUPPLY: position=${position}, signal=${signal}`);
      return Action.FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN0_SUPPLY;
    }

    if (position === Position.BOTH_COLLATERAL_TOKEN0_DEBT) {
      if (isToken1Signal(signal)) {
        console.log(`[Action] FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN1: position=${position}, signal=${signal}`);
        return Action.FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN1;
      }
      console.log(`[Action] FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN0_SUPPLY: position=${position}, signal=${signal}`);
      return Action.FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN0_SUPPLY;
    }

    if (position === Position.BOTH_COLLATERAL_TOKEN1_DEBT) {
      if (isToken0Signal(signal)) {
        console.log(`[Action] FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN0: position=${position}, signal=${signal}`);
        return Action.FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN0;
      }
      console.log(`[Action] FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN1_SUPPLY: position=${position}, signal=${signal}`);
      return Action.FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN1_SUPPLY;
    }

    // Both debt errors
    if (position === Position.BOTH_DEBT_BOTH_COLLATERAL) {
      if (isToken1Signal(signal)) {
        console.log(`[Action] FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN0_DEBT: position=${position}, signal=${signal}`);
        return Action.FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN0_DEBT;
      }
      console.log(`[Action] FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN1_DEBT: position=${position}, signal=${signal}`);
      return Action.FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN1_DEBT;
    }

    if (position === Position.BOTH_DEBT_TOKEN0_COLLATERAL) {
      console.log(`[Action] FIX_BOTH_DEBT_TOKEN0_COLLATERAL: position=${position}`);
      return Action.FIX_BOTH_DEBT_TOKEN0_COLLATERAL;
    }

    if (position === Position.BOTH_DEBT_TOKEN1_COLLATERAL) {
      console.log(`[Action] FIX_BOTH_DEBT_TOKEN1_COLLATERAL: position=${position}`);
      return Action.FIX_BOTH_DEBT_TOKEN1_COLLATERAL;
    }

    if (position === Position.BOTH_DEBT_NO_COLLATERAL) {
      if (isToken1Signal(signal)) {
        console.log(`[Action] CLOSE_LONG_TOKEN0 (BOTH_DEBT_NO_COLLATERAL): signal=${signal}`);
        return Action.CLOSE_LONG_TOKEN0;
      }
      console.log(`[Action] CLOSE_LONG_TOKEN1 (BOTH_DEBT_NO_COLLATERAL): signal=${signal}`);
      return Action.CLOSE_LONG_TOKEN1;
    }

    return null; // Not an error position
  }

  /**
   * Action lookup table for valid positions.
   * Maps (position, signal) → { regular: Action, flashLoan: Action }
   *
   * Design notes:
   * - Regular mode: SUPPLY positions use WITHDRAW, then leverage on next cycle
   * - FlashLoan mode: Combined actions transition directly (WITHDRAW_AND_LONG, CLOSE_LONG_AND_SUPPLY)
   * - FlashLoan mode eliminates NEUTRAL as a resting state
   * @private
   */
  static ACTION_TABLE = {
    // TOKEN0_BUY signal - want TOKEN0_LONG
    [Signal.TOKEN0_BUY]: {
      [Position.TOKEN0_SUPPLY]: { regular: Action.TOKEN0_WITHDRAW, flashLoan: Action.WITHDRAW_AND_LONG_TOKEN0 },
      [Position.TOKEN1_SUPPLY]: { regular: Action.TOKEN1_WITHDRAW, flashLoan: Action.WITHDRAW_AND_LONG_TOKEN0 },
      [Position.TOKEN0]: { regular: Action.LONG_TOKEN0, flashLoan: Action.LONG_TOKEN0 },
      [Position.NEUTRAL]: { regular: Action.LONG_TOKEN0, flashLoan: Action.LONG_TOKEN0 },
      [Position.TOKEN1]: { regular: Action.CLOSE_LONG_TOKEN1, flashLoan: Action.CLOSE_LONG_TOKEN1_AND_SUPPLY },
      [Position.TOKEN1_FULLY_LEVERAGED]: { regular: Action.CLOSE_LONG_TOKEN1, flashLoan: Action.CLOSE_LONG_TOKEN1_AND_SUPPLY },
    },
    // TOKEN1_BUY signal - want TOKEN1_LONG
    [Signal.TOKEN1_BUY]: {
      [Position.TOKEN0_SUPPLY]: { regular: Action.TOKEN0_WITHDRAW, flashLoan: Action.WITHDRAW_AND_LONG_TOKEN1 },
      [Position.TOKEN1_SUPPLY]: { regular: Action.TOKEN1_WITHDRAW, flashLoan: Action.WITHDRAW_AND_LONG_TOKEN1 },
      [Position.TOKEN1]: { regular: Action.LONG_TOKEN1, flashLoan: Action.LONG_TOKEN1 },
      [Position.NEUTRAL]: { regular: Action.LONG_TOKEN1, flashLoan: Action.LONG_TOKEN1 },
      [Position.TOKEN0]: { regular: Action.CLOSE_LONG_TOKEN0, flashLoan: Action.CLOSE_LONG_TOKEN0_AND_SUPPLY },
      [Position.TOKEN0_FULLY_LEVERAGED]: { regular: Action.CLOSE_LONG_TOKEN0, flashLoan: Action.CLOSE_LONG_TOKEN0_AND_SUPPLY },
    },
    // TOKEN0_MEAN_REVERT signal - exit TOKEN0_LONG, steady state is TOKEN1_SUPPLY
    [Signal.TOKEN0_MEAN_REVERT]: {
      [Position.TOKEN0]: { regular: Action.CLOSE_LONG_TOKEN0, flashLoan: Action.CLOSE_LONG_TOKEN0_AND_SUPPLY },
      [Position.TOKEN0_FULLY_LEVERAGED]: { regular: Action.CLOSE_LONG_TOKEN0, flashLoan: Action.CLOSE_LONG_TOKEN0_AND_SUPPLY },
      [Position.NEUTRAL]: { regular: Action.TOKEN0_SUPPLY, flashLoan: Action.TOKEN1_SUPPLY },
      [Position.TOKEN0_SUPPLY]: { regular: Action.NO_ACTION, flashLoan: Action.NO_ACTION },
      [Position.TOKEN1_SUPPLY]: { regular: Action.NO_ACTION, flashLoan: Action.NO_ACTION },
    },
    // TOKEN1_MEAN_REVERT signal - exit TOKEN1_LONG, steady state is TOKEN0_SUPPLY
    [Signal.TOKEN1_MEAN_REVERT]: {
      [Position.TOKEN1]: { regular: Action.CLOSE_LONG_TOKEN1, flashLoan: Action.CLOSE_LONG_TOKEN1_AND_SUPPLY },
      [Position.TOKEN1_FULLY_LEVERAGED]: { regular: Action.CLOSE_LONG_TOKEN1, flashLoan: Action.CLOSE_LONG_TOKEN1_AND_SUPPLY },
      [Position.NEUTRAL]: { regular: Action.TOKEN1_SUPPLY, flashLoan: Action.TOKEN0_SUPPLY },
      [Position.TOKEN0_SUPPLY]: { regular: Action.NO_ACTION, flashLoan: Action.NO_ACTION },
      [Position.TOKEN1_SUPPLY]: { regular: Action.NO_ACTION, flashLoan: Action.NO_ACTION },
    },
  };

  /**
   * Get action for valid positions (both regular and flashloan modes).
   * @private
   */
  _getValidPositionAction(position, signal) {
    const signalActions = PositionStateMachine.ACTION_TABLE[signal];
    const entry = signalActions?.[position];

    if (!entry) {
      console.log(`[Action] NO_ACTION: signal=${signal}, position=${position}`);
      return Action.NO_ACTION;
    }

    const action = this.flashLoanMode ? entry.flashLoan : entry.regular;
    const modeLabel = this.flashLoanMode ? ' (flashloan mode)' : '';
    console.log(`[Action] ${action}: signal=${signal}, position=${position}${modeLabel}`);
    return action;
  }

  // ===========================================================================
  // COMBINED FLOW
  // ===========================================================================

  /**
   * Complete state transition: determine signal, position, and action.
   * @param {Object} params
   * @param {Object} params.thresholds - { thresholdHigh, thresholdLow, mu, currentValue }
   * @param {Array} params.providers - Providers with non-zero positions
   * @param {Object} [params.walletPosition] - Wallet balances { token0: { wallet }, token1: { wallet } }
   * @param {Object} [params.context] - Additional context (e.g., marketToUnwind)
   * @returns {{ signal: string, position: string, action: string }}
   */
  computeTransition(params) {
    const { thresholds, providers = [], walletPosition = {}, context = {} } = params;

    // Determine signal
    const signal = this.determineSignal(
      thresholds.thresholdHigh,
      thresholds.thresholdLow,
      thresholds.mu,
      thresholds.currentValue
    );

    // Determine position
    const position = this.determinePosition(providers, walletPosition);

    // Determine action
    const action = this.determineAction(position, signal, context);

    return { signal, position, action };
  }

  // ===========================================================================
  // VALIDATION
  // ===========================================================================

  /**
   * Check if a position is an error state.
   * @param {string} position - Position enum value
   * @returns {boolean}
   */
  isErrorPosition(position) {
    return isErrorPosition(position);
  }

  /**
   * Get valid target positions for a given position.
   * @param {string} position - Current position
   * @returns {Array<string>} - Valid target positions
   */
  getValidTargetPositions(position) {
    const targets = {
      [Position.NEUTRAL]: [Position.TOKEN0, Position.TOKEN1, Position.TOKEN0_SUPPLY, Position.TOKEN1_SUPPLY],
      [Position.TOKEN0]: [Position.TOKEN0_FULLY_LEVERAGED, Position.TOKEN0_SUPPLY, Position.NEUTRAL],
      [Position.TOKEN0_FULLY_LEVERAGED]: [Position.TOKEN0, Position.TOKEN0_SUPPLY, Position.NEUTRAL],
      [Position.TOKEN0_SUPPLY]: [Position.TOKEN0, Position.TOKEN0_FULLY_LEVERAGED, Position.NEUTRAL],
      [Position.TOKEN1]: [Position.TOKEN1_FULLY_LEVERAGED, Position.TOKEN1_SUPPLY, Position.NEUTRAL],
      [Position.TOKEN1_FULLY_LEVERAGED]: [Position.TOKEN1, Position.TOKEN1_SUPPLY, Position.NEUTRAL],
      [Position.TOKEN1_SUPPLY]: [Position.TOKEN1, Position.TOKEN1_FULLY_LEVERAGED, Position.NEUTRAL],
    };
    return targets[position] || [];
  }
}

// Export singleton for backward compatibility
export const positionStateMachine = new PositionStateMachine();
