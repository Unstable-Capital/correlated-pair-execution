import 'dotenv/config';
import { ethers } from 'ethers';
import { ChainId, Market } from '@morpho-org/blue-sdk';
import '@morpho-org/blue-sdk-viem/lib/augment/index.js';
import { apiSdk } from '@morpho-org/liquidation-sdk-viem';
import { createPublicClient, formatEther, http } from 'viem';
import { base, mainnet as mainnetChain, arbitrum as arbitrumChain } from 'viem/chains';
import { request, gql } from 'graphql-request';
import { chainId } from '../../config/chains.js';
import { BLUE_API_URL } from '../../config/urls.js';

// Viem chain objects by chain name (for createPublicClient)
const viemChains = { base, mainnet: mainnetChain, ethereum: mainnetChain, arbitrum: arbitrumChain };

// RPC env var names by chain name
const rpcEnvKeys = { base: 'RPC_URL_BASE', mainnet: 'RPC_URL_MAINNET', ethereum: 'RPC_URL_MAINNET', arbitrum: 'RPC_URL_ARBITRUM' };

// Morpho SDK ChainId by chain name
const morphoChainIds = { base: ChainId.BaseMainnet, mainnet: ChainId.EthMainnet, ethereum: ChainId.EthMainnet, arbitrum: ChainId.ArbitrumMainnet };

// Chains supported by this adapter
const SUPPORTED_CHAINS = new Set(['base', 'mainnet', 'ethereum', 'arbitrum']);

// Number of concurrent Market.fetch() calls per batch to avoid overwhelming the RPC
const MORPHO_FETCH_BATCH_SIZE = 15;

// Lazy initialization of viem clients per chain
const _viemClients = new Map();
function getViemClient(chain) {
  if (_viemClients.has(chain)) return _viemClients.get(chain);
  const envKey = rpcEnvKeys[chain];
  if (!envKey) throw new Error(`[MorphoAdapter] Unsupported chain for viem client: ${chain}`);
  const rpcUrl = process.env[envKey];
  if (!rpcUrl) throw new Error(`Missing ${envKey} in environment; required to fetch on-chain Morpho market data.`);
  const client = createPublicClient({ chain: viemChains[chain], transport: http(rpcUrl) });
  _viemClients.set(chain, client);
  return client;
}

const formatBig = (value) => (value == null ? null : value.toString());
const toBigInt = (value) =>
  typeof value === 'bigint' ? value : value == null ? null : BigInt(value);

/**
 * GraphQL query for borrow APY details per market.
 */
const marketDetailsQuery = gql`
  query MarketDetails($chainId: Int!, $marketUniqueKey: String!) {
    marketByUniqueKey(chainId: $chainId, uniqueKey: $marketUniqueKey) {
      state {
        dailyNetBorrowApy
        weeklyNetBorrowApy
      }
    }
  }
`;

/**
 * Morpho Blue lending adapter for pair discovery.
 *
 * Discovers all whitelisted Morpho Blue markets on a chain by:
 *   1. Fetching all whitelisted market IDs via apiSdk
 *   2. Fetching market metadata (tokens, prices, decimals) via apiSdk
 *   3. Fetching on-chain state (supply, borrow, LLTV) via Market.fetch()
 *   4. Optionally enriching with borrow APY from GraphQL
 *
 * Follows the same SDK patterns as leverage/morpho.js loadMorphoPools().
 */
export class MorphoAdapter {
  get name() {
    return 'morpho';
  }

  get supportedChains() {
    return ['base', 'mainnet', 'arbitrum'];
  }

