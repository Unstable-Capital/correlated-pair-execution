/**
 * Convert a decimal / scientific string (e.g. "0.01e18") into a BigInt-compatible integer string.
 * Note: this uses `Number()` + `Math.floor`, so fractional precision beyond ~1e15 is lost.
 */
export function parseAmount(val) {
  const num = Number(val);
  if (Number.isNaN(num)) {
    throw new Error(`Invalid amount: ${val}`);
  }
  // Convert to BigInt via shifting the decimal.
  // e.g. Number("0.01e18") === 1e16, then BigInt(1e16) → 10000000000000000n
  return BigInt(Math.floor(num)).toString();
}

export function parseWalletIndex(value) {
  const idx = Number(value);
  if (!Number.isInteger(idx) || idx < 0) {
    throw new Error('wallet-index must be a non-negative integer');
  }
  return idx;
}
