// This function calculates the LTV we can reach given the tradingLTV (determined by safety against liquidation and borrowLTV) 
// and the maximum number of trades tolerated, where each trade we borrow up to collateral * tradingLTV.
// The result is used to set the targetLTV.
export function calculateTargetLtv(tradingLtv, targetNumTrades) {
  const numericTradingLtv = typeof tradingLtv === 'string' ? parseFloat(tradingLtv) : tradingLtv;
  const numericTrades = typeof targetNumTrades === 'string' ? parseInt(targetNumTrades, 10) : targetNumTrades;

  if (!Number.isFinite(numericTradingLtv) || !Number.isFinite(numericTrades)) {
    throw new Error('[Utils] calculateTargetLtv: invalid inputs');
  }

  if (numericTrades <= 0) return 0;
  if (numericTradingLtv <= 0) return 0;

  // Clamp to safe open interval (0, 1)
  const t = Math.min(Math.max(numericTradingLtv, 0), 0.999999);
  const n = Math.floor(numericTrades);

  // Closed-form: L_n = t * (1 - t^n) / (1 - t^(n+1))
  const tPowN = Math.pow(t, n);
  const tPowN1 = tPowN * t;
  const numerator = t * (1 - tPowN);
  const denominator = 1 - tPowN1;

  if (denominator <= 0) {
    // Fallback in pathological cases
    return Math.min(t, 0.9999);
  }

  const ltv = numerator / denominator;
  return Math.min(Math.max(ltv, 0), 0.9999);
}
