/**
 * Token correlation detection for pair discovery.
 *
 * Classifies tokens into categories (ETH, USD, BTC) by symbol matching.
 * Two tokens in the same category are considered "correlated" — i.e., they
 * trade in a tight range and are candidates for mean-reversion arbitrage.
 *
 * To add a new token: add its lowercase symbol to the appropriate category.
 * To add a new category: add a new key to CATEGORIES.
 */

// ─── Token Categories ─────────────────────────────────────────

export const CATEGORIES = {
  ETH: [
    'eth', 'weth', 'wsteth', 'steth', 'cbeth', 'weeth', 'ezeth', 'rseth',
    'reth', 'meth', 'oseth', 'sweth', 'ankreth', 'sfrxeth', 'frxeth',
    'pufeth', 'eeth', 'wrseth', 'bsdeth', 'mseth', 'lseth',
    'superoethb', 'wsuperoethb', 'yoeth', 'teth', 'hgeth',
    'ethx', 'woeth', 'eth+', 'ynethx', 'saveth',
  ],
  USD: [
    'usdc', 'usdt', 'dai', 'usde', 'usds', 'frax', 'pyusd', 'gho',
    'crvusd', 'lusd', 'mkusd', 'susd', 'tusd', 'gusd', 'usdbc',
    'susde', 'sdai', 'susds', 'dola', 'eusd', 'hyusd', 'satusd',
    'fxusd', 'usr', 'wstrusr', 'aprusr', 'yousd',
    'srusd', 'wsrusd', 'cusdo',
    // Mainnet / Arbitrum additions
    'rlusd', 'usdtb', 'musd', 'usdg', 'bold', 'frxusd', 'ausd',
    'usd0', 'usd0++', 'usd3', 'susds', 'stusds', 'susdai', 'ssusd',
    'usdf', 'susdf', 'usdcv', 'usdq', 'siusd', 'savusd',
    'syrupusdt', 'syrupusdc',
    // Arbitrum-specific (USD₮0 is USDT rebrand)
    'usd₮0',
  ],
  BTC: [
    'wbtc', 'cbbtc', 'tbtc', 'lbtc', 'sbtc', 'renbtc', 'hbtc', 'tbbtc',
    'unibtc', 'fbtc', 'ebtc',
  ],
};

/** Tokens that are rebasing (not directly usable — need wrapped version) */
export const REBASING_TOKENS = new Set(['steth', 'superoethb']);

// Build reverse lookup: lowercase symbol → category name
const SYMBOL_TO_CATEGORY = {};
for (const [category, symbols] of Object.entries(CATEGORIES)) {
  for (const sym of symbols) {
    SYMBOL_TO_CATEGORY[sym] = category;
  }
}

// ─── Classification ────────────────────────────────────────────

/**
 * Classify a token by its symbol.
 * @param {string} symbol
 * @returns {{ category: string|null, isRebasing: boolean }}
 */
export function classifyToken(symbol) {
  const lower = symbol.toLowerCase();
  return {
    category: SYMBOL_TO_CATEGORY[lower] ?? null,
    isRebasing: REBASING_TOKENS.has(lower),
  };
}

// ─── Pair Finding ──────────────────────────────────────────────

/**
 * @typedef {Object} CorrelatedPair
 * @property {string} category - Category name (ETH, USD, BTC)
 * @property {Object} token0 - { address, symbol, decimals, isRebasing } (lower address sorts first)
 * @property {Object} token1 - { address, symbol, decimals, isRebasing }
 * @property {import('./adapters/ILendingAdapter.js').LendingMarket[]} markets
 */

/**
 * Given a flat list of LendingMarkets, find correlated pairs.
 *
 * A pair is "correlated" if both the collateral and loan tokens are in the
 * same category. Pairs are deduplicated by sorted token addresses — so
 * (wstETH collateral, WETH loan) and (WETH collateral, wstETH loan) merge
 * into one pair with both lending markets attached.
 *
 * @param {import('./adapters/ILendingAdapter.js').LendingMarket[]} markets
 * @returns {CorrelatedPair[]}
 */
export function findCorrelatedPairs(markets) {
  /** @type {Map<string, CorrelatedPair>} */
  const pairMap = new Map();

  for (const market of markets) {
    if (!market.isActive || market.isFrozen || !market.borrowingEnabled) continue;

    const collCat = classifyToken(market.collateral.symbol);
    const loanCat = classifyToken(market.loan.symbol);

    // Both must be in the same non-null category
    if (!collCat.category || !loanCat.category || collCat.category !== loanCat.category) continue;

    // Sort by address to deduplicate (A→B and B→A are the same pair)
    const [t0, t1] = [market.collateral, market.loan].sort((a, b) =>
      a.address.toLowerCase().localeCompare(b.address.toLowerCase())
    );
    const key = `${t0.address.toLowerCase()}-${t1.address.toLowerCase()}`;

    if (!pairMap.has(key)) {
      pairMap.set(key, {
        category: collCat.category,
        token0: { ...t0, isRebasing: classifyToken(t0.symbol).isRebasing },
        token1: { ...t1, isRebasing: classifyToken(t1.symbol).isRebasing },
        markets: [],
      });
    }
    pairMap.get(key).markets.push(market);
  }

  return [...pairMap.values()];
}

/**
 * Find tokens that appear in markets but don't match any category.
 * Useful for discovering new tokens that should be added to CATEGORIES.
 *
 * @param {import('./adapters/ILendingAdapter.js').LendingMarket[]} markets
 * @returns {Array<{address: string, symbol: string, chain: string}>}
 */
export function findUncategorizedTokens(markets) {
  const seen = new Set();
  const uncategorized = [];

  for (const market of markets) {
    for (const token of [market.collateral, market.loan]) {
      const key = token.address.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      if (!classifyToken(token.symbol).category) {
        uncategorized.push({
          address: token.address,
          symbol: token.symbol,
          chain: market.chain,
        });
      }
    }
  }

  return uncategorized;
}
