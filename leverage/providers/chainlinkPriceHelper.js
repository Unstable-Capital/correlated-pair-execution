/**
 * Shared Chainlink USD price helper for lending providers that don't have native USD pricing.
 * Used by Euler and Fluid providers to add Chainlink latestRoundData() calls
 * to their multicall specs and compute real USD prices in readPosition().
 */

import { chainlinkAssetFeeds } from '../../config/addresses.js';
import { multicall } from '../../services/multicall.js';

const CHAINLINK_ABI = [
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
];

/**
 * Get the Chainlink feed config for a token on a given chain.
 * @param {string} chain
 * @param {string} tokenAddress
 * @returns {{ feed1: string, decimals1: number, feed2?: string, decimals2?: number } | null}
 */
export function getChainlinkFeedConfig(chain, tokenAddress) {
  return chainlinkAssetFeeds[chain]?.[tokenAddress.toLowerCase()] ?? null;
}

/**
 * Generate multicall specs for Chainlink USD price feeds for two tokens.
 * Returns specs for tokens that have Chainlink feeds configured.
 *
 * @param {string} providerId - Provider ID for cache key namespacing
 * @param {string} chain - Chain name
 * @param {string} collateralTokenAddress - Collateral token address
 * @param {string} loanTokenAddress - Loan/borrow token address
 * @param {Object} cache - Provider's position cache
 * @returns {{ specs: Array, keys: { collFeed1: string, collFeed2: string, loanFeed1: string, loanFeed2: string } }}
 */
export function getChainlinkPriceSpecs(providerId, chain, collateralTokenAddress, loanTokenAddress, cache) {
  const specs = [];
  const keys = {
    collFeed1: `${providerId}:chainlink:coll:feed1`,
    collFeed2: `${providerId}:chainlink:coll:feed2`,
    loanFeed1: `${providerId}:chainlink:loan:feed1`,
    loanFeed2: `${providerId}:chainlink:loan:feed2`,
  };

  const collConfig = getChainlinkFeedConfig(chain, collateralTokenAddress);
  const loanConfig = getChainlinkFeedConfig(chain, loanTokenAddress);

  if (collConfig?.feed1 && !cache.isValid(keys.collFeed1)) {
    specs.push({ name: keys.collFeed1, target: collConfig.feed1, abi: CHAINLINK_ABI, method: 'latestRoundData' });
  }
  if (collConfig?.feed2 && !cache.isValid(keys.collFeed2)) {
    specs.push({ name: keys.collFeed2, target: collConfig.feed2, abi: CHAINLINK_ABI, method: 'latestRoundData' });
  }
  if (loanConfig?.feed1 && !cache.isValid(keys.loanFeed1)) {
    specs.push({ name: keys.loanFeed1, target: loanConfig.feed1, abi: CHAINLINK_ABI, method: 'latestRoundData' });
  }
  if (loanConfig?.feed2 && !cache.isValid(keys.loanFeed2)) {
    specs.push({ name: keys.loanFeed2, target: loanConfig.feed2, abi: CHAINLINK_ABI, method: 'latestRoundData' });
  }

  return { specs, keys };
}

/**
 * Parse Chainlink price from cached latestRoundData result.
 * Returns price in USD (float), or 0 if not available.
 *
 * For tokens with two feeds (e.g., wstETH: wstETH/ETH * ETH/USD),
 * multiplies feed1 * feed2, each divided by its own decimal precision.
 *
 * @param {Object} cache - Provider's position cache
 * @param {string} feed1Key - Cache key for feed1
 * @param {string} feed2Key - Cache key for feed2
 * @param {number} decimals1 - Decimals for feed1 (8 for USD feeds, 18 for cross-asset)
 * @param {number} decimals2 - Decimals for feed2
 * @returns {number} USD price, or 0 if unavailable
 */
