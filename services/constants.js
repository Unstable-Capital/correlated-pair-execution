/**
 * Shared constants and enums for the trading execution system.
 *
 * This file centralizes all enums to avoid duplication and ensure consistency
 * across modules.
 */

/**
 * Trading signals based on price relative to thresholds and mean.
 */
export const Signal = {
  TOKEN0_BUY: 'TOKEN0_BUY',         // Price <= thresholdLow: buy token0
  TOKEN1_MEAN_REVERT: 'TOKEN1_MEAN_REVERT', // thresholdLow < price < mu: mean revert to token1
  TOKEN0_MEAN_REVERT: 'TOKEN0_MEAN_REVERT', // mu <= price < thresholdHigh: mean revert to token0
  TOKEN1_BUY: 'TOKEN1_BUY',         // Price >= thresholdHigh: buy token1
};

/**
 * Position states representing current portfolio configuration.
 */
export const Position = {
  // Multi-market error position
  MULTI_MARKET: 'MULTI_MARKET',

  // Single-market error positions
  BOTH_DEBT_BOTH_COLLATERAL: 'BOTH_DEBT_BOTH_COLLATERAL',
  BOTH_DEBT_TOKEN0_COLLATERAL: 'BOTH_DEBT_TOKEN0_COLLATERAL',
  BOTH_DEBT_TOKEN1_COLLATERAL: 'BOTH_DEBT_TOKEN1_COLLATERAL',
  BOTH_DEBT_NO_COLLATERAL: 'BOTH_DEBT_NO_COLLATERAL',
  BOTH_COLLATERAL_TOKEN0_DEBT: 'BOTH_COLLATERAL_TOKEN0_DEBT',
  BOTH_COLLATERAL_TOKEN1_DEBT: 'BOTH_COLLATERAL_TOKEN1_DEBT',
  BOTH_COLLATERAL_NO_DEBT: 'BOTH_COLLATERAL_NO_DEBT',
  TOKEN0_COLLATERAL_AND_DEBT: 'TOKEN0_COLLATERAL_AND_DEBT',
  TOKEN1_COLLATERAL_AND_DEBT: 'TOKEN1_COLLATERAL_AND_DEBT',

  // Valid positions
  TOKEN0: 'TOKEN0',
  TOKEN0_FULLY_LEVERAGED: 'TOKEN0_FULLY_LEVERAGED',
  TOKEN0_SUPPLY: 'TOKEN0_SUPPLY',
  TOKEN1: 'TOKEN1',
  TOKEN1_FULLY_LEVERAGED: 'TOKEN1_FULLY_LEVERAGED',
  TOKEN1_SUPPLY: 'TOKEN1_SUPPLY',
  NEUTRAL: 'NEUTRAL',
};

/**
 * Trading actions to transition between positions.
 *
 * Naming convention:
 * - LONG_TOKEN0: Go long on token0 (token0 = collateral, token1 = borrowed)
 * - CLOSE_LONG_TOKEN0: Close long on token0 (repay token1 debt, withdraw token0 collateral)
 */
export const Action = {
  // Normal trading actions
  LONG_TOKEN0: 'LONG_TOKEN0',           // Long token0: borrow token1, swap to token0, add collateral
  LONG_TOKEN1: 'LONG_TOKEN1',           // Long token1: borrow token0, swap to token1, add collateral
  CLOSE_LONG_TOKEN0: 'CLOSE_LONG_TOKEN0', // Close long token0: withdraw collateral, swap to token1, repay debt
  CLOSE_LONG_TOKEN1: 'CLOSE_LONG_TOKEN1', // Close long token1: withdraw collateral, swap to token0, repay debt
  TOKEN0_SUPPLY: 'TOKEN0_SUPPLY',
  TOKEN1_SUPPLY: 'TOKEN1_SUPPLY',
  TOKEN0_WITHDRAW: 'TOKEN0_WITHDRAW',
  TOKEN1_WITHDRAW: 'TOKEN1_WITHDRAW',
  NO_ACTION: 'NO_ACTION',

  // Combined flashloan actions (atomic supply→leverage and leverage→supply transitions)
  // These eliminate NEUTRAL as a resting state in flashloan mode
  WITHDRAW_AND_LONG_TOKEN0: 'WITHDRAW_AND_LONG_TOKEN0', // TOKEN0/1_SUPPLY → TOKEN0_LONG (withdraw + leverage in one tx)
  WITHDRAW_AND_LONG_TOKEN1: 'WITHDRAW_AND_LONG_TOKEN1', // TOKEN0/1_SUPPLY → TOKEN1_LONG (withdraw + leverage in one tx)
  CLOSE_LONG_TOKEN0_AND_SUPPLY: 'CLOSE_LONG_TOKEN0_AND_SUPPLY', // TOKEN0_LONG → TOKEN1_SUPPLY (deleverage + supply in one tx)
  CLOSE_LONG_TOKEN1_AND_SUPPLY: 'CLOSE_LONG_TOKEN1_AND_SUPPLY', // TOKEN1_LONG → TOKEN0_SUPPLY (deleverage + supply in one tx)

  // Error-correcting actions (signal-independent)
  FIX_TOKEN0_COLLATERAL_AND_DEBT: 'FIX_TOKEN0_COLLATERAL_AND_DEBT',
  FIX_TOKEN1_COLLATERAL_AND_DEBT: 'FIX_TOKEN1_COLLATERAL_AND_DEBT',
  FIX_BOTH_DEBT_TOKEN0_COLLATERAL: 'FIX_BOTH_DEBT_TOKEN0_COLLATERAL',
  FIX_BOTH_DEBT_TOKEN1_COLLATERAL: 'FIX_BOTH_DEBT_TOKEN1_COLLATERAL',

  // Error-correcting actions (signal-dependent, target encoded in name)
  FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN0_SUPPLY: 'FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN0_SUPPLY',
  FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN1_SUPPLY: 'FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN1_SUPPLY',
  FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN1: 'FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN1',
  FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN0_SUPPLY: 'FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN0_SUPPLY',
  FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN0: 'FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN0',
  FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN1_SUPPLY: 'FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN1_SUPPLY',
  FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN0_DEBT: 'FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN0_DEBT',
  FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN1_DEBT: 'FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN1_DEBT',
};