  /**
   * Discover all whitelisted Morpho Blue markets on a chain.
   *
   * @param {string} chain - Chain name (e.g., 'base', 'mainnet', 'arbitrum')
   * @param {import('ethers').Provider} _provider - ethers provider (unused; viem client created internally)
   * @returns {Promise<Array<Object>>} Array of LendingMarket objects
   */
  async discoverMarkets(chain, _provider) {
    const context = 'MorphoAdapter.discoverMarkets';

    if (!SUPPORTED_CHAINS.has(chain)) {
      console.warn(`[${context}] Chain "${chain}" is not supported by Morpho adapter, returning empty array`);
      return [];
    }

    const numericChainId = chainId[chain];
    if (!numericChainId) {
      console.warn(`[${context}] Unknown numeric chain ID for "${chain}", returning empty array`);
      return [];
    }

    try {
      // 1) Grab every whitelisted market ID on this chain
      const { markets } = await apiSdk.getWhitelistedMarketIds({
        chainId: numericChainId,
      });

      if (!markets || !markets.items) {
        console.log(`[${context}] No whitelisted markets returned from API for chain ${chain}`);
        return [];
      }
      const marketIds = markets.items.map((m) => m.uniqueKey);
      console.log(`[${context}] Found ${marketIds.length} whitelisted market IDs on ${chain}`);

      // 2) Fetch metadata (symbols, decimals, prices) for all markets
      const { markets: meta } = await apiSdk.getMarketsAssets({
        chainId: numericChainId,
        marketIds,
      });

      if (!meta || !meta.items) {
        console.log(`[${context}] No market metadata returned from API for chain ${chain}`);
        return [];
      }

      console.log(`[${context}] Fetched metadata for ${meta.items.length} markets on ${chain}`);

      const viemClient = getViemClient(chain);
      const morphoChainId = morphoChainIds[chain];

      // 3) Filter out markets with missing collateral or loan assets
      const validMarkets = [];
      for (const market of meta.items) {
        if (!market.collateralAsset || !market.collateralAsset.address || !market.collateralAsset.symbol) {
          console.log(`[${context}] Skipping market ${market.uniqueKey} — null collateral asset or symbol`);
          continue;
        }
        if (!market.loanAsset || !market.loanAsset.address || !market.loanAsset.symbol) {
          console.log(`[${context}] Skipping market ${market.uniqueKey} — null loan asset or symbol`);
          continue;
        }
        validMarkets.push(market);
      }

      // 4) Fetch on-chain data and GraphQL APY in parallel batches
      const results = [];

      for (let i = 0; i < validMarkets.length; i += MORPHO_FETCH_BATCH_SIZE) {
        const batch = validMarkets.slice(i, i + MORPHO_FETCH_BATCH_SIZE);

        const batchResults = await Promise.all(
          batch.map(async (market) => {
            try {
            let onChainMarket;
            try {
              onChainMarket = await Market.fetch(market.uniqueKey, viemClient, {
                chainId: morphoChainId,
              });
            } catch (err) {
              console.warn(`[${context}] Failed to fetch on-chain data for market ${market.uniqueKey}: ${err.message}`);
              return null;
            }

            // Compute LLTV as a ratio (wad → number)
            const lltvBigInt = toBigInt(onChainMarket.params.lltv);
            const ltv = lltvBigInt != null ? Number(formatEther(lltvBigInt)) : null;

            // Compute total supply/borrow in USD
            const collateralDecimals = Number(market.collateralAsset.decimals ?? 18);
            const loanDecimals = Number(market.loanAsset.decimals ?? 18);
            const loanPriceUsd = market.loanAsset.priceUsd != null ? Number(market.loanAsset.priceUsd) : null;

            let totalSupplyUsd = null;
            let totalBorrowUsd = null;

            try {
              const totalSupplyAssets = onChainMarket.totalSupplyAssets;
              if (totalSupplyAssets != null) {
                const supplyHuman = Number(ethers.formatUnits(totalSupplyAssets.toString(), loanDecimals));
                totalSupplyUsd = Number.isFinite(supplyHuman) && Number.isFinite(loanPriceUsd)
                  ? supplyHuman * loanPriceUsd
                  : null;
              }
            } catch {
              totalSupplyUsd = null;
            }

            try {
              const totalBorrowAssets = onChainMarket.totalBorrowAssets;
              if (totalBorrowAssets != null) {
                const borrowHuman = Number(ethers.formatUnits(totalBorrowAssets.toString(), loanDecimals));
                totalBorrowUsd = Number.isFinite(borrowHuman) && Number.isFinite(loanPriceUsd)
                  ? borrowHuman * loanPriceUsd
                  : null;
              }
            } catch {
              totalBorrowUsd = null;
            }

            // Optionally fetch borrow APY details via GraphQL (skip on failure)
            let graphState = {};
            try {
              const resp = await request(BLUE_API_URL, marketDetailsQuery, {
                chainId: numericChainId,
                marketUniqueKey: market.uniqueKey,
              });
              graphState = resp.marketByUniqueKey?.state ?? {};
            } catch {
              // GraphQL enrichment is optional — on-chain data is sufficient
            }

            return {
              protocol: 'morpho',
              marketId: market.uniqueKey,
              collateral: {
                address: market.collateralAsset.address,
                symbol: market.collateralAsset.symbol,
                decimals: collateralDecimals,
              },
              loan: {
                address: market.loanAsset.address,
                symbol: market.loanAsset.symbol,
                decimals: loanDecimals,
              },
              ltv,
              liquidationThreshold: ltv, // For Morpho Blue, LLTV is both max borrow and liquidation threshold
              poolType: 'isolated',
              isActive: true,          // All whitelisted markets are active
              isFrozen: false,
              borrowingEnabled: true,
              totalSupplyUsd,
              totalBorrowUsd,
              utilization: totalSupplyUsd > 0 ? (totalBorrowUsd ?? 0) / totalSupplyUsd : 0,
              borrowApr: onChainMarket.borrowApy != null && Number.isFinite(Number(onChainMarket.borrowApy)) ? Number(onChainMarket.borrowApy) : null,
              supplyApr: onChainMarket.supplyApy != null && Number.isFinite(Number(onChainMarket.supplyApy)) ? Number(onChainMarket.supplyApy) : null,
              // On-chain raw values for downstream consumers
              totalSupplyAssets: formatBig(onChainMarket.totalSupplyAssets),
              totalBorrowAssets: formatBig(onChainMarket.totalBorrowAssets),
              totalSupplyShares: formatBig(onChainMarket.totalSupplyShares),
              totalBorrowShares: formatBig(onChainMarket.totalBorrowShares),
              // APY data (validated versions defined above at lines 231-232)
              dailyNetBorrowApy: graphState.dailyNetBorrowApy ?? null,
              weeklyNetBorrowApy: graphState.weeklyNetBorrowApy ?? null,
              // Market params for downstream usage (same shape as loadMorphoPools)
              marketParams: {
                loanToken: onChainMarket.params.loanToken,
                collateralToken: onChainMarket.params.collateralToken,
                oracle: onChainMarket.params.oracle,
                irm: onChainMarket.params.irm,
                lltv: formatBig(onChainMarket.params.lltv),
              },
              // Price data from API
              collateralPriceUsd: market.collateralAsset.priceUsd ?? null,
              loanPriceUsd: market.loanAsset.priceUsd ?? null,
              chain,
            };
            } catch (err) {
              console.warn(`[${context}] Failed to process market ${market.uniqueKey}: ${err.message}`);
              return null;
            }
          })
        );

        // Collect non-null results (null means Market.fetch() failed for that market)
        for (const result of batchResults) {
          if (result != null) results.push(result);
        }
      }

      console.log(`[${context}] Discovered ${results.length} markets on ${chain}`);
      return results;
    } catch (err) {
      console.error(`[${context}] Failed to discover Morpho markets on ${chain}: ${err.message}`);
      return [];
    }
  }
}