export function parseChainlinkUsdPrice(cache, feed1Key, feed2Key, decimals1 = 8, decimals2 = 8) {
  const feed1Entry = cache.get(feed1Key);
  if (!feed1Entry.valid) return 0;

  // latestRoundData returns (roundId, answer, startedAt, updatedAt, answeredInRound)
  const answer1 = feed1Entry.value.answer ?? feed1Entry.value[1] ?? 0n;
  let price = Number(answer1) / (10 ** decimals1);

  const feed2Entry = cache.get(feed2Key);
  if (feed2Entry.valid) {
    const answer2 = feed2Entry.value.answer ?? feed2Entry.value[1] ?? 0n;
    price *= Number(answer2) / (10 ** decimals2);
  }

  return price;
}

/**
 * Compute USD prices for collateral and loan tokens using Chainlink feeds + oracle ratio.
 *
 * For tokens WITH Chainlink feeds: use the feed directly.
 * For tokens WITHOUT feeds (yield-bearing: syrupUSDC, sUSDe, etc.):
 *   derive from counterparty's Chainlink price × provider oracle ratio.
 *
 * @param {Object} cache - Provider's position cache
 * @param {Object} keys - Cache keys from getChainlinkPriceSpecs
 * @param {number} oracleRatio - collateral/loan price ratio from provider's oracle (0 if unavailable)
 * @param {string} chain - Chain name for feed config lookup
 * @param {string} collateralTokenAddress - Collateral token address
 * @param {string} loanTokenAddress - Loan token address
 * @returns {{ collateralUsdPrice: number, loanUsdPrice: number }}
 */
export function computeUsdPrices(cache, keys, oracleRatio, chain, collateralTokenAddress, loanTokenAddress) {
  const collConfig = getChainlinkFeedConfig(chain, collateralTokenAddress);
  const loanConfig = getChainlinkFeedConfig(chain, loanTokenAddress);
  const collChainlink = parseChainlinkUsdPrice(cache, keys.collFeed1, keys.collFeed2, collConfig?.decimals1 ?? 8, collConfig?.decimals2 ?? 8);
  const loanChainlink = parseChainlinkUsdPrice(cache, keys.loanFeed1, keys.loanFeed2, loanConfig?.decimals1 ?? 8, loanConfig?.decimals2 ?? 8);

  let collateralUsdPrice = collChainlink;
  let loanUsdPrice = loanChainlink;

  // Derive missing prices from counterparty + oracle ratio
  if (!collateralUsdPrice && loanUsdPrice && oracleRatio > 0) {
    collateralUsdPrice = loanUsdPrice * oracleRatio;
  } else if (!loanUsdPrice && collateralUsdPrice && oracleRatio > 0) {
    loanUsdPrice = collateralUsdPrice / oracleRatio;
  }

  return { collateralUsdPrice, loanUsdPrice };
}

/**
 * Fetch USD prices for a token pair via Chainlink at factory creation time.
 * Returns a map of lowercase token address → USD price (number).
 * Up to 4 RPC calls (2 per token if two-feed, e.g. wstETH = wstETH/ETH + ETH/USD).
 */
export async function fetchTokenUsdPrices(providerId, chain, token0Address, token1Address, ethersProvider) {
  const stubCache = { isValid: () => false, get: () => ({ valid: false }) };
  const { specs, keys } = getChainlinkPriceSpecs(providerId, chain, token0Address, token1Address, stubCache);
  if (specs.length === 0) return {};

  const { values } = await multicall(ethersProvider, specs, { context: `${providerId}:chainlinkPrices`, logErrors: false });
  const cache = { isValid: () => false, get: (key) => values[key] != null ? { valid: true, value: values[key] } : { valid: false } };

  const t0Config = getChainlinkFeedConfig(chain, token0Address);
  const t1Config = getChainlinkFeedConfig(chain, token1Address);
  const prices = {};
  const t0Price = parseChainlinkUsdPrice(cache, keys.collFeed1, keys.collFeed2, t0Config?.decimals1 ?? 8, t0Config?.decimals2 ?? 8);
  const t1Price = parseChainlinkUsdPrice(cache, keys.loanFeed1, keys.loanFeed2, t1Config?.decimals1 ?? 8, t1Config?.decimals2 ?? 8);
  if (t0Price > 0) prices[token0Address.toLowerCase()] = t0Price;
  if (t1Price > 0) prices[token1Address.toLowerCase()] = t1Price;
  return prices;
}
