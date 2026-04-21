// Blacklisted vault addresses — excluded from discovery and position scanning.
// Add lowercase addresses only.
export const MORPHO_VAULT_BLACKLIST = new Set([
  '0x739d8a60ed4b14e4cb6dcaeaf79d2ec0ca092237', // svETH (Morpho) — bad debt, NotEnoughLiquidity
]);
