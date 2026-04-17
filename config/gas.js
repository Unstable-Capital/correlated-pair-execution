import { chainId } from './chains.js';

/**
 * Gas configuration for transaction execution.
 *
 * When gas estimation is disabled (default), these fixed limits are used.
 * This saves ~400ms per operation by skipping eth_estimateGas RPC calls.
 *
 * Note: eth_estimateGas cannot run in parallel with getFeeData() because it
 * requires the final contract call arguments, which depend on the quote result.
 * The call sequence is: getFeeData() fires at EXECUTION_START → quote fetching
 * completes → contract args assembled → eth_estimateGas (sequential). So enabling
 * estimation adds latency directly to the critical path.
 *
 * Gas limits include safety buffers for varying swap routes and storage states.
 */

// Fixed gas limits by operation type
export const gasLimits = {
  // Flash loan operations (complex multi-step transactions)
  flashLoanLeverage: 5_000_000,
  flashLoanDeleverage: 5_000_000,
  flashLoanWithdrawAndLeverage: 6_000_000,
  flashLoanDeleverageAndSupply: 6_000_000,

  // Aave operations
  aaveSupply: 2_000_000,
  aaveWithdraw: 2_000_000,
  aaveBorrow: 2_000_000,
  aaveRepay: 2_000_000,

  // Morpho operations
  morphoSupplyCollateral: 2_000_000,
  morphoWithdrawCollateral: 2_000_000,
  morphoBorrow: 2_000_000,
  morphoRepay: 2_000_000,
  morphoSupplyVault: 2_000_000,
  morphoRedeemVault: 2_000_000,

  // Swap operations (aggregator routes)
  swap: 5_000_000,

  // Token operations
  approve: 500_000,
};

/**
 * Minimum maxPriorityFeePerGas (tip) per chain, in wei.
 *
 * On mainnet, builders prioritize txs by effective tip. A zero tip means the tx
 * has no economic value to the builder, so it gets deprioritized or dropped when
 * blocks are full. A 0.2 gwei floor ensures inclusion within 1-2 blocks via MEV Blocker.
 *
 * On L2s (Base, Arbitrum), the sequencer processes txs in FIFO order and priority
 * fee has no material effect on inclusion. Set to 0 (no floor) for L2s.
 */
export const minPriorityFeeWei = {
  [chainId.mainnet]:  200_000_000n,  // 0.2 gwei — increased from 0.05 for MEV Blocker inclusion
  [chainId.base]:     0n,
  [chainId.arbitrum]: 0n,
};

/**
 * Wrap a provider.getFeeData() promise to enforce the per-chain priority fee floor.
 * Use at the point where gasFetchPromise is created — all downstream consumers
 * (buildGasFeeOverrides, quote ranking) automatically get the floored value.
 *
 * @param {Promise<Object>} feeDataPromise - Promise from provider.getFeeData()
 * @param {string} chain - Chain name (e.g. "mainnet", "base")
 * @returns {Promise<Object>} Promise resolving to feeData with floored priority fee
 */
export function applyPriorityFeeFloor(feeDataPromise, chain) {
  const numericId = chainId[chain];
  const floor = numericId != null ? minPriorityFeeWei[numericId] : undefined;
  if (floor == null || floor === 0n) return feeDataPromise;

  return feeDataPromise.then(feeData => {
    if (feeData.maxFeePerGas && (feeData.maxPriorityFeePerGas == null || feeData.maxPriorityFeePerGas < floor)) {
      // Clamp: Geth rejects txs where maxPriorityFeePerGas > maxFeePerGas
      const clamped = feeData.maxFeePerGas < floor ? feeData.maxFeePerGas : floor;
      return { ...feeData, maxPriorityFeePerGas: clamped };
    }
    return feeData;
  });
}

/**
 * Get gas limit for an operation.
 *
 * @param {string} operation - Operation type (e.g., 'flashLoanLeverage', 'aaveSupply')
 * @param {boolean} estimateGas - Whether to use estimation (true) or fixed limit (false)
 * @returns {bigint|null} Fixed gas limit or null if estimation should be used
 */
export function getGasLimit(operation, estimateGas) {
  if (estimateGas) {
    return null; // Signal to use estimation
  }

  const limit = gasLimits[operation];
  if (!limit) {
    console.warn(`[Gas] Unknown operation '${operation}', falling back to estimation`);
    return null;
  }

  return BigInt(limit);
}
