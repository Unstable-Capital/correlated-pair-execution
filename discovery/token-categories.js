/**
 * Token correlation detection for pair discovery.
 *
 * Classifies tokens into categories (ETH, USD, BTC) by symbol matching.
 * Two tokens in the same category are considered "correlated" — i.e., they
 * trade in a tight range and are candidates for mean-reversion arbitrage.
 *
 * Categories are loaded from the versioned JSON file at
 * `discovery/token-categories/latest` (symlink to timestamped snapshot).
 * To update categories, edit the JSON and create a new snapshot.
 */

import { readFileSync, realpathSync } from 'fs';
import { fileURLToPath } from 'url';

// ─── Load categories from versioned JSON ────────────────────────

function loadCategoriesFromJSON() {
  try {
    const latestPath = fileURLToPath(new URL('./token-categories/latest', import.meta.url));
    const resolvedPath = realpathSync(latestPath);
    const data = JSON.parse(readFileSync(resolvedPath, 'utf8'));
    const categories = {};
    const symbolToCategory = {};

    for (const entry of data.tokens) {
      const cat = entry.category;
      if (!cat || cat === '-') continue;

      const sym = entry.symbol.toLowerCase();
      if (!categories[cat]) categories[cat] = [];
      categories[cat].push(sym);
      symbolToCategory[sym] = cat;
    }

    return { categories, symbolToCategory };
  } catch (err) {
    if (err.code === 'ENOENT') {
      console.warn(`[token-categories] token-categories/latest not found. Using empty categories.`);
      return { categories: {}, symbolToCategory: {} };
    }
    throw err;
  }
}

const { categories: _cats, symbolToCategory: SYMBOL_TO_CATEGORY } = loadCategoriesFromJSON();

// ─── Token Categories (derived from JSON, exported for backward compat) ──

export const CATEGORIES = _cats;

/** Tokens that are rebasing (not directly usable — need wrapped version) */
export const REBASING_TOKENS = new Set(['steth', 'superoethb']);

const PT_UNDERLYING_OVERRIDES = {
  'susde': 'USD',
  'eusde': 'USD',
  'tusde': 'USD',
  'ebtc': 'BTC',
  'wstrusr': 'USD',
  'csusdl': 'USD',
  'wsteth': 'ETH',
};

// ─── Classification ────────────────────────────────────────────

const PENDLE_PT_RE = /^(?:wrapped-lp-|pt-)(.+?)-\d{1,2}[a-z]{3}\d{4}(?:-\(.+\))?$/i;

function classifyPrefixedToken(lower) {
  const m = lower.match(PENDLE_PT_RE);
  if (!m) return null;
  const underlying = m[1].toLowerCase();
  if (PT_UNDERLYING_OVERRIDES[underlying]) return PT_UNDERLYING_OVERRIDES[underlying];
  return SYMBOL_TO_CATEGORY[underlying] ?? null;
}

/**
 * Classify a token by its symbol.
 * @param {string} symbol
 * @returns {{ category: string|null, isRebasing: boolean, isPendlePT: boolean }}
 */
export function classifyToken(symbol) {
  const lower = symbol.toLowerCase();
  const direct = SYMBOL_TO_CATEGORY[lower] ?? null;
  if (direct) {
    return { category: direct, isRebasing: REBASING_TOKENS.has(lower), isPendlePT: false };
  }
  const prefixed = classifyPrefixedToken(lower);
  return {
    category: prefixed,
    isRebasing: false,
    isPendlePT: prefixed !== null,
  };
}

// ─── Pair Finding ──────────────────────────────────────────────

/**
 * @typedef {Object} CorrelatedPair
 * @property {string} category - Category name (ETH, USD, BTC)
 * @property {Object} token0 - { address, symbol, decimals, isRebasing } (lower address sorts first)
 * @property {Object} token1 - { address, symbol, decimals, isRebasing }
 * @property {import('./lending/ILendingAdapter.js').LendingMarket[]} markets
 */

/**
 * Given a flat list of LendingMarkets, find correlated pairs.
 *
 * A pair is "correlated" if both the collateral and loan tokens are in the
 * same category. Pairs are deduplicated by sorted token addresses — so
 * (wstETH collateral, WETH loan) and (WETH collateral, wstETH loan) merge
 * into one pair with both lending markets attached.
 *
 * @param {import('./lending/ILendingAdapter.js').LendingMarket[]} markets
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
      // Reuse classification results — t0/t1 are sorted versions of collateral/loan
      const t0Cat = t0 === market.collateral ? collCat : loanCat;
      const t1Cat = t1 === market.collateral ? collCat : loanCat;
      pairMap.set(key, {
        category: collCat.category,
        token0: { ...t0, isRebasing: t0Cat.isRebasing, isPendlePT: t0Cat.isPendlePT },
        token1: { ...t1, isRebasing: t1Cat.isRebasing, isPendlePT: t1Cat.isPendlePT },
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
 * @param {import('./lending/ILendingAdapter.js').LendingMarket[]} markets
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
