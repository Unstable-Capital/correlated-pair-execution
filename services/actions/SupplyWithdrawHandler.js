/**
 * Supply/Withdraw Action Handler
 *
 * Handles TOKEN0_SUPPLY, TOKEN1_SUPPLY, TOKEN0_WITHDRAW, TOKEN1_WITHDRAW actions.
 * These operate on earning markets (no leverage involved).
 */

import { ethers } from 'ethers';
import { ActionHandler } from './ActionHandler.js';
import { Action, Market } from '../constants.js';
import { executeSwap } from '../../aggregator/swapUtils.js';

// Minimum USD value to consider swapping (below this is "dust")
const SWAP_DUST_THRESHOLD_USD = 1.0;

export class SupplyWithdrawHandler extends ActionHandler {
  constructor(config = {}) {
    super({ name: 'SupplyWithdrawHandler', ...config });

    this.handledActions = new Set([
      Action.TOKEN0_SUPPLY,
      Action.TOKEN1_SUPPLY,
      Action.TOKEN0_WITHDRAW,
      Action.TOKEN1_WITHDRAW,
    ]);
  }

  canHandle(action) {
    return this.handledActions.has(action);
  }

  async execute(action, context) {
    let result;

    switch (action) {
      case Action.TOKEN0_SUPPLY:
        result = await this._executeSupply('token0', context);
        break;

      case Action.TOKEN1_SUPPLY:
        result = await this._executeSupply('token1', context);
        break;

      case Action.TOKEN0_WITHDRAW:
        result = await this._executeWithdraw('token0', context);
        break;

      case Action.TOKEN1_WITHDRAW:
        result = await this._executeWithdraw('token1', context);
        break;

      default:
        throw new Error(`[SupplyWithdrawHandler] Unexpected action: ${action}`);
    }

    return result;
  }

