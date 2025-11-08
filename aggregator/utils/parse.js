/**
 * Turn a decimal or scientific string (e.g. "0.01e18", "1.2e3", "5") into a bigint-string.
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
