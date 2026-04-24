// Blacklisted vault/market addresses — excluded from provider creation.
// Add lowercase addresses only.
export const MORPHO_VAULT_BLACKLIST = new Set([
  '0x739d8a60ed4b14e4cb6dcaeaf79d2ec0ca092237', // svETH (Morpho) — bad debt, NotEnoughLiquidity
]);

export const MIN_TVL_USD = 200_000;

export const PROVIDER_BLACKLIST = {
  morpho: MORPHO_VAULT_BLACKLIST,
  euler: new Set([]),
  compoundV3: new Set([]),
  fluid: new Set([]),
};

export function isBlacklisted(protocol, address) {
  return PROVIDER_BLACKLIST[protocol]?.has(address.toLowerCase()) ?? false;
}