  async _executeSupply(tokenSlot, context) {
    const { tokenService, signer, lendingProviderManager, requireLido, approveToken, chain, cfg, gasFetchPromise, nativeTokenPriceUsdPromise } = context;
    const { signalPrice, signal } = context;

    const token = tokenService.get(tokenSlot);
    const tokenContract = tokenService.getContract(tokenSlot);

    // Get opposite token info for potential swap
    const oppositeSlot = tokenService.getOppositeSlot(tokenSlot);
    const oppositeToken = tokenService.get(oppositeSlot);
    const oppositeTokenContract = tokenService.getContract(oppositeSlot);

    const actionDesc = requireLido
      ? `Supply ${tokenSlot} (${tokenSlot === 'token0' ? 'wstETH' : 'ETH'} to earning market)`
      : `Supply ${token.symbol} to earning market`;

    this._logStart(`${tokenSlot.toUpperCase()}_SUPPLY`, actionDesc);

    const aggregatedPos = lendingProviderManager.readAggregatedPosition({ userAddress: signer.address });

    // Validate price data for both tokens
    if (!aggregatedPos?.[tokenSlot]?.usdPrice) {
      throw new Error(`[SupplyWithdrawHandler] Missing ${tokenSlot} price data for supply`);
    }
    if (!aggregatedPos?.[oppositeSlot]?.usdPrice) {
      throw new Error(`[SupplyWithdrawHandler] Missing ${oppositeSlot} price data for supply`);
    }

    const targetPriceUsd = Number(aggregatedPos[tokenSlot].usdPrice);
    const oppositePriceUsd = Number(aggregatedPos[oppositeSlot].usdPrice);

    // Step 1: Check if there's idle opposite token to swap first (use cached balance)
    let oppositeBalanceNum;
    let oppositeBalanceWei;
    if (tokenService.hasPosition()) {
      const cachedPos = tokenService.readPosition({ userAddress: signer.address });
      oppositeBalanceNum = cachedPos[oppositeSlot].wallet;
      oppositeBalanceWei = cachedPos[oppositeSlot].walletWei;
    } else {
      // Fallback for tests that don't populate cache
      const oppBal = await oppositeTokenContract.balanceOf(signer.address);
      oppositeBalanceNum = parseFloat(ethers.formatUnits(oppBal, oppositeToken.decimals));
      oppositeBalanceWei = oppBal.toString();
    }

    if (oppositeBalanceNum > 0) {
      const oppositeBalance = oppositeBalanceWei; // Use raw wei directly
      const oppositeValueUsd = oppositeBalanceNum * oppositePriceUsd;

      if (oppositeValueUsd >= SWAP_DUST_THRESHOLD_USD) {
        console.log(`[SupplyWithdrawHandler] Found ${oppositeBalanceNum} ${oppositeToken.symbol} (~$${oppositeValueUsd.toFixed(2)}) in wallet. Swapping to ${token.symbol}...`);

        const swapDirection = tokenSlot === 'token0' ? 'TOKEN1_TO_TOKEN0' : 'TOKEN0_TO_TOKEN1';

        await executeSwap(
          chain,
          oppositeToken.address,
          token.address,
          oppositeBalance.toString(),
          signer,
          'kyberswap',
          '0.5', // Default slippage for supply swaps
          false, // loopUntilLiquidatable
          approveToken,
          {
            signalPrice,
            signal,
            swapDirection,
            fromSymbol: oppositeToken.symbol,
            toSymbol: token.symbol,
            fromDecimals: oppositeToken.decimals,
            toDecimals: token.decimals,
            fromPriceUsd: oppositePriceUsd,
            toPriceUsd: targetPriceUsd,
            // Slippage configuration for targetBps mode (if configured)
            slippageMethod: cfg?.slippageMethod,
            meanPrice: cfg?.meanPrice,
            executionSignalBpsDiff: cfg?.executionSignalBpsDiff,
            thresholdMethod: cfg?.thresholdMethod,
            signalBps: cfg?.signalBps,
            action: `${tokenSlot.toUpperCase()}_SUPPLY`,
            // Net-of-gas quote ranking (promises awaited in getComparedQuotes after quote fetching)
            quoteNetGas: cfg?.quoteNetGas ?? false,
            nativeTokenPriceUsdPromise,
            // Pre-fetched gas data (runs in parallel with quote fetching)
            gasFetchPromise,
            // Uniswap pool address for informational direct quote comparison
            poolAddress: cfg?.poolAddress,
            pairIndex: cfg?.pairIndex ?? null,
          }
        );

        console.log(`[SupplyWithdrawHandler] Swapped ${oppositeBalanceNum} ${oppositeToken.symbol} to ${token.symbol}`);
      } else {
        console.log(`[SupplyWithdrawHandler] Found ${oppositeBalanceNum} ${oppositeToken.symbol} (~$${oppositeValueUsd.toFixed(2)}) - below dust threshold, skipping swap`);
      }
    }

    // Step 2: Get wallet balance of target token (now includes any swapped amount)
    const balance = await tokenContract.balanceOf(signer.address);
    if (balance === 0n) {
      throw new Error(`[SupplyWithdrawHandler] No ${tokenSlot} wallet balance to supply`);
    }

    const balanceHuman = ethers.formatUnits(balance, token.decimals);

    // Step 3: Supply to earning market
    const market = tokenSlot === 'token0' ? Market.TOKEN0 : Market.TOKEN1;
    const txHash = await lendingProviderManager.supply(market, {
      tokenContract,
      amount: balanceHuman,
      assetDecimals: token.decimals,
      priceUsd: targetPriceUsd,
      tokenSymbol: token.symbol,
      receiver: signer.address,
      approve: approveToken === true,
      gasFetchPromise,
      estimateGas: cfg?.estimateGas,
    });

    console.log(`[SupplyWithdrawHandler] Supplied ${balanceHuman} ${token.symbol} to earning market`);

    // Track successful tx hash for cache invalidation
    if (txHash && context.successfulTxHashes) {
      context.successfulTxHashes.push(txHash);
    }

    return { lastHash: txHash };
  }

  async _executeWithdraw(tokenSlot, context) {
    const { tokenService, signer, lendingProviderManager, requireLido, gasFetchPromise, cfg } = context;

    const token = tokenService.get(tokenSlot);
    const tokenContract = tokenService.getContract(tokenSlot);

    const actionDesc = requireLido
      ? `Withdraw ${tokenSlot} (${tokenSlot === 'token0' ? 'wstETH' : 'ETH'} from earning market)`
      : `Withdraw ${token.symbol} from earning market`;

    this._logStart(`${tokenSlot.toUpperCase()}_WITHDRAW`, actionDesc);

    const aggregatedPos = lendingProviderManager.readAggregatedPosition({ userAddress: signer.address });

    // Validate price data
    if (!aggregatedPos?.[tokenSlot]?.usdPrice) {
      throw new Error(`[SupplyWithdrawHandler] Missing ${tokenSlot} price data for withdraw`);
    }

    const market = tokenSlot === 'token0' ? Market.TOKEN0 : Market.TOKEN1;
    const txHash = await lendingProviderManager.withdraw(market, {
      tokenContract,
      amount: 'max',
      assetDecimals: token.decimals,
      priceUsd: Number(aggregatedPos[tokenSlot].usdPrice),
      tokenSymbol: token.symbol,
      receiver: signer.address,
      gasFetchPromise,
      estimateGas: cfg?.estimateGas,
    });

    console.log(`[SupplyWithdrawHandler] Withdrew all ${token.symbol} from earning market`);

    // Track successful tx hash for cache invalidation
    if (txHash && context.successfulTxHashes) {
      context.successfulTxHashes.push(txHash);
    }

    return { lastHash: txHash };
  }
}
