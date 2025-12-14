import jStat from 'jstat';
import { ethers } from 'ethers';
import fs from 'fs';
import { leverage, deleverage, Market } from '../leverage/common.js';
import { checkPosition } from './utils.js';
import { logTrade } from './logger.js';
import { LendingProviderManager, MultiMarketPosition } from '../leverage/providers.js';

// Enums for type safety and consistency
export const Position = {
  // Multi market error position to correct back to valid ones
  MULTI_MARKET: 'MULTI_MARKET',

  // Single market error positions to correct back to valid ones
  // Should be returned after we check for multi markets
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
  // Should be returned after we check for single market error positions
  TOKEN0: 'TOKEN0',
  TOKEN0_FULLY_LEVERAGED: 'TOKEN0_FULLY_LEVERAGED',
  TOKEN0_SUPPLY: 'TOKEN0_SUPPLY',
  TOKEN1: 'TOKEN1', 
  TOKEN1_FULLY_LEVERAGED: 'TOKEN1_FULLY_LEVERAGED',
  TOKEN1_SUPPLY: 'TOKEN1_SUPPLY',
  NEUTRAL: 'NEUTRAL',
};

export const Signal = {
  TOKEN0_BUY: 'TOKEN0_BUY',
  TOKEN1_MEAN_REVERT: 'TOKEN1_MEAN_REVERT',
  TOKEN0_MEAN_REVERT: 'TOKEN0_MEAN_REVERT',
  TOKEN1_BUY: 'TOKEN1_BUY'
};

export const Action = {
  TOKEN0_LEVERAGE: 'TOKEN0_LEVERAGE',
  TOKEN1_LEVERAGE: 'TOKEN1_LEVERAGE',
  TOKEN0_DELEVERAGE: 'TOKEN0_DELEVERAGE',
  TOKEN1_DELEVERAGE: 'TOKEN1_DELEVERAGE',
  TOKEN0_SUPPLY: 'TOKEN0_SUPPLY',
  TOKEN1_SUPPLY: 'TOKEN1_SUPPLY',
  TOKEN0_WITHDRAW: 'TOKEN0_WITHDRAW',
  TOKEN1_WITHDRAW: 'TOKEN1_WITHDRAW',
  NO_ACTION: 'NO_ACTION'
};

let position = null;   // Position enum value or null
let entryRatio = null; // ratio at entry (for Lido mode) or price at entry (for non-Lido mode)

/**
 * Determine position based on net token balances (wallet + collateral - debt) in USD value
 * @param {Object} positionData - Object containing token balances, Aave data, and oracle prices
 * @param {number} token0TargetLTV - Target LTV for token0 position for the active lending market
 * @param {number} token1TargetLTV - Target LTV for token1 position for the active lending market
 * @param {LendingProviderManager} lendingProviderManager - Lending provider instance and metadata
 * @returns {{position: string, multiMarketPositions: string[]}} - Position enum value and array of MultiMarketPosition enums (kept for future, currently unused)
 * @throws {Error} - If unable to determine position due to invalid data
 */
