/**
 * Legacy GraphQL functions for Morpho position fetching.
 *
 * These functions use the Morpho Blue API GraphQL indexer to fetch position data.
 * They were replaced by on-chain multicall fetching for real-time accuracy,
 * but are preserved here for potential future GraphQL scanning use cases.
 *
 * Note: GraphQL indexer data may be delayed compared to on-chain state.
 */

import { request, gql } from "graphql-request";
import { BLUE_API_URL } from "../config/urls.js";

const isNotFoundError = (err) =>
  err?.response?.errors?.some((e) =>
    (e.message || "").toLowerCase().includes("no results matching")
  );

/**
 * Fetch market prices from Morpho GraphQL API.
 *
 * @param {string} marketUniqueKey - The unique key of the market
 * @param {number} chainId - The chain ID
 * @returns {Promise<Object>} Market price data with loanAsset and collateralAsset prices
 */
export async function fetchMorphoMarketPrices(marketUniqueKey, chainId) {
  try {
    const query = gql`
      query MarketPrices($chainId: Int!, $marketUniqueKey: String!) {
        marketByUniqueKey(chainId: $chainId, uniqueKey: $marketUniqueKey) {
          loanAsset {
            oraclePriceUsd
          }
          collateralAsset {
            oraclePriceUsd
          }
        }
      }
    `;

    const variables = { chainId, marketUniqueKey };
    const { marketByUniqueKey } = await request(BLUE_API_URL, query, variables);
    return marketByUniqueKey;
  } catch (err) {
    console.error(`[Morpho] Failed to fetch market prices for ${marketUniqueKey}:`, err);
    throw err;
  }
}

/**
 * Fetch user's position in a Morpho Blue market via GraphQL.
 *
 * @param {string} userAddress - The user's wallet address
 * @param {string} marketUniqueKey - The unique key of the market
 * @param {number} chainId - The chain ID
 * @returns {Promise<Object|null>} Position data or null if no position exists
 */
export async function fetchMorphoPoolUserPosition(userAddress, marketUniqueKey, chainId) {
  try {
    const query = gql`
      query MarketPositionWithPrices(
        $chainId: Int!
        $marketUniqueKey: String!
        $user: String!
      ) {
        marketPosition(
          chainId: $chainId
          marketUniqueKey: $marketUniqueKey
          userAddress: $user
        ) {
          id
          user { address }
          market {
            uniqueKey
            loanAsset {
              address
              symbol
              priceUsd
              oraclePriceUsd
            }
            collateralAsset {
              address
              symbol
              priceUsd
              oraclePriceUsd
            }
          }
          state {
            supplyAssets
            supplyAssetsUsd
            borrowAssets
            borrowAssetsUsd
            collateral
            collateralUsd
          }
          healthFactor
        }
      }
    `;

    const variables = { chainId, marketUniqueKey, user: userAddress };
    const { marketPosition } = await request(BLUE_API_URL, query, variables);
    return marketPosition || null;
  } catch (err) {
    if (isNotFoundError(err)) {
      return null;
    }
    console.error(`[Morpho] Failed to fetch market position`);
    throw err;
  }
}

/**
 * Fetch user's position in a Morpho vault via GraphQL.
 *
 * @param {number} chainId - The chain ID
 * @param {string} vaultAddress - The vault contract address
 * @param {string} userAddress - The user's wallet address
 * @returns {Promise<Object|null>} Vault position data or null if no position exists
 */
export async function fetchMorphoVaultUserPosition(chainId, vaultAddress, userAddress) {
  try {
    const query = gql`
      query VaultPosition(
        $chainId: Int!
        $vaultAddress: String!
        $user: String!
      ) {
        vaultPosition(
          chainId: $chainId
          vaultAddress: $vaultAddress
          userAddress: $user
        ) {
          id
          user { address }
          vault {
            address
            symbol
            asset {
              address
              symbol
              decimals
              priceUsd
              oraclePriceUsd
            }
          }
          state {
            assets
            assetsUsd
            shares
          }
        }
      }
    `;

    const variables = {
      chainId,
      vaultAddress: vaultAddress.toLowerCase(),
      user: userAddress.toLowerCase(),
    };
    const { vaultPosition } = await request(BLUE_API_URL, query, variables);
    return vaultPosition || null;
  } catch (err) {
    if (isNotFoundError(err)) {
      return null;
    }
    console.error(`[Morpho] Failed to fetch vault user position`);
    throw err;
  }
}
