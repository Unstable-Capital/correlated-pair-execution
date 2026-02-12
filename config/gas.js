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