function determinePosition(positionData, token0TargetLTV, token1TargetLTV, lendingProviderManager) {
  try {
    // MULTI MARKET ERROR SCENARIOS
    // Check if we have multiple distinct market IDs with non-zero positions
    // Note: Aave can have both lend and earn on the same market ID, which is NOT a multi-market error
    const uniqueMarketIds = new Set(lendingProviderManager.nonZeroMarketIds);

    if (uniqueMarketIds.size > 1) {
      // Multiple distinct markets - this is a MULTI_MARKET error scenario
      // Compute which specific positions we're in (e.g., [TOKEN0_LEND, TOKEN1_EARN])
      // const multiMarketPositions = lendingProviderManager.getMultiMarketPosition();
      // console.log(`[Position] MULTI_MARKET detected: ${uniqueMarketIds.size} distinct markets (${Array.from(uniqueMarketIds).join(', ')}) with positions: ${multiMarketPositions.join(', ')}`);

      // return {
        // position: Position.MULTI_MARKET;
      //   multiMarketPositions: multiMarketPositions
      // };
      return Position.MULTI_MARKET;
    }

    // SINGLE MARKET ERROR SCENARIOS
    // Net balances: wallet + collateral + asset - debt
    const token0NetBalance = positionData.token0.net;
    const token1NetBalance = positionData.token1.net;

    // Net USD values
    const token0UsdValue = positionData.token0.usdNet;
    const token1UsdValue = positionData.token1.usdNet;

    const baseMsg = `${positionData.token0.symbol} net: ${token0NetBalance.toFixed(6)} (~$${token0UsdValue.toFixed(2)}), ${positionData.token1.symbol} net: ${token1NetBalance.toFixed(6)} (~$${token1UsdValue.toFixed(2)})`;
    
    // All scenarios with debt on both tokens
    if (positionData.token0.debt > 0 && positionData.token1.debt > 0) {
      if (positionData.token0.collateral > 0) {
        if (positionData.token1.collateral > 0) {
          console.log(`[Position] BOTH_DEBT_BOTH_COLLATERAL, ${baseMsg}`);
          return Position.BOTH_DEBT_BOTH_COLLATERAL;
        }
        console.log(`[Position] BOTH_DEBT_TOKEN0_COLLATERAL, ${baseMsg}`);
        return Position.BOTH_DEBT_TOKEN0_COLLATERAL;
      }
      if (positionData.token1.collateral > 0) {
        console.log(`[Position] BOTH_DEBT_TOKEN1_COLLATERAL, ${baseMsg}`);
        return Position.BOTH_DEBT_TOKEN1_COLLATERAL;
      }
      console.log(`[Position] BOTH_DEBT_NO_COLLATERAL, ${baseMsg}`);
      return Position.BOTH_DEBT_NO_COLLATERAL;
    }

    // All scenarios with collateral on both tokens (except both debt both collateral, which is already covered)
    if (positionData.token0.collateral > 0 && positionData.token1.collateral > 0) {
      if (positionData.token0.debt > 0) {
        console.log(`[Position] BOTH_COLLATERAL_TOKEN0_DEBT, ${baseMsg}`);
        return Position.BOTH_COLLATERAL_TOKEN0_DEBT;
      }
      if (positionData.token1.debt > 0) {
        console.log(`[Position] BOTH_COLLATERAL_TOKEN1_DEBT, ${baseMsg}`);
        return Position.BOTH_COLLATERAL_TOKEN1_DEBT;
      }
      console.log(`[Position] BOTH_COLLATERAL_NO_DEBT, ${baseMsg}`);
      return Position.BOTH_COLLATERAL_NO_DEBT;
    }

    // All scenarios with one debt and one collateral on the same token
    if (positionData.token0.collateral > 0 && positionData.token0.debt > 0) {
      console.log(`[Position] TOKEN0_COLLATERAL_AND_DEBT, ${baseMsg}`);
      return Position.TOKEN0_COLLATERAL_AND_DEBT;
    }
    if (positionData.token1.collateral > 0 && positionData.token1.debt > 0) {
      console.log(`[Position] TOKEN1_COLLATERAL_AND_DEBT, ${baseMsg}`);
      return Position.TOKEN1_COLLATERAL_AND_DEBT;
    }

    // Because we accounted for all scenarios with debts on two tokens OR collateral on two tokens, 
    // and we also accounted for all scenario with one debt and one collateral on the same token,
    // the ones left have to have at most one debt and at most one collateral, and if both, on different tokens.
    // These are "valid scenarios"

    // VALID SCENARIOS (at most one debt and at most one collateral)
    // Having debt means its a leveraged position, though not necessarily fully leveraged
    // This implies there has to be collateral on the other token (or we can't take out debt)
    // There can be wallet balance or not
    if (positionData.token0.debt > 0) {
      const targetLeverage = 1 / (1 - token1TargetLTV); // TODO: this can be cached in config
      const currLeverage = Math.abs(token1UsdValue) / (Math.abs(token1UsdValue) - Math.abs(token0UsdValue)); // leverage = asset / (asset - debt)
      // Fully leveraged is defined as:
      // 1. No token in wallet (so it has to be either collateral or debt)
      // 2. Collateral and debt satisfy the target leverage
      if (positionData.token0.wallet <= 0 && positionData.token1.wallet <= 0 && targetLeverage <= currLeverage) {
        console.log(`[Position] TOKEN1_FULLY_LEVERAGED (target: ${targetLeverage.toFixed(2)}x <= current: ${currLeverage.toFixed(2)}x), ${baseMsg}`);
        return Position.TOKEN1_FULLY_LEVERAGED;
      }
      // If leveraged but not fully leveraged, it's just a TOKEN1 position
      console.log(`[Position] TOKEN1 (can leverage more: ${targetLeverage.toFixed(2)}x > current: ${currLeverage.toFixed(2)}x), ${baseMsg}`);
      return Position.TOKEN1;
    }

    // Similar logic for token1 debt
    if (positionData.token1.debt > 0) {
      const targetLeverage = 1 / (1 - token0TargetLTV); // TODO: this can be cached in config
      const currLeverage = Math.abs(token0UsdValue) / (Math.abs(token0UsdValue) - Math.abs(token1UsdValue)); // leverage = asset / (asset - debt)

      if (positionData.token0.wallet <= 0 && positionData.token1.wallet <= 0 && targetLeverage <= currLeverage) {
        console.log(`[Position] TOKEN0_FULLY_LEVERAGED (target: ${targetLeverage.toFixed(2)}x <= current: ${currLeverage.toFixed(2)}x), ${baseMsg}`);
        return Position.TOKEN0_FULLY_LEVERAGED;
      }

      console.log(`[Position] TOKEN0 (can leverage more: ${targetLeverage.toFixed(2)}x > current: ${currLeverage.toFixed(2)}x), ${baseMsg}`);
      return Position.TOKEN0;
    }

    // Reaching here means we have no debt position on either token
    // Having collateral means it's a SUPPLY position and can only happen for one token (because we ruled out the both collateral scenario above)
    // There can be wallet balance or not
    if (positionData.token0.collateral > 0) {
      console.log(`[Position] TOKEN0_SUPPLY, ${baseMsg}`);
      return Position.TOKEN0_SUPPLY;
    }

    if (positionData.token1.collateral > 0) {
      console.log(`[Position] TOKEN1_SUPPLY, ${baseMsg}`);
      return Position.TOKEN1_SUPPLY;
    }

    // Reaching here means we have no debt or no collateral, so all balances are in wallet
    // Therefore, the position is neutral
    console.log(`[Position] NEUTRAL, ${baseMsg}`);
    return Position.NEUTRAL;
  } catch (error) {
    console.error(`[Position] Error determining position`);
    throw error;
  }
}

/**
 * Determine trading signal based on current value relative to thresholds and mean
 * @param {number} thresholdHigh - Upper threshold value
 * @param {number} thresholdLow - Lower threshold value  
 * @param {number} mu - Mean value
 * @param {number} currentValue - Current market value
 * @returns {string} - Signal enum value
 * @throws {Error} - If unable to determine signal due to invalid parameters
 */
