/**
 * Pure function to adjust execution-price-based midPrice back to true mid-price
 * by removing the pool fee component.
 *
 * Curve swap events report amountOut/amountIn which includes the fee deduction.
 * This creates a systematic bias of ~fee bps in the trade direction.
 *
 * In token1/token0 terms (raw midPrice frame):
 * - token0 sold (token0Amount < 0): exec price is BELOW true mid
 * - token1 sold (token0Amount > 0): exec price is ABOVE true mid
 */

/**
 * @param {number} midPrice - Execution price (amountOut/amountIn) in token1/token0
 * @param {number} token0Amount - Signed token0 amount from swap event (negative = token0 sold)
 * @param {number} feeRate - Decimal fee rate (e.g. 0.00015 for 1.5 bps)
 * @returns {number} Fee-adjusted mid-price
 */
export function adjustMidPrice(midPrice, token0Amount, feeRate) {
  if (!Number.isFinite(feeRate) || feeRate === 0 || !Number.isFinite(token0Amount) || token0Amount === 0) return midPrice;
  if (token0Amount < 0) return midPrice / (1 - feeRate);
  return midPrice * (1 - feeRate);
}