/**
 * Market identifiers for lending operations.
 */
export const Market = {
  TOKEN0: 'token0',
  TOKEN1: 'token1',
};

/**
 * Slippage calculation methods for swap execution.
 */
export const SlippageMethod = {
  ADAPTIVE: 'adaptive',
  TARGET_BPS: 'targetBps',
};

/**
 * Threshold calculation methods for signal generation.
 */
export const ThresholdMethod = {
  PERCENTILE: 'percentile',
  BPS: 'bps',
};

/**
 * Market roles indicating a provider's purpose in the strategy.
 * Each provider can have one or more roles.
 *
 * Naming convention:
 * - TOKEN0_EARNING: Earn yield on token0 deposits
 * - TOKEN0_BORROW: Borrow token0 (implies token1 is collateral for LONG_TOKEN1)
 */
export const MarketRole = Object.freeze({
  TOKEN0_EARNING: 'TOKEN0_EARNING', // Provider earns yield on token0
  TOKEN1_EARNING: 'TOKEN1_EARNING', // Provider earns yield on token1
  TOKEN0_BORROW: 'TOKEN0_BORROW',   // Provider borrows token0 (token1 is collateral) - used for LONG_TOKEN1
  TOKEN1_BORROW: 'TOKEN1_BORROW',   // Provider borrows token1 (token0 is collateral) - used for LONG_TOKEN0
});

/**
 * Check if a position is an error state that needs fixing.
 * @param {string} position - Position enum value
 * @returns {boolean}
 */
export function isErrorPosition(position) {
  return [
    Position.MULTI_MARKET,
    Position.BOTH_DEBT_BOTH_COLLATERAL,
    Position.BOTH_DEBT_TOKEN0_COLLATERAL,
    Position.BOTH_DEBT_TOKEN1_COLLATERAL,
    Position.BOTH_DEBT_NO_COLLATERAL,
    Position.BOTH_COLLATERAL_TOKEN0_DEBT,
    Position.BOTH_COLLATERAL_TOKEN1_DEBT,
    Position.BOTH_COLLATERAL_NO_DEBT,
    Position.TOKEN0_COLLATERAL_AND_DEBT,
    Position.TOKEN1_COLLATERAL_AND_DEBT,
  ].includes(position);
}

/**
 * Check if an action is an error-fixing action.
 * @param {string} action - Action enum value
 * @returns {boolean}
 */
export function isFixAction(action) {
  return action.startsWith('FIX_');
}

/**
 * Check if a signal favors token0.
 * @param {string} signal - Signal enum value
 * @returns {boolean}
 */
export function isToken0Signal(signal) {
  return signal === Signal.TOKEN0_BUY || signal === Signal.TOKEN1_MEAN_REVERT;
}

/**
 * Check if a signal favors token1.
 * @param {string} signal - Signal enum value
 * @returns {boolean}
 */
export function isToken1Signal(signal) {
  return signal === Signal.TOKEN1_BUY || signal === Signal.TOKEN0_MEAN_REVERT;
}

/**
 * Check if a signal is a mean reversion signal.
 * Mean revert signals target the mean price, not an offset from it.
 * @param {string} signal - Signal enum value
 * @returns {boolean}
 */
export function isMeanRevertSignal(signal) {
  return signal === Signal.TOKEN0_MEAN_REVERT || signal === Signal.TOKEN1_MEAN_REVERT;
}

/**
 * Check if an action is a combined flashloan action.
 * Combined actions perform atomic supply→leverage or leverage→supply transitions.
 * @param {string} action - Action enum value
 * @returns {boolean}
 */
export function isCombinedFlashLoanAction(action) {
  return [
    Action.WITHDRAW_AND_LONG_TOKEN0,
    Action.WITHDRAW_AND_LONG_TOKEN1,
    Action.CLOSE_LONG_TOKEN0_AND_SUPPLY,
    Action.CLOSE_LONG_TOKEN1_AND_SUPPLY,
  ].includes(action);
}