function determineSignal(thresholdHigh, thresholdLow, mu, currentValue) {
  try {
    // Validate inputs
    if (typeof thresholdHigh !== 'number' || typeof thresholdLow !== 'number' || 
        typeof mu !== 'number' || typeof currentValue !== 'number') {
      throw new Error('All parameters must be numbers');
    }
    
    if (thresholdHigh <= thresholdLow) {
      throw new Error('thresholdHigh must be greater than thresholdLow');
    }
    
    if (mu < thresholdLow || mu > thresholdHigh) {
      throw new Error('mu must be between thresholdLow and thresholdHigh');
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
    
    // This should never be reached given the logic above, but adding for safety
    throw new Error(`Unable to categorize price (${currentValue}) with thresholds`);
    
  } catch (error) {
    console.error(`[Signal] Error determining signal`);
    throw error;
  }
}

/**
 * Select which market to unwind from based on ease of withdrawal
 * Priority:
 * 1. Morpho earning positions (easiest - no debt)
 * 2. Morpho lending positions with lowest leverage (highest safety margin)
 * 3. Error if only Aave markets (shouldn't happen - Aave is singleton per chain)
 *
 * Leverage = (collateral_usd + wallet_usd_for_collateral_token) / debt_usd
 *
 * @param {LendingProviderManager} lendingProviderManager - Provider manager
 * @param {Object} walletPosition - Wallet balances {token0: {wallet}, token1: {wallet}}
 * @returns {{marketId: string, token: string}} - Market ID and token to withdraw
 * @throws {Error} - If unable to determine market to unwind
 */
function selectMarketToUnwind(lendingProviderManager, walletPosition) {
  const nonZeroMarketIds = lendingProviderManager.nonZeroMarketIds;

  if (nonZeroMarketIds.length === 0) {
    throw new Error('[Multi-Market Unwind] No non-zero markets found');
  }

  const earningMarkets = [];
  const lendingMarkets = [];
  const bothMarkets = [];

  // Categorize markets by marketType
  for (const marketId of nonZeroMarketIds) {
    const provider = lendingProviderManager.providerMap[marketId];
    if (!provider) {
      throw new Error(`[Multi-Market Unwind] Provider not found for market ${marketId}`);
    }

    if (provider.marketType === 'earning') {
      // For earning markets, determine token from assetSlot (MorphoEarningProvider)
      const token = provider.assetSlot || (provider.position?.token0 ? 'token0' : 'token1');
      earningMarkets.push({ marketId, provider, token });
    } else if (provider.marketType === 'lending') {
      // For lending markets (Morpho), determine token from collateralSlot
      const token = provider.collateralSlot;
      if (!token) {
        throw new Error(`[Multi-Market Unwind] Lending provider ${marketId} missing collateralSlot`);
      }
      lendingMarkets.push({ marketId, provider, token });
    } else if (provider.marketType === 'both') {
      // Aave - supports both
      bothMarkets.push({ marketId, provider });
    } else {
      throw new Error(`[Multi-Market Unwind] Unknown marketType ${provider.marketType} for provider ${marketId}`);
    }
  }

  // Priority 1: Unwind earning positions first (no debt, easiest)
  if (earningMarkets.length > 0) {
    const { marketId, token } = earningMarkets[0];
    console.log(`[Multi-Market Unwind] Priority 1: Earning ${token} in market ${marketId}`);
    return { marketId, token, marketType: 'earning' };
  }

  // Priority 2: Unwind lending positions (pick lowest leverage = safest)
  if (lendingMarkets.length > 0) {
    let lowestLeverageMarket = null;
    let lowestLeverage = Infinity;

    for (const { marketId, provider, token } of lendingMarkets) {
      const collateralSlot = token; // Already determined from provider.collateralSlot
      const loanSlot = collateralSlot === 'token0' ? 'token1' : 'token0';

      const collateralPos = provider.position[collateralSlot];
      const loanPos = provider.position[loanSlot];

      if (!collateralPos || !loanPos) {
        throw new Error(`[Multi-Market Unwind] Missing position data for market ${marketId}`);
      }

      // Get collateral and debt in USD
      const collateralUsd = Number(collateralPos.usdNet || 0);
      const debtUsd = Math.abs(Number(loanPos.usdNet || 0)); // Debt is typically negative in usdNet

      // Add wallet balance of collateral token to collateral side
      const walletBalance = Number(walletPosition[collateralSlot]?.wallet || 0);
      const collateralUsdPrice = Number(collateralPos.usdPrice || 0);
      const walletUsd = walletBalance * collateralUsdPrice;

      const totalCollateralUsd = collateralUsd + walletUsd;

      // Calculate leverage
      if (debtUsd === 0) {
        // No debt - this is like a supply position, very safe
        console.log(`[Multi-Market Unwind] Market ${marketId} (${collateralSlot} collateral): no debt, selecting immediately`);
        return { marketId, token: collateralSlot, marketType: 'lending' };
      }

      const leverage = totalCollateralUsd / debtUsd;

      console.log(`[Multi-Market Unwind] Market ${marketId} (${collateralSlot} collateral): collateral=${totalCollateralUsd.toFixed(2)} USD, debt=${debtUsd.toFixed(2)} USD, leverage=${leverage.toFixed(2)}`);

      if (leverage < lowestLeverage) {
        lowestLeverage = leverage;
        lowestLeverageMarket = { marketId, token: collateralSlot, leverage };
      }
    }

    if (!lowestLeverageMarket) {
      throw new Error('[Multi-Market Unwind] No valid lending market found to unwind');
    }

    console.log(`[Multi-Market Unwind] Priority 2: Lending ${lowestLeverageMarket.token} in market ${lowestLeverageMarket.marketId} (leverage: ${lowestLeverageMarket.leverage.toFixed(2)})`);
    return { marketId: lowestLeverageMarket.marketId, token: lowestLeverageMarket.token, marketType: 'lending' };
  }

  // Priority 3: If we only have 'both' markets (Aave), this is an error
  if (bothMarkets.length > 0) {
    throw new Error(`[Multi-Market Unwind] Only 'both' type markets found in multi-market scenario - this should not happen (Aave is singleton per chain). Markets: ${bothMarkets.map(m => m.marketId).join(', ')}`);
  }

  // Should never reach here - all cases should be handled above
  throw new Error('[Multi-Market Unwind] Unable to determine market to unwind - no valid markets found');
}

/**
 * Determine trading action based on current position and signal
 * @param {string} newPosition - Current position enum value
 * @param {string} newSignal - Trading signal enum value
 * @param {LendingProviderManager} lendingProviderManager - Provider manager for multi-market unwinding
 * @param {Object} walletPosition - Wallet balances for leverage calculation
 * @returns {string} - Action enum value
 */
function determineAction(newPosition, newSignal, lendingProviderManager = null, walletPosition = null) {
  // multiMarketPositions parameter kept for potential future use but currently unused
  // MULTI-MARKET ERROR SCENARIO - unwind from easiest market
  if (newPosition === Position.MULTI_MARKET) {
    if (!lendingProviderManager || !walletPosition) {
      throw new Error('[Action] MULTI_MARKET requires lendingProviderManager and walletPosition');
    }

    const marketToUnwind = selectMarketToUnwind(lendingProviderManager, walletPosition);

    // Use WITHDRAW for earning markets, DELEVERAGE for lending markets
    if (marketToUnwind.marketType === 'earning') {
      // Earning markets: use WITHDRAW action (for now it can only be Morpho)
      if (marketToUnwind.assetSlot === 'token0') {
        console.log(`[Action] Unwind token0 from earning market ${marketToUnwind.marketId} -> TOKEN0_WITHDRAW`);
        return Action.TOKEN0_WITHDRAW;
      } else {
        console.log(`[Action] Unwind token1 from earning market ${marketToUnwind.marketId} -> TOKEN1_WITHDRAW`);
        return Action.TOKEN1_WITHDRAW;
      }
    } else if (marketToUnwind.marketType === 'lending') {
      // Lending markets: use DELEVERAGE action (for now it can only be Morpho)
      if (marketToUnwind.collateralSlot === 'token0') {
        console.log(`[Action] Unwind token0 from lending market ${marketToUnwind.marketId} -> TOKEN0_DELEVERAGE`);
        return Action.TOKEN0_DELEVERAGE;
      } else {
        console.log(`[Action] Unwind token1 from lending market ${marketToUnwind.marketId} -> TOKEN1_DELEVERAGE`);
        return Action.TOKEN1_DELEVERAGE;
      }
    } else {
      // "both" markets (Aave) should not be selected for unwinding in selectMarketToUnwind
      throw new Error(`[Action] Unknown marketType ${marketToUnwind.marketType} for unwinding`);
    }
  }

  // ERROR SCENARIOS PART I - correct both debt scenario by repaying one debt
  if (newPosition === Position.BOTH_DEBT_BOTH_COLLATERAL) {
    // Repay one debt and eventually reduce to both collateral scenario
    if (newSignal === Signal.TOKEN1_BUY || newSignal === Signal.TOKEN0_MEAN_REVERT) {
      return Action.TOKEN0_DELEVERAGE;
    }
    return Action.TOKEN1_DELEVERAGE;
  }
  if (newPosition === Position.BOTH_DEBT_TOKEN0_COLLATERAL) {
    // Repay debt for token 1 and eventually become a valid scenario
    return Action.TOKEN1_DELEVERAGE;
  }
  if (newPosition === Position.BOTH_DEBT_TOKEN1_COLLATERAL) {
    // Repay debt for token 2 and eventually become a valid scenario
    return Action.TOKEN0_DELEVERAGE;
  }
  if (newPosition === Position.BOTH_DEBT_NO_COLLATERAL) {
    // Repay one debt and eventually become a valid scenario
    if (newSignal === Signal.TOKEN1_BUY || newSignal === Signal.TOKEN0_MEAN_REVERT) {
      return Action.TOKEN0_DELEVERAGE;
    }
    return Action.TOKEN1_DELEVERAGE;
  }

  // ERROR SCENARIO PART II - correct both collateral scenario by repaying one collateral
  if (newPosition === Position.BOTH_COLLATERAL_TOKEN0_DEBT) {
    // Repay debt for token 1 and eventually reduce to both collateral no debt scenario
    return Action.TOKEN1_DELEVERAGE;
  }
  if (newPosition === Position.BOTH_COLLATERAL_TOKEN1_DEBT) {
    // Repay debt for token 2 and eventually reduce to both collateral no debt scenario
    return Action.TOKEN0_DELEVERAGE;
  }
  if (newPosition === Position.BOTH_COLLATERAL_NO_DEBT) {
    // Remove one collateral and eventually become a valid scenario
    if (newSignal === Signal.TOKEN1_BUY || newSignal === Signal.TOKEN0_MEAN_REVERT) {
      return Action.TOKEN0_DELEVERAGE;
    }
    return Action.TOKEN1_DELEVERAGE;
  }

  // ERROR SCENARIO PART III - correct one debt and one collateral on the same token scenario by repaying the debt
  if (newPosition === Position.TOKEN0_COLLATERAL_AND_DEBT) {
    // Repay debt for token 1 and eventually become a valid scenario
    return Action.TOKEN1_DELEVERAGE;
  }
  if (newPosition === Position.TOKEN1_COLLATERAL_AND_DEBT) {
    // Repay debt for token 2 and eventually become a valid scenario
    return Action.TOKEN0_DELEVERAGE;
  }

  // VALID SCENARIOS
  // token0BuySignal actions
  if (newSignal === Signal.TOKEN0_BUY) {
    if (newPosition === Position.TOKEN0 || newPosition === Position.NEUTRAL || newPosition === Position.TOKEN0_SUPPLY) {
      console.log(`[Action] TOKEN0_LEVERAGE: signal=${newSignal}, position=${newPosition}`);
      return Action.TOKEN0_LEVERAGE;
    } 
    if (newPosition === Position.TOKEN1 || newPosition === Position.TOKEN1_FULLY_LEVERAGED || newPosition === Position.TOKEN1_SUPPLY) {
      console.log(`[Action] TOKEN1_DELEVERAGE: signal=${newSignal}, position=${newPosition}`);
      return Action.TOKEN1_DELEVERAGE;
    }
  }
  
  // token0MeanRevertSignal actions
  if (newSignal === Signal.TOKEN0_MEAN_REVERT) {
    if (newPosition === Position.TOKEN0_FULLY_LEVERAGED || newPosition === Position.TOKEN0) {
      console.log(`[Action] TOKEN0_DELEVERAGE: signal=${newSignal}, position=${newPosition}`);
      return Action.TOKEN0_DELEVERAGE;
    }
    if (newPosition === Position.NEUTRAL) {
      // This typically happens from deleveraging a TOKEN0 position,
      // though more typically TOKEN0_SUPPLY happens.
      console.log(`[Action] TOKEN0_SUPPLY: signal=${newSignal}, position=${newPosition}`);
      return Action.TOKEN0_SUPPLY;
    }
  }
  
  // token1BuySignal actions
  if (newSignal === Signal.TOKEN1_BUY) {
    if (newPosition === Position.TOKEN1 || newPosition === Position.NEUTRAL || newPosition === Position.TOKEN1_SUPPLY) {
      console.log(`[Action] TOKEN1_LEVERAGE: signal=${newSignal}, position=${newPosition}`);
      return Action.TOKEN1_LEVERAGE;
    } 
    if (newPosition === Position.TOKEN0 || newPosition === Position.TOKEN0_FULLY_LEVERAGED || newPosition === Position.TOKEN0_SUPPLY) {
      console.log(`[Action] TOKEN0_DELEVERAGE: signal=${newSignal}, position=${newPosition}`);
      return Action.TOKEN0_DELEVERAGE;
    }
  }
  
  // token1MeanRevertSignal actions
  if (newSignal === Signal.TOKEN1_MEAN_REVERT) {
    if (newPosition === Position.TOKEN1_FULLY_LEVERAGED || newPosition === Position.TOKEN1) {
      console.log(`[Action] TOKEN1_DELEVERAGE: signal=${newSignal}, position=${newPosition}`);
      return Action.TOKEN1_DELEVERAGE;
    }
    if (newPosition === Position.NEUTRAL) {
      // This typically happens from deleveraging a TOKEN1 position,
      // though more typically TOKEN1_SUPPLY happens.
      console.log(`[Action] TOKEN1_SUPPLY: signal=${newSignal}, position=${newPosition}`);
      return Action.TOKEN1_SUPPLY;
    }
  }
  
  // All other combinations result in no action (should be Position.SUPPLY and Signal.MEAN_REVERT combinations only)
  console.log(`[Action] NO_ACTION: signal=${newSignal}, position=${newPosition}`);
  return Action.NO_ACTION;
}

/**
 * Compute high/low thresholds and mean from historical data distribution.
 * @param {Array<Object>} cleanData - Bin-aligned merged data.
 * @param {Number} windowDays - Lookback window in days (cleanData is expected to be pre-filtered to this window).
 * @param {Number} highPct - Upper percentile (e.g. 95).
 * @param {Number} lowPct - Lower percentile (e.g. 5).
 * @param {Boolean} requireLido - Whether to evaluate ratio (true) or raw mid price (false).
 * @param {string|null} ratioFilePath - Optional file path to dump the filtered distribution for debugging.
 * @returns {{mu: number|null, thresholdHigh: number|null, thresholdLow: number|null, currentValue?: number, currentValuePercentile?: number, ratios?: number[]|null}}
 */
export function computeThresholds(cleanData, windowDays, highPct, lowPct, requireLido = false, ratioFilePath = null) {
  // cleanData should be cutoff to the appropriate period already
  const MAD_SCALE = 1.4826;
  const INITIAL_Z = 3.5;
  const Z_INCREMENT = 0.5;
  const MAX_Z = 10;
  const MAX_REMOVAL_RATIO = 0.01; // 1%

  // Build ratio/price list (must be positive for log space)
  let values;
  if (requireLido) {
    // Lido mode: use ratio of lastMidPrice / lidoPrice
    values = cleanData
      .filter(r => r.lidoPrice > 0 && r.lastMidPrice > 0)
      .map(r => r.lastMidPrice / r.lidoPrice)
      .filter(v => v > 0);
  } else {
    // Non-Lido mode: use just the lastMidPrice
    values = cleanData
      .filter(r => r.lastMidPrice > 0)
      .map(r => r.lastMidPrice)
      .filter(v => v > 0);
  }

  if (values.length < 2) {
    console.log(`[Threshold] Insufficient history for threshold window. Found ${values.length} valid records.`);
    return { mu: null, thresholdHigh: null, thresholdLow: null, ratios: null };
  }

  // Get current value before we filter out the outlier (current value might be outlier)
  const currentValue = values[values.length - 1];

  // Pre-compute log space representations for robust MAD-based filtering.
  const datapoints = values.map(value => ({ value, logValue: Math.log(value) }));
  const logValues = datapoints.map(dp => dp.logValue);
  const median = jStat.median(logValues);
  const medianAbsDeviations = logValues.map(lv => Math.abs(lv - median));
  const mad = jStat.median(medianAbsDeviations);

  let zThreshold = INITIAL_Z;
  let filteredPoints = datapoints;
  let outliers = [];
  // If `mad === 0`, it's a perfectly stable dataset, so we just leave `filteredPoints = datapoints`.
  if (mad !== 0) {
    const scoredPoints = datapoints.map(dp => ({
      ...dp,
      z: (dp.logValue - median) / (MAD_SCALE * mad)
    }));

    while (true) {
      filteredPoints = scoredPoints.filter(dp => Math.abs(dp.z) <= zThreshold);
      outliers = scoredPoints.filter(dp => Math.abs(dp.z) > zThreshold);
      const removalRatio = outliers.length / scoredPoints.length;

      if (removalRatio <= MAX_REMOVAL_RATIO) {
        break; // We are done
      }

      zThreshold += Z_INCREMENT;

      if (zThreshold > MAX_Z) {
        throw new Error(
          `[Threshold] Outlier removal still exceeds ${(MAX_REMOVAL_RATIO * 100).toFixed(2)}% (actual ${(removalRatio * 100).toFixed(2)}%) at z=${zThreshold}.`
        );
      }
    }
  }

  if (outliers.length) {
    const outlierMsg = outliers.map(outlier => (
      `${outlier.value.toFixed(10)} z=${outlier.z.toFixed(2)}`
    )).join(' | ');
    console.log(`[Threshold] Removed ${outliers.length}/${datapoints.length} outliers using log-ratio z>${zThreshold.toFixed(1)}. (${outlierMsg})`);
  }

  const filteredValues = filteredPoints.map(dp => dp.value);

  // write sorted filtered values to file for debugging
  const sortedValues = filteredValues.slice().sort((a, b) => a - b);
  const stream = fs.createWriteStream(ratioFilePath, { flags: 'w', encoding: 'utf8' });
  sortedValues.forEach(value => stream.write(value.toFixed(10) + '\n'));
  stream.end();

  // Swap with the block below to use a percentile based signal
  // const mu = jStat.percentile(filteredValues, 0.5); // median (50th percentile)
  // const thresholdHigh = jStat.percentile(filteredValues, highPct / 100);
  // const thresholdLow  = jStat.percentile(filteredValues, lowPct  / 100);

  // Swap with the block below to use a normal distribution signal
  const mu = jStat.mean(filteredValues);
  const sigma = jStat.stdev(filteredValues, true);
  const thresholdHigh = jStat.normal.inv(highPct / 100, mu, sigma);
  const thresholdLow  = jStat.normal.inv(lowPct  / 100, mu, sigma);

  const currentValueZ = (currentValue - mu) / sigma;
  const pct = jStat.normal.cdf(currentValueZ, 0, 1) * 100;
  const currentValuePercentile = Math.min(Math.max(pct, 0), 100);

  console.log(
    `[Threshold] µ=${mu.toFixed(6)}, low(${lowPct}%)=${thresholdLow.toFixed(6)}, high(${highPct}%)=${thresholdHigh.toFixed(6)}, n=${filteredValues.length}`
  );
  return { mu, thresholdHigh, thresholdLow, currentValue, currentValuePercentile };
}

/**
 * Main signal: calculate thresholds and run leverage/deleverage actions.
 * @param {Array<Object>} cleanData - Bin-aligned merged data.
 * @param {Boolean} requireLido - Whether ratios (true) or mid prices (false) are used.
 * @param {Object} config - Runtime config containing `timeWindowDays`, percentile settings, token contracts, Aave contracts, signer, and logging options.
 */
export async function executeMeanRevertSignal(cleanData, requireLido = false, config) {
  // derive thresholds + mean
  const { mu, thresholdHigh, thresholdLow, currentValue, currentValuePercentile } = computeThresholds(
    cleanData, config.timeWindowDays, config.highPercentile, config.lowPercentile, requireLido, config.ratioFilePath
  );
  if (mu === null || typeof currentValue !== 'number' || typeof currentValuePercentile !== 'number') throw new Error('Unable to compute thresholds or current value');

  const dataType = requireLido ? 'price ratio' : 'mid price';
  console.log(`[Mean Revert] current ${dataType}=${currentValue.toFixed(6)}, pct=${currentValuePercentile.toFixed(2)}%`);

  // Check position using token contracts from config
  if (!config || !config.tokenContracts) {
    console.error('[Mean Revert] No token contracts provided in config');
    return;
  }

  // These contracts are all signing
  const { tokenContracts, signer, lendingProviderManager } = config;

  const activeTradingLtvs = lendingProviderManager.getActiveMarketTradingLtv();
  const activeTargetLtvs = lendingProviderManager.getActiveMarketTargetLtv();
  const token0TradingLTV = activeTradingLtvs.token0;
  const token1TradingLTV = activeTradingLtvs.token1;
  const token0TargetLTV = activeTargetLtvs.token0;
  const token1TargetLTV = activeTargetLtvs.token1;
  
  try {
    // If `config.positionData` is not cached (usually because prior actions threw errors and explicitly set `config.positionData = null`)
    // we check and cache position data again
    // If prior actions are successful, `config.positionData` is cached and this is skipped
    if (!config.positionData) {
      config.positionData = await checkPosition({
        tokenContracts,
        userAddress: signer.address,
        lendingProviderManager,
      });
    }
    const positionResult = determinePosition(config.positionData, token0TargetLTV, token1TargetLTV, lendingProviderManager);
    position = positionResult.position;
    // const multiMarketPositions = positionResult.multiMarketPositions; // Kept for potential future use
    const signal = determineSignal(thresholdHigh, thresholdLow, mu, currentValue);

    // Prepare walletPosition for determineAction
    const walletPosition = {
      token0: { wallet: config.positionData.token0.wallet || 0 },
      token1: { wallet: config.positionData.token1.wallet || 0 }
    };

    const action = determineAction(position, signal, [], lendingProviderManager, walletPosition);

    // Log if not NO_ACTION
    if (action !== Action.NO_ACTION) {
      logTrade(`Action: ${action}, Signal: ${signal}, Position: ${position}`);
    }

    // Execute the determined action
    let actionDesc;
    switch (action) {
      case Action.TOKEN0_LEVERAGE:
        actionDesc = requireLido ? 'LONG wstETH (leverage token0)' : 'LONG token0 (leverage token0)';
        console.log(`➡️ ${actionDesc}`);
        
        try {
          // Use leverage function
          await leverage({
            targetToken: 'token0',
            positionData: config.positionData,
            userAddress: signer.address,
            signingTokenContracts: tokenContracts,
            lendingProviderManager: lendingProviderManager,
            signingWallet: signer,
            tradingLtv: token0TradingLTV,
            chain: config.chain,
            aggregator: 'kyberswap',
            slippage: '0.5',
            approveToken: config.approveToken === true,
            signalPrice: currentValue
          });
          
          // Check and cache updated position if leverage successful
          config.positionData = await checkPosition({
            tokenContracts,
            userAddress: signer.address,
            lendingProviderManager,
          });
          position = determinePosition(config.positionData, token0TargetLTV, token1TargetLTV, lendingProviderManager);
          
          console.log(`[Mean Revert] Position after token0 leverage: ${position}`);
        } catch (error) {
          console.error('[Mean Revert] Failed to execute token0 leverage');
          throw error;
        }
        break;
      case Action.TOKEN1_LEVERAGE:
        actionDesc = requireLido ? 'LONG ETH (leverage token1)' : 'LONG token1 (leverage token1)';
        console.log(`➡️ ${actionDesc}`);
        
        try {
          // Use leverage function
          await leverage({
            targetToken: 'token1',
            positionData: config.positionData,
            userAddress: signer.address,
            signingTokenContracts: tokenContracts,
            lendingProviderManager: lendingProviderManager,
            signingWallet: signer,
            tradingLtv: token1TradingLTV,
            chain: config.chain,
            aggregator: 'kyberswap',
            slippage: '0.5',
            approveToken: config.approveToken === true,
            signalPrice: currentValue
          });
          
          // Check and cache updated position if leverage successful
          config.positionData = await checkPosition({
            tokenContracts,
            userAddress: signer.address,
            lendingProviderManager,
          });
          position = determinePosition(config.positionData, token0TargetLTV, token1TargetLTV, lendingProviderManager);
          
          console.log(`[Mean Revert] Position after token1 leverage: ${position}`);
        } catch (error) {
          console.error('[Mean Revert] Failed to execute token1 leverage');
          throw error;
        }
        break;
      case Action.TOKEN0_DELEVERAGE:
        actionDesc = requireLido ? 'Deleverage token0 (close/reduce wstETH position)' : 'Deleverage token0 (close/reduce token0 position)';
        console.log(`🛑 ${actionDesc}`);
        
        try {
          // Use deleverage function
          await deleverage({
            collateralToken: 'token0',
            positionData: config.positionData,
            userAddress: signer.address,
            signingTokenContracts: tokenContracts,
            lendingProviderManager: lendingProviderManager,
            signingWallet: signer,
            tradingLtv: token0TradingLTV,
            otherTradingLtv: token1TradingLTV,
            chain: config.chain,
            aggregator: 'kyberswap',
            slippage: '1.0',
            approveToken: config.approveToken === true,
            signalPrice: currentValue
          });
          
          // Check and cache updated position if deleverage successful
          config.positionData = await checkPosition({
            tokenContracts,
            userAddress: signer.address,
            lendingProviderManager,
          });
          position = determinePosition(config.positionData, token0TargetLTV, token1TargetLTV, lendingProviderManager);
          
          console.log(`[Mean Revert] Position after token0 deleverage: ${position}`);
        } catch (error) {
          console.error('[Mean Revert] Failed to execute token0 deleverage');
          throw error;
        }
        break;
      case Action.TOKEN1_DELEVERAGE:
        actionDesc = requireLido ? 'Deleverage token1 (close/reduce ETH position)' : 'Deleverage token1 (close/reduce token1 position)';
        console.log(`🛑 ${actionDesc}`);
        
        try {
          // Use deleverage function
          await deleverage({
            collateralToken: 'token1',
            positionData: config.positionData,
            userAddress: signer.address,
            signingTokenContracts: tokenContracts,
            lendingProviderManager: lendingProviderManager,
            signingWallet: signer,
            tradingLtv: token1TradingLTV,
            otherTradingLtv: token0TradingLTV,
            chain: config.chain,
            aggregator: 'kyberswap',
            slippage: '1.0',
            approveToken: config.approveToken === true,
            signalPrice: currentValue
          });
          
          // Check and cache updated position if deleverage successful
          config.positionData = await checkPosition({
            tokenContracts,
            userAddress: signer.address,
            lendingProviderManager,
          });
          position = determinePosition(config.positionData, token0TargetLTV, token1TargetLTV, lendingProviderManager);
          
          console.log(`[Mean Revert] Position after token1 deleverage: ${position}`);
        } catch (error) {
          console.error('[Mean Revert] Failed to execute token1 deleverage');
          throw error;
        }
        break;
      case Action.TOKEN0_SUPPLY:
        actionDesc = requireLido ? 'Supply token0 (wstETH to earning market)' : 'Supply token0 to earning market';
        console.log(`➡️ ${actionDesc}`);

        try {
          // Get wallet balance for token0
          const token0WalletBalance = config.positionData.token0.wallet;

          if (parseFloat(token0WalletBalance) === 0) {
            throw new Error('[Mean Revert] No token0 wallet balance to supply - position detection may be incorrect');
          }

          // Supply wallet balance to earning market
          const supplyHash = await lendingProviderManager.supply(
            Market.TOKEN0,
            {
              amount: token0WalletBalance,
              assetDecimals: config.positionData.token0.decimals,
              tokenSymbol: config.positionData.token0.symbol,
              priceUsd: Number(config.positionData.token0.usdPrice),
              receiver: signer.address,
              approve: config.approveToken === true
            }
          );

          lastHash = supplyHash;
          console.log(`[Mean Revert] Supplied ${token0WalletBalance} token0 to earning market`);

          // Check and cache updated position if supply successful
          config.positionData = await checkPosition({
            tokenContracts,
            userAddress: signer.address,
            lendingProviderManager,
          });
          position = determinePosition(config.positionData, token0TargetLTV, token1TargetLTV, lendingProviderManager);

          console.log(`[Mean Revert] Position after token0 supply: ${position}`);
        } catch (error) {
          console.error('[Mean Revert] Failed to execute token0 supply');
          throw error;
        }
        break;
      case Action.TOKEN1_SUPPLY:
        actionDesc = requireLido ? 'Supply token1 (ETH to earning market)' : 'Supply token1 to earning market';
        console.log(`➡️ ${actionDesc}`);

        try {
          // Get wallet balance for token1
          const token1WalletBalance = config.positionData.token1.wallet;

          if (parseFloat(token1WalletBalance) === 0) {
            throw new Error('[Mean Revert] No token1 wallet balance to supply - position detection may be incorrect');
          }

          // Supply wallet balance to earning market
          const supplyHash = await lendingProviderManager.supply(
            Market.TOKEN1,
            {
              amount: token1WalletBalance,
              assetDecimals: config.positionData.token1.decimals,
              tokenSymbol: config.positionData.token1.symbol,
              priceUsd: Number(config.positionData.token1.usdPrice),
              receiver: signer.address,
              approve: config.approveToken === true
            }
          );

          lastHash = supplyHash;
          console.log(`[Mean Revert] Supplied ${token1WalletBalance} token1 to earning market`);

          // Check and cache updated position if supply successful
          config.positionData = await checkPosition({
            tokenContracts,
            userAddress: signer.address,
            lendingProviderManager,
          });
          position = determinePosition(config.positionData, token0TargetLTV, token1TargetLTV, lendingProviderManager);

          console.log(`[Mean Revert] Position after token1 supply: ${position}`);
        } catch (error) {
          console.error('[Mean Revert] Failed to execute token1 supply');
          throw error;
        }
        break;
      case Action.TOKEN0_WITHDRAW:
        actionDesc = requireLido ? 'Withdraw token0 (wstETH from earning market)' : 'Withdraw token0 from earning market';
        console.log(`🛑 ${actionDesc}`);

        try {
          // Withdraw all shares from earning market
          const withdrawHash = await lendingProviderManager.withdraw(
            Market.TOKEN0,
            {
              receiver: signer.address,
              owner: signer.address,
              sharesAmount: "max",
              assetDecimals: config.positionData.token0.decimals,
              tokenSymbol: config.positionData.token0.symbol,
              priceUsd: Number(config.positionData.token0.usdPrice)
            }
          );

          lastHash = withdrawHash;
          console.log(`[Mean Revert] Withdrew all token0 from earning market`);

          // Check and cache updated position if withdraw successful
          config.positionData = await checkPosition({
            tokenContracts,
            userAddress: signer.address,
            lendingProviderManager,
          });
          position = determinePosition(config.positionData, token0TargetLTV, token1TargetLTV, lendingProviderManager);

          console.log(`[Mean Revert] Position after token0 withdraw: ${position}`);
        } catch (error) {
          console.error('[Mean Revert] Failed to execute token0 withdraw');
          throw error;
        }
        break;
      case Action.TOKEN1_WITHDRAW:
        actionDesc = requireLido ? 'Withdraw token1 (ETH from earning market)' : 'Withdraw token1 from earning market';
        console.log(`🛑 ${actionDesc}`);

        try {
          // Withdraw all shares from earning market
          const withdrawHash = await lendingProviderManager.withdraw(
            Market.TOKEN1,
            {
              receiver: signer.address,
              owner: signer.address,
              sharesAmount: "max",
              assetDecimals: config.positionData.token1.decimals,
              tokenSymbol: config.positionData.token1.symbol,
              priceUsd: Number(config.positionData.token1.usdPrice)
            }
          );

          lastHash = withdrawHash;
          console.log(`[Mean Revert] Withdrew all token1 from earning market`);

          // Check and cache updated position if withdraw successful
          config.positionData = await checkPosition({
            tokenContracts,
            userAddress: signer.address,
            lendingProviderManager,
          });
          position = determinePosition(config.positionData, token0TargetLTV, token1TargetLTV, lendingProviderManager);

          console.log(`[Mean Revert] Position after token1 withdraw: ${position}`);
        } catch (error) {
          console.error('[Mean Revert] Failed to execute token1 withdraw');
          throw error;
        }
        break;
      default:
          // NO_ACTION or unrecognized action
          // Do nothing
        break;
    }
  } catch (error) {
    // If any action errors out, reset `config.positionData` so that next `executeMeanRevertSignal` call updates it
    config.positionData = null;
    // Just log error here because `executeMeanRevertSignal` is called in a loop
    console.error('[Mean Revert] Error in signal execution', error);
    logTrade('[Mean Revert] Error in signal execution', error);
    return;
  }
}
