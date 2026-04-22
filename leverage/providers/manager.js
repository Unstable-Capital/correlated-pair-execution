import { ethers } from "ethers";
import { chainId as chainIds } from "../../config/chains.js";
import { MarketRole } from "../../services/constants.js";
import { fetchPosition, buildAggregatedPosition, fetchChainlinkEthUsd, fetchChainlinkBtcUsd } from "../../services/utils.js";
import { estimateUsdPrice, getTokenCategory } from "../../config/tokenCategories.js";
import { isYieldToken, getRateTokenConfig } from "../../config/rateTokens.js";
import { loadMorphoMarketById, loadMorphoVaultById, createMorphoBlueContract } from "../morpho.js";
import { AaveProvider, createAaveProvider } from "./aaveProvider.js";
import {
  MorphoLendingProvider,
  createMorphoLendingProvider,
  createMorphoLendingProviders,
} from "./morphoLendingProvider.js";
import {
  MorphoEarningProvider,
  createMorphoEarningProvider,
  createMorphoEarningProviders,
} from "./morphoEarningProvider.js";
import { CompoundV3Provider } from "./compoundV3Provider.js";
import { createCompoundV3Providers } from "../compoundV3.js";
import { EulerLendingProvider } from "./eulerProvider.js";
import { EulerEarningProvider } from "./eulerEarningProvider.js";
import { createEulerLendingProviders, createEulerEarningProviders } from "../euler.js";
import { FluidLendingProvider } from "./fluidLendingProvider.js";
import { createFluidLendingProviders } from "../fluid.js";
import { ILendingProviderManager } from "./ILendingProviderManager.js";
import { FLASH_LOAN_ADDRESSES } from "../flashLoan/index.js";
import { PositionCache } from "../../services/PositionCache.js";

const SKIP_AAVE = process.env.SKIP_AAVE === '1';
const ONLY_PROVIDER = process.env.ONLY_PROVIDER || null;

async function buildProvidersList({
  chain,
  tokenService,
  signingWallet,
  safetyMarginPercent,
  roundingMarginPercent,
  targetNumTrades,
}) {
  const providerMap = {};

  // Create morpho contract synchronously (needed by morphoLendingProviders)
  const morphoContract = createMorphoBlueContract(chain, signingWallet);

  // Create all providers in parallel
  const [
    aaveProvider,
    morphoProviders,
    morphoVaultProviders,
    compoundV3Providers,
    eulerLendingProviders,
    eulerEarningProviders,
    fluidLendingProviders,
  ] = await Promise.all([
    createAaveProvider({
      chain,
      tokenService,
      signingWallet,
      safetyMarginPercent,
      roundingMarginPercent,
      targetNumTrades,
    }).catch(err => { console.warn(`[Aave] Provider creation failed: ${err.message}`); return null; }),
    createMorphoLendingProviders({
      chain,
      tokenService,
      morphoContract,
      safetyMarginPercent,
      targetNumTrades,
    }),
    createMorphoEarningProviders({
      chain,
      tokenService,
    }),
    createCompoundV3Providers({
      chain,
      tokenService,
      signingWallet,
      safetyMarginPercent,
      targetNumTrades,
    }).catch(err => { console.warn(`[Compound V3] Provider creation failed: ${err.message}`); return []; }),
    createEulerLendingProviders({
      chain,
      tokenService,
      signingWallet,
      safetyMarginPercent,
      targetNumTrades,
    }).catch(err => { console.warn(`[Euler] Lending provider creation failed: ${err.message}`); return []; }),
    createEulerEarningProviders({
      chain,
      tokenService,
    }).catch(err => { console.warn(`[Euler] Earning provider creation failed: ${err.message}`); return []; }),
    createFluidLendingProviders({
      chain,
      tokenService,
      signingWallet,
      safetyMarginPercent,
      targetNumTrades,
    }).catch(err => { console.warn(`[Fluid] Lending provider creation failed: ${err.message}`); return []; }),
  ]);

  // Register providers — ONLY_PROVIDER filters to a single protocol for testing
  // Usage: ONLY_PROVIDER=morpho, ONLY_PROVIDER=compoundV3, ONLY_PROVIDER=euler, ONLY_PROVIDER=fluid
  const shouldInclude = (protocol) => {
    if (ONLY_PROVIDER) return protocol === ONLY_PROVIDER;
    if (SKIP_AAVE && protocol === 'aave') return false;
    return true;
  };
  if (ONLY_PROVIDER) console.warn(`[Lending Provider] ONLY_PROVIDER=${ONLY_PROVIDER} — filtering to ${ONLY_PROVIDER} only`);
  else if (SKIP_AAVE) console.warn('[Lending Provider] Aave disabled via SKIP_AAVE env var');

  if (aaveProvider && shouldInclude('aave')) {
    providerMap[aaveProvider.id] = aaveProvider;
  }
  for (const provider of morphoProviders) {
    if (shouldInclude('morpho')) providerMap[provider.id] = provider;
  }
  for (const provider of morphoVaultProviders) {
    if (shouldInclude('morpho')) providerMap[provider.id] = provider;
  }
  for (const provider of compoundV3Providers) {
    if (shouldInclude('compoundV3')) providerMap[provider.id] = provider;
  }
  for (const provider of eulerLendingProviders) {
    if (shouldInclude('euler')) providerMap[provider.id] = provider;
  }
  for (const provider of eulerEarningProviders) {
    if (shouldInclude('euler')) providerMap[provider.id] = provider;
  }
  for (const provider of fluidLendingProviders) {
    if (shouldInclude('fluid')) providerMap[provider.id] = provider;
  }

  return providerMap;
}

/**
 * LendingProviderManager - Manages multiple lending/earning providers.
 * Implements ILendingProviderManager interface.
 *
 * Position API:
 *   - Fetch positions via fetchPosition() from services/utils.js (batched multicall)
 *   - Each provider manages its own cache (getMulticallSpecs, parseAndCacheResults, readPosition)
 *   - readPosition() aggregates from all active providers
 */
export class LendingProviderManager extends ILendingProviderManager {
  constructor({ providerMap, bestBorrow = {}, bestEarning = {}, tokenService, chain, signingWallet = null }) {
    super();
    this.providerMap = providerMap;
    this.bestMarkets = {
      bestBorrow,
      bestEarning,
    };
    this._nonZeroMarketIds = [];
    this.tokenService = tokenService;
    this.chain = chain;
    this.signingWallet = signingWallet;
    this._lastUserAddress = null;
    this._canonicalPrices = null;
    // Flash loan liquidity cache using PositionCache (same pattern as providers)
    this._flashLoanCache = new PositionCache();
  }

  async _fetchCanonicalUsdPrices(provider, chain, tokenService) {
    const sym0 = tokenService.getSymbol('token0');
    const sym1 = tokenService.getSymbol('token1');
    const cat0 = getTokenCategory(sym0);
    const cat1 = getTokenCategory(sym1);

    const needsEth = cat0 === 'eth' || cat1 === 'eth';
    const needsBtc = cat0 === 'btc' || cat1 === 'btc';

    const [ethUsd, btcUsd] = await Promise.all([
      needsEth ? fetchChainlinkEthUsd(provider, chain) : Promise.resolve(null),
      needsBtc ? fetchChainlinkBtcUsd(provider, chain) : Promise.resolve(null),
    ]);

    const getRate = (sym) => {
      if (!isYieldToken(sym)) return 1.0;
      const cfg = getRateTokenConfig(sym, chain);
      if (!cfg) return 1.0;
      // Detrend rates are fetched at runtime by the signal pipeline; for market selection
      // we use 1.0 as approximation (< 5% error for LSTs, acceptable for TVL comparison)
      return 1.0;
    };

    const p0 = estimateUsdPrice(sym0, { ethPriceUsd: ethUsd ?? 0, btcPriceUsd: btcUsd ?? 0, detrendRate: getRate(sym0) });
    const p1 = estimateUsdPrice(sym1, { ethPriceUsd: ethUsd ?? 0, btcPriceUsd: btcUsd ?? 0, detrendRate: getRate(sym1) });

    if (p0) console.warn(`[Canonical Price] ${sym0}: $${p0.toFixed(2)} (${cat0}, chainlink)`);
    else if (cat0 === 'eth' || cat0 === 'btc') console.warn(`[Canonical Price] ${sym0}: Chainlink feed unavailable (${cat0})`);
    if (p1) console.warn(`[Canonical Price] ${sym1}: $${p1.toFixed(2)} (${cat1}, chainlink)`);
    else if (cat1 === 'eth' || cat1 === 'btc') console.warn(`[Canonical Price] ${sym1}: Chainlink feed unavailable (${cat1})`);

    return { token0: p0, token1: p1 };
  }

  /**
   * Propagate executor address to all Fluid providers.
   * Called once from pairInitializer after FlashLoanExecutor is set up.
   * @param {string} addr - Executor contract address
   */
  setExecutorAddress(addr) {
    for (const provider of Object.values(this.providerMap)) {
      if (provider.protocol === 'fluid' && typeof provider.setExecutorAddress === 'function') {
        provider.setExecutorAddress(addr);
      }
    }
  }

  get nonZeroMarketIds() {
    return this._nonZeroMarketIds;
  }

  /**
   * Get providers with non-zero positions.
   * Returns full provider objects for protocol-aware position determination.
   * @param {Object} [context] - Context with userAddress
   * @returns {BaseProvider[]} Array of providers with non-zero positions
   */
  getNonZeroProviders(context) {
    // Include tokenService in context for providers that need it (e.g., AaveProvider.readPosition)
    const ctx = {
      tokenService: this.tokenService,
      userAddress: this._lastUserAddress,
      ...context,
    };
    return Object.values(this.providerMap).filter(
      (p) => p.hasCachedPosition(ctx) && p.hasNonZeroPosition(ctx)
    );
  }

  /**
   * Get aggregated position across all providers with non-zero positions.
   * Computed on-demand (not stored) to avoid stale data.
   * All providers have their own USD prices (Aave from oracle, Morpho from feeds).
   *
   * @param {Object} context - Context with userAddress
   * @returns {Object} Aggregated position { token0: {...}, token1: {...} }
   */
  readAggregatedPosition(context) {
    if (!context?.userAddress) {
      throw new Error('[LendingProviderManager] readAggregatedPosition requires userAddress in context');
    }

    // Track last user address for getNonZeroProviders() calls without explicit context
    this._lastUserAddress = context.userAddress;

    // Include tokenService in context for providers that need it (e.g., MorphoLendingProvider)
    const ctx = { tokenService: this.tokenService, ...context };

    // Use shared aggregation logic from utils.js
    const nonZeroProviders = this.getNonZeroProviders(ctx);
    const total = buildAggregatedPosition(nonZeroProviders, ctx);

    // Price fallback: if prices are missing, try to get from any cached provider
    // This handles cases where one token has no protocol position but we still need its price
    if (total.token0.usdPrice == null || total.token1.usdPrice == null) {
      for (const provider of Object.values(this.providerMap)) {
        if (!provider.hasCachedPosition(ctx)) continue;
        let position;
        try {
          position = provider.readPosition();
        } catch {
          continue;
        }
        if (total.token0.usdPrice == null) {
          const priceNum = Number(position.token0?.usdPrice ?? 0);
          if (priceNum > 0) total.token0.usdPrice = priceNum;
        }
        if (total.token1.usdPrice == null) {
          const priceNum = Number(position.token1?.usdPrice ?? 0);
          if (priceNum > 0) total.token1.usdPrice = priceNum;
        }
        if (total.token0.usdPrice != null && total.token1.usdPrice != null) break;
      }
    }

    return total;
  }

  /**
   * Build manager and auto-select best markets based on position data.
   * Discovers all available markets and checks positions in all of them.
   */
  static async build({
    chain,
    tokenService,
    signingWallet,
    safetyMarginPercent,
    roundingMarginPercent,
    targetNumTrades,
    userAddress = null,
    executorAddress = null,
    skipValidation = false,
  }) {
    if (!userAddress) {
      throw new Error("[Lending Provider] Missing user address for best provider computation");
    }

    // Discover all available lending and earning providers
    const providerMap = await buildProvidersList({
      chain,
      tokenService,
      signingWallet,
      safetyMarginPercent,
      roundingMarginPercent,
      targetNumTrades,
    });

    const manager = new LendingProviderManager({ providerMap, tokenService, chain, signingWallet });

    // Track user address for later getNonZeroProviders() calls without explicit context
    manager._lastUserAddress = userAddress;

    // Set executor address on Fluid providers before fetching positions
    // so executor-owned NFT positions are detected in the initial multicall
    if (executorAddress) {
      manager.setExecutorAddress(executorAddress);
    }

    // Fetch positions in all providers via unified multicall (wallet + protocol in single call)
    const providers = Object.values(providerMap);
    const context = { tokenService, userAddress };
    const mergedPosition = await fetchPosition({
      tokenService,
      userAddress,
      providers,
      signer: signingWallet,
    });

    // Update nonZeroMarketIds based on cached positions
    manager._updateNonZeroMarketIds(providers, context);

    try {
      // Fetch canonical USD prices from Chainlink (fallback for providers that return relative prices)
      const rpcProvider = signingWallet.provider;
      const canonicalPrices = await manager._fetchCanonicalUsdPrices(rpcProvider, chain, tokenService);
      manager._canonicalPrices = canonicalPrices;

      // USD pricing strategy: use canonical (Chainlink/estimate) as the base, then
      // apply the provider's oracle ratio to derive the other token's price.
      // This handles yield-bearing tokens (syrupUSDC, wstETH) where the oracle knows
      // the premium but canonical just returns $1 or ETH/USD.
      //
      // Priority for each token: canonical → oracle-derived → provider fallback
      const providerPrice0 = Number(mergedPosition.token0.usdPrice) || 0;
      const providerPrice1 = Number(mergedPosition.token1.usdPrice) || 0;
      const oracleRatio = providerPrice1 > 0 ? providerPrice0 / providerPrice1 : 0;

      let t0Price, t1Price, source0, source1;
      if (canonicalPrices.token1 && oracleRatio > 0) {
        // Derive token0 price from token1 canonical + oracle ratio
        t1Price = canonicalPrices.token1;
        t0Price = t1Price * oracleRatio;
        source0 = 'oracle-derived';
        source1 = 'canonical';
      } else if (canonicalPrices.token0 && oracleRatio > 0) {
        // Derive token1 price from token0 canonical + inverse oracle ratio
        t0Price = canonicalPrices.token0;
        t1Price = t0Price / oracleRatio;
        source0 = 'canonical';
        source1 = 'oracle-derived';
      } else {
        // Fallback: use whatever is available
        t0Price = canonicalPrices.token0 || providerPrice0;
        t1Price = canonicalPrices.token1 || providerPrice1;
        source0 = canonicalPrices.token0 ? 'canonical' : 'provider';
        source1 = canonicalPrices.token1 ? 'canonical' : 'provider';
      }
      console.log("[Lending Provider] Token prices:", {
        token0Usd: t0Price,
        token1Usd: t1Price,
        source0,
        source1,
      });
      // Include wallet balance in net calculation (mergedPosition only has protocol positions)
      const walletPos = tokenService.readPosition({ userAddress });
      const net0 = (walletPos.token0?.wallet ?? 0) + mergedPosition.token0.collateral + mergedPosition.token0.asset - mergedPosition.token0.debt;
      const net1 = (walletPos.token1?.wallet ?? 0) + mergedPosition.token1.collateral + mergedPosition.token1.asset - mergedPosition.token1.debt;
      const positionData = {
        token0UsdPrice: t0Price,
        token1UsdPrice: t1Price,
        token0TotalUsdNet: net0 * t0Price,
        token1TotalUsdNet: net1 * t1Price,
      };

      // Calculating best borrow providers requires the following `positionData`:
      // 1. Token USD price to calculate liquidity to target usage
      // 2. User total USD net balance to calculate fully leveraged liquidity required
      const bestBorrow = manager.getBestBorrowProviders({
        positionData,
      });

      // Calculating best earning providers requires the following `positionData`:
      // 1. Token USD price to calculate TVL
      // 2. User total USD net balance to calculate minimum required TVL (net balance times a multiplier)
      const bestEarning = manager.getBestEarningProviders({
        positionData,
      });
      console.log("[Borrow Provider] Best borrow providers:", bestBorrow);
      console.log("[Earning Provider] Best earning providers:", bestEarning);
      manager.bestMarkets = {
        bestBorrow,
        bestEarning,
      };

      // Update provider marketRoles based on bestMarkets membership
      manager._updateProviderMarketRoles();
    } catch (err) {
      console.error("[Lending Provider] Failed to precompute best providers", err);
    }

    // Check that non-zero markets are included in best markets
    // Note: No longer throws - caller should check getOrphanMarkets() and handle
    if (!skipValidation) {
      const validationResult = manager.validateNonZeroMarkets();
      if (!validationResult.valid) {
        console.warn(`[Lending Provider] Found ${validationResult.orphanMarkets.length} orphan market(s) with positions not in best markets`);
        for (const orphanId of validationResult.orphanMarkets) {
          console.warn(`[Lending Provider]   - ${orphanId}`);
        }
      }
    }

    return manager;
  }

  /**
   * Build manager with hardcoded best markets (for testing).
   * Only creates providers for the specified markets - skips market discovery.
   */
  static async buildTest({
    chain,
    tokenService,
    signingWallet,
    safetyMarginPercent,
    roundingMarginPercent,
    targetNumTrades,
    userAddress,
    bestMarkets,
  }) {
    if (!bestMarkets) {
      throw new Error("[Lending Provider] buildTest requires bestMarkets parameter");
    }

    const providerMap = {};
    const morphoContract = createMorphoBlueContract(chain, signingWallet);
    const chainNumericId = chainIds[chain];

    // Collect unique market IDs from bestMarkets
    const marketIds = new Set();
    if (bestMarkets.bestBorrow?.token0?.id) marketIds.add(bestMarkets.bestBorrow.token0.id);
    if (bestMarkets.bestBorrow?.token1?.id) marketIds.add(bestMarkets.bestBorrow.token1.id);
    if (bestMarkets.bestEarning?.token0?.id) marketIds.add(bestMarkets.bestEarning.token0.id);
    if (bestMarkets.bestEarning?.token1?.id) marketIds.add(bestMarkets.bestEarning.token1.id);

    console.log(`[Lending Provider] Building providers for ${marketIds.size} unique markets...`);

    for (const marketId of marketIds) {
      if (providerMap[marketId]) continue; // Already created

      if (marketId.startsWith("aave:")) {
        if (SKIP_AAVE) {
          console.warn(`[Lending Provider] Skipping Aave provider ${marketId} (SKIP_AAVE)`);
          continue;
        }
        // Aave provider
        console.log(`[Lending Provider] Creating Aave provider: ${marketId}`);
        const aaveProvider = await createAaveProvider({
          chain,
          tokenService,
          signingWallet,
          safetyMarginPercent,
          roundingMarginPercent,
          targetNumTrades,
        });
        providerMap[aaveProvider.id] = aaveProvider;
      } else if (marketId.startsWith("morpho:") && marketId.includes(":vault:")) {
        // Morpho earning vault - parse vault address from ID
        // Format: morpho:<chain>:vault:<vaultAddress>
        const parts = marketId.split(":");
        const vaultAddress = parts[3];
        console.log(`[Lending Provider] Creating Morpho vault provider: ${marketId}`);

        const vault = await loadMorphoVaultById(vaultAddress, chain);

        // Determine asset slot
        const normalizedVaultAsset = vault.asset?.address?.toLowerCase();
        const normalizedToken0 = tokenService.getAddress('token0').toLowerCase();
        const assetSlot = normalizedVaultAsset === normalizedToken0 ? "token0" : "token1";
        const assetContract = tokenService.getContract(assetSlot);

        const provider = createMorphoEarningProvider({
          chain,
          chainNumericId,
          vault,
          assetSlot,
          assetContract,
        });
        provider.state = vault.state;
        provider.vault = vault;
        providerMap[provider.id] = provider;
      } else if (marketId.startsWith("morpho:")) {
        // Morpho lending - parse market unique key and direction from ID
        // Format: morpho:<chain>:<marketUniqueKey>:<direction>
        const parts = marketId.split(":");
        const marketUniqueKey = parts[2];
        const direction = parts[3]; // e.g., "token0->token1"
        const collateralSlot = direction.split("->")[0];
        console.log(`[Lending Provider] Creating Morpho lending provider: ${marketId}`);

        const marketData = await loadMorphoMarketById(marketUniqueKey, chain);

        const provider = await createMorphoLendingProvider({
          chain,
          chainNumericId,
          selectedMarket: marketData,
          collateralSlot,
          morphoContract,
          safetyMarginPercent,
          targetNumTrades,
          decimals: {
            token0: tokenService.getDecimals('token0'),
            token1: tokenService.getDecimals('token1'),
          },
        });
        providerMap[provider.id] = provider;
      } else if (marketId.startsWith("compoundV3:") || marketId.startsWith("euler:") || marketId.startsWith("fluid:")) {
        // New protocol providers — re-discover from chain
        // These providers are discovered dynamically, so we re-run their factory
        const protocol = marketId.split(":")[0];
        console.log(`[Lending Provider] Creating ${protocol} provider: ${marketId}`);
        try {
          let providers = [];
          if (protocol === 'compoundV3') {
            providers = await createCompoundV3Providers({ chain, tokenService, signingWallet, safetyMarginPercent, targetNumTrades });
          } else if (protocol === 'euler' && marketId.includes(':vault:')) {
            providers = await createEulerEarningProviders({ chain, tokenService });
          } else if (protocol === 'euler') {
            providers = await createEulerLendingProviders({ chain, tokenService, signingWallet, safetyMarginPercent, targetNumTrades });
          } else if (protocol === 'fluid') {
            providers = await createFluidLendingProviders({ chain, tokenService, signingWallet, safetyMarginPercent, targetNumTrades });
          }
          // Register all discovered providers, the matching one will be found by ID
          for (const p of providers) {
            providerMap[p.id] = p;
          }
        } catch (err) {
          console.warn(`[Lending Provider] Failed to create ${protocol} provider: ${err.message}`);
        }
      } else {
        console.warn(`[Lending Provider] Unknown market ID format: ${marketId}`);
      }
    }

    // Create manager with only the specified providers
    const manager = new LendingProviderManager({ providerMap, tokenService, chain, signingWallet });
    manager.bestMarkets = bestMarkets;

    // Update provider marketRoles based on bestMarkets membership
    manager._updateProviderMarketRoles();

    // Fetch positions in the created providers via unified multicall
    const providers = Object.values(providerMap);
    await fetchPosition({
      tokenService,
      userAddress,
      providers,
      signer: signingWallet,
    });

    // Update nonZeroMarketIds based on cached positions
    const context = { tokenService, userAddress };
    manager._updateNonZeroMarketIds(providers, context);

    console.log(`[Lending Provider] Created ${Object.keys(providerMap).length} providers for testing`);
    return manager;
  }

  // Return a map from provider id to array of MarketRole enums
  // Value is an array because one market id can correspond to multiple roles (lending and earning)
  // This is especially true for Aave, which supports both lending and earning on the same market
  getBestMarketIds() {
    const entries = [
      [this.bestMarkets?.bestBorrow?.token0?.id, MarketRole.TOKEN0_BORROW],
      [this.bestMarkets?.bestBorrow?.token1?.id, MarketRole.TOKEN1_BORROW],
      [this.bestMarkets?.bestEarning?.token0?.id, MarketRole.TOKEN0_EARNING],
      [this.bestMarkets?.bestEarning?.token1?.id, MarketRole.TOKEN1_EARNING],
    ].filter(([id]) => Boolean(id)); // Destructure to the first element and filter to non-null

    // Allow incomplete entries — single-direction borrow mode produces 3 entries
    // (1 borrow + 2 earning), and missing markets produce fewer.

    const map = {};
    for (const [id, role] of entries) {
      if (!map[id]) {
        map[id] = [];
      }
      map[id].push(role);
    }
    return map; // plain object map id -> [MarketRole]
  }

  getBestMarkets() {
    const ids = Object.keys(this.getBestMarketIds());
    const markets = ids.map((id) => this.providerMap[id]).filter(Boolean);
    if (markets.length !== ids.length) {
      throw new Error("[Lending Provider] Some best markets not found in provider map");
    }
    return markets;
  }

  /**
   * Update provider marketRoles based on bestMarkets membership.
   * Called after bestMarkets is determined.
   */
  _updateProviderMarketRoles() {
    const { bestBorrow, bestEarning } = this.bestMarkets;

    // Build a map of providerId -> roles
    const roleMap = {};

    if (bestBorrow?.token0?.id) {
      const id = bestBorrow.token0.id;
      roleMap[id] = roleMap[id] || [];
      roleMap[id].push(MarketRole.TOKEN0_BORROW);
    }
    if (bestBorrow?.token1?.id) {
      const id = bestBorrow.token1.id;
      roleMap[id] = roleMap[id] || [];
      roleMap[id].push(MarketRole.TOKEN1_BORROW);
    }
    if (bestEarning?.token0?.id) {
      const id = bestEarning.token0.id;
      roleMap[id] = roleMap[id] || [];
      roleMap[id].push(MarketRole.TOKEN0_EARNING);
    }
    if (bestEarning?.token1?.id) {
      const id = bestEarning.token1.id;
      roleMap[id] = roleMap[id] || [];
      roleMap[id].push(MarketRole.TOKEN1_EARNING);
    }

    // Update each provider's marketRoles
    for (const [providerId, roles] of Object.entries(roleMap)) {
      const provider = this.providerMap[providerId];
      if (provider) {
        provider.marketRoles = roles;
        console.log(`[Lending Provider] Assigned roles to ${providerId}: ${roles.join(", ")}`);
      }
    }
  }

  /**
   * Validate that all non-zero position markets are included in best markets.
   * Returns validation result instead of throwing.
   *
   * @returns {{ valid: boolean, orphanMarkets: string[], duplicates: boolean }}
   */
  validateNonZeroMarkets() {
    const bestMarketIds = Object.keys(this.getBestMarketIds());
    const orphanMarkets = [];

    // Check for inclusion in bestMarketIds if set
    if (bestMarketIds.length > 0) {
      for (const nonZeroId of this.nonZeroMarketIds) {
        if (!bestMarketIds.includes(nonZeroId)) {
          orphanMarkets.push(nonZeroId);
        }
      }
    }

    // Check for duplicates
    const uniqueIds = new Set(this.nonZeroMarketIds);
    const duplicates = uniqueIds.size !== this.nonZeroMarketIds.length;

    if (duplicates) {
      console.error("[Lending Provider] Duplicate non-zero position market IDs found");
    }

    return {
      valid: orphanMarkets.length === 0 && !duplicates,
      orphanMarkets,
      duplicates,
    };
  }

  /**
   * Get orphan markets (markets with positions not in best markets).
   * @returns {string[]} Array of orphan market IDs
   */
  getOrphanMarkets() {
    const result = this.validateNonZeroMarkets();
    return result.orphanMarkets;
  }

  /**
   * Force-include orphan markets in best markets.
   * This allows the system to operate on orphan positions for unwinding.
   * IMPORTANT: This will overwrite existing best market assignments if needed
   * to ensure orphan positions can be unwound.
   *
   * @param {string[]} orphanMarketIds - Market IDs to include
   */
  includeOrphanMarketsInBestMarkets(orphanMarketIds) {
    for (const marketId of orphanMarketIds) {
      const provider = this.providerMap[marketId];
      if (!provider) {
        console.warn(`[Lending Provider] Cannot include orphan market ${marketId}: provider not found`);
        continue;
      }

      // Determine which slot this provider serves based on its configuration
      if (provider.marketType === 'earning') {
        // Earning provider - add to bestEarning
        const slot = provider.assetSlot || 'token0';
        if (!this.bestMarkets.bestEarning) {
          this.bestMarkets.bestEarning = {};
        }
        const existing = this.bestMarkets.bestEarning[slot];
        if (existing && existing.id !== marketId) {
          console.log(`[Lending Provider] Replacing bestEarning.${slot} (${existing.id}) with orphan ${marketId}`);
        }
        this.bestMarkets.bestEarning[slot] = { id: marketId };
        console.log(`[Lending Provider] Set orphan earning market ${marketId} as bestEarning.${slot}`);
      } else if (provider.marketType === 'lending') {
        // Lending provider - add to bestBorrow based on collateral slot
        // bestBorrow.token0 = borrow token0, so collateral is token1
        // bestBorrow.token1 = borrow token1, so collateral is token0
        const borrowSlot = provider.collateralSlot === 'token0' ? 'token1' : 'token0';
        if (!this.bestMarkets.bestBorrow) {
          this.bestMarkets.bestBorrow = {};
        }
        const existing = this.bestMarkets.bestBorrow[borrowSlot];
        if (existing && existing.id !== marketId) {
          console.log(`[Lending Provider] Replacing bestBorrow.${borrowSlot} (${existing.id}) with orphan ${marketId}`);
        }
        this.bestMarkets.bestBorrow[borrowSlot] = {
          id: marketId,
          tradingLtv: provider.getTradingLtv?.(provider.collateralSlot) ?? provider.tokenTradingLTV ?? 0.7,
          targetLtv: provider.getTargetLtv?.(provider.collateralSlot) ?? provider.tokenTargetLTV ?? 0.8,
        };
        console.log(`[Lending Provider] Set orphan lending market ${marketId} as bestBorrow.${borrowSlot}`);
      } else if (provider.marketType === 'both') {
        // Aave-style provider - add to both slots
        if (!this.bestMarkets.bestBorrow) {
          this.bestMarkets.bestBorrow = {};
        }
        for (const slot of ['token0', 'token1']) {
          const existing = this.bestMarkets.bestBorrow[slot];
          if (existing && existing.id !== marketId) {
            console.log(`[Lending Provider] Replacing bestBorrow.${slot} (${existing.id}) with orphan ${marketId}`);
          }
          this.bestMarkets.bestBorrow[slot] = {
            id: marketId,
            tradingLtv: provider.tokenTradingLTV?.[slot] || 0.7,
            targetLtv: provider.tokenTargetLTV?.[slot] || 0.8,
          };
          console.log(`[Lending Provider] Set orphan market ${marketId} as bestBorrow.${slot}`);
        }
      }
    }

    // Update provider market roles after adding orphan markets
    this._updateProviderMarketRoles();
  }

  /**
   * Recompute best markets based on current position data.
   * Call this after unwinding orphan positions to restore optimal market selection.
   *
   * @param {Object} context - { tokenService, userAddress }
   * @returns {{ success: boolean, error?: string }}
   */
  recomputeBestMarkets(context) {
    const { tokenService, userAddress } = context;

    try {
      // Get current aggregated position for pricing and net values
      const aggregatedPosition = this.readAggregatedPosition(context);

      // Build position data for best market selection
      const walletPosition = tokenService.readPosition({ userAddress });
      const token0Totals = {
        wallet: Number(walletPosition.token0.wallet),
        collateral: Number(aggregatedPosition.token0.collateral),
        debt: Number(aggregatedPosition.token0.debt),
        asset: Number(aggregatedPosition.token0.asset),
      };
      const token1Totals = {
        wallet: Number(walletPosition.token1.wallet),
        collateral: Number(aggregatedPosition.token1.collateral),
        debt: Number(aggregatedPosition.token1.debt),
        asset: Number(aggregatedPosition.token1.asset),
      };

      // Prefer canonical Chainlink prices — provider prices can be relative
      const rawP0 = Number(aggregatedPosition.token0.usdPrice) || 0;
      const rawP1 = Number(aggregatedPosition.token1.usdPrice) || 0;
      const p0 = this._canonicalPrices?.token0 ?? rawP0;
      const p1 = this._canonicalPrices?.token1 ?? rawP1;

      if (!p0 || !p1) {
        return { success: false, error: 'Missing price data for recomputation' };
      }

      const net0 = token0Totals.wallet + token0Totals.collateral + token0Totals.asset - token0Totals.debt;
      const net1 = token1Totals.wallet + token1Totals.collateral + token1Totals.asset - token1Totals.debt;

      const positionData = {
        token0UsdPrice: p0,
        token1UsdPrice: p1,
        token0TotalUsdNet: net0 * p0,
        token1TotalUsdNet: net1 * p1,
      };

      console.log('[Lending Provider] Recomputing best markets with position:', positionData);

      // Recompute best providers
      const bestBorrow = this.getBestBorrowProviders({ positionData });
      const bestEarning = this.getBestEarningProviders({ positionData });

      console.log('[Lending Provider] New best borrow providers:', bestBorrow);
      console.log('[Lending Provider] New best earning providers:', bestEarning);

      // Update best markets
      this.bestMarkets = { bestBorrow, bestEarning };

      // Update provider market roles
      this._updateProviderMarketRoles();

      // Validate non-zero markets
      const validation = this.validateNonZeroMarkets();
      if (!validation.valid && validation.orphanMarkets.length > 0) {
        console.warn('[Lending Provider] Warning: Still have orphan markets after recompute:', validation.orphanMarkets);
      }

      return { success: true };
    } catch (err) {
      console.error('[Lending Provider] Failed to recompute best markets:', err.message);
      return { success: false, error: err.message };
    }
  }

  getActiveMarketTradingLtv() {
    return {
      token0: this.bestMarkets.bestBorrow?.token0?.tradingLtv || null,
      token1: this.bestMarkets.bestBorrow?.token1?.tradingLtv || null,
    };
  }

  getActiveMarketTargetLtv() {
    return {
      token0: this.bestMarkets.bestBorrow?.token0?.targetLtv || null,
      token1: this.bestMarkets.bestBorrow?.token1?.targetLtv || null,
    };
  }

  /**
   * Get the raw protocol borrow LTV (on-chain hard limit) for each debt slot.
   * This is the value the lending protocol enforces at borrow time.
   * Keyed by borrowed token (same convention as tradingLtv/targetLtv).
   *
   * - Aave: borrowLtv is on the collateral token, in basis points (e.g. 8000 = 80%)
   * - Morpho: LLTV is in 1e18 (same value for borrow and liquidation)
   *
   * @returns {{ token0: number|null, token1: number|null }}
   */
  getActiveMarketProtocolBorrowLtv() {
    const result = {};
    for (const debtSlot of ['token0', 'token1']) {
      const collateralSlot = debtSlot === 'token0' ? 'token1' : 'token0';
      const marketInfo = this.bestMarkets.bestBorrow?.[debtSlot];
      if (!marketInfo?.id) { result[debtSlot] = null; continue; }
      const provider = this.providerMap[marketInfo.id];
      if (!provider) { result[debtSlot] = null; continue; }

      if (provider.tokenData?.[collateralSlot]?.borrowLtv != null) {
        // Aave: borrowLtv is basis points on the collateral token
        result[debtSlot] = Number(provider.tokenData[collateralSlot].borrowLtv) / 10000;
      } else if (provider.marketParams?.lltv) {
        // Morpho: LLTV in 1e18
        result[debtSlot] = Number(provider.marketParams.lltv) / 1e18;
      } else if (provider.tokenData?.lltv != null) {
        // CompoundV3, Euler, Fluid: raw protocol LTV stored as decimal (0-1) in tokenData.lltv
        result[debtSlot] = Number(provider.tokenData.lltv);
      } else {
        result[debtSlot] = null;
      }
    }
    return result;
  }

  /**
   * Find best borrow providers for each token.
   *
   * Returns { token0: {...}, token1: {...} } where the key is the BORROWED token.
   * - bestBorrow.token0 = best market for borrowing token0 (token1 is collateral)
   * - bestBorrow.token1 = best market for borrowing token1 (token0 is collateral)
   */
  getBestBorrowProviders({ positionData }) {
    const netUsd = positionData.token0TotalUsdNet + positionData.token1TotalUsdNet;
    if (netUsd <= 0) {
      throw new Error("[Borrow Provider] Cannot select best providers with non-positive USD net balance");
    }

    const borrowTokens = ["token0", "token1"];
    const bestProviders = {};

    for (const borrowToken of borrowTokens) {
      // When borrowing borrowToken, the collateral is the opposite token
      const collateralToken = borrowToken === "token0" ? "token1" : "token0";
      const candidates = [];
      const borrowTokenUsdPrice = Number(positionData[`${borrowToken}UsdPrice`]);

      // Validate borrow token price before calculations
      if (!Number.isFinite(borrowTokenUsdPrice) || borrowTokenUsdPrice <= 0) {
        throw new Error(`[Borrow Provider] Invalid ${borrowToken} USD price: ${borrowTokenUsdPrice}`);
      }

      // Protocols with deployed+tested FlashLoanExecutor Solidity support.
      // Remove from this gate after deploying the updated contract and running fork tests.
      const EXECUTABLE_PROTOCOLS = new Set(['aave', 'morpho', 'compoundV3', 'euler', 'fluid']);

      for (const provider of Object.values(this.providerMap)) {
        if (provider.marketType === 'earning') {
          console.log(`[Borrow Provider] Skipping earning-only provider ${provider.id} for borrow selection`);
          continue;
        }
        // Skip protocols not yet deployed in FlashLoanExecutor contract
        if (!EXECUTABLE_PROTOCOLS.has(provider.protocol)) {
          continue;
        }
        // For isolated-market providers (Morpho, Euler, Fluid): collateral slot must match
        if (provider.collateralSlot && provider.collateralSlot !== collateralToken) {
          console.log(`[Borrow Provider] Skipping ${provider.id} - collateral ${provider.collateralSlot} doesn't match required ${collateralToken}`);
          continue;
        }
        // Skip Aave markets where borrowing is disabled for the borrow token
        if (provider.tokenData?.[borrowToken]?.borrowingEnabled === false) {
          console.log(`[Borrow Provider] Skipping ${provider.id} for borrowing ${borrowToken} — borrowing disabled on Aave`);
          continue;
        }

        const targetLtv = provider.getTargetLtv(collateralToken);
        const tradingLtv = provider.getTradingLtv(collateralToken);

        // Validate targetLtv to prevent division by zero
        if (!Number.isFinite(targetLtv) || targetLtv >= 1) {
          console.warn(`[Borrow Provider] Invalid targetLtv=${targetLtv} for ${provider.id}, skipping`);
          continue;
        }

        // Check borrow token's total liquidity (supply - borrow)
        const totalLiquidity = provider.calculateTotalLiquidity(borrowToken, borrowTokenUsdPrice);

        const leverageRatio = 1 / (1 - targetLtv);
        const fullyLeveragedLiquidityRequired = netUsd * leverageRatio;

        // Filter step 1: Hard filter - total liquidity must exceed fully leveraged requirement
        if (totalLiquidity > fullyLeveragedLiquidityRequired) {
          console.log(`[Borrow Provider] Candidate for borrowing ${borrowToken} on provider ${provider.id}: totalLiquidity=${totalLiquidity}, fullyLeveragedLiquidityRequired=${fullyLeveragedLiquidityRequired}, targetLtv=${targetLtv}, tradingLtv=${tradingLtv}`);
          candidates.push({
            provider,
            totalLiquidity,
            fullyLeveragedLiquidityRequired,
            targetLtv,
            tradingLtv,
          });
        } else {
          console.log(`[Borrow Provider] Rejected for borrowing ${borrowToken} on provider ${provider.id}: insufficient liquidity (totalLiquidity=${totalLiquidity}, fullyLeveragedLiquidityRequired=${fullyLeveragedLiquidityRequired})`);
        }
      }

      if (!candidates.length) {
        console.warn(`[Borrow Provider] No pools available for borrowing ${borrowToken} — direction will be unavailable`);
        continue;
      }

      candidates.forEach((c) => {
        console.log(`[Borrow Provider] Post-filter candidate for borrowing ${borrowToken} on provider ${c.provider.id}: totalLiquidity=${c.totalLiquidity}, fullyLeveragedLiquidityRequired=${c.fullyLeveragedLiquidityRequired}, targetLtv=${c.targetLtv}, tradingLtv=${c.tradingLtv}`);
      });

      // Rank step 1: Select the market(s) with the highest trading LTV
      const maxLtv = Math.max(...candidates.map((c) => c.tradingLtv));
      const topByLtv = candidates.filter((c) => c.tradingLtv === maxLtv);

      // Rank step 2: From these, select the one with the highest total liquidity
      const maxLiquidity = Math.max(...topByLtv.map((c) => c.totalLiquidity));
      const bestCandidate = topByLtv.find((c) => c.totalLiquidity === maxLiquidity);

      bestProviders[borrowToken] = {
        id: bestCandidate.provider.id,
        totalLiquidity: bestCandidate.totalLiquidity,
        fullyLeveragedLiquidityRequired: bestCandidate.fullyLeveragedLiquidityRequired,
        tradingLtv: bestCandidate.tradingLtv,
        targetLtv: bestCandidate.targetLtv,
      };
    }

    return bestProviders;
  }

  getBestEarningProviders({ positionData }) {
    const tokens = ["token0", "token1"];
    const bestProviders = {};
    const liquidityMultiplier = 10;

    console.log("[Earning Provider] Selecting best earning providers with position data:", positionData);

    const netUsd = positionData.token0TotalUsdNet + positionData.token1TotalUsdNet;
    if (netUsd == null || netUsd <= 0) {
      throw new Error("[Earning Provider] Cannot select best providers with non-positive total USD net balance");
    }

    for (const tokenKey of tokens) {
      const candidates = [];

      for (const provider of Object.values(this.providerMap)) {
        const isAave = provider instanceof AaveProvider;
        const isMorphoVault = provider instanceof MorphoEarningProvider;
        const isEulerVault = provider instanceof EulerEarningProvider;
        const isEarningVault = isMorphoVault || isEulerVault;
        if (!isAave && !isEarningVault) continue;
        if (isEarningVault) {
          console.log(`[Earning Debug] ${provider.protocol} provider entering loop: id=${provider.id}, assetSlot=${provider.assetSlot}, tokenKey=${tokenKey}, matches=${provider.assetSlot === tokenKey}`);
        }

        let tvlToken = null; // For Aave: total supply. For Morpho: withdrawable liquidity.
        let apy = null;

        // Step 1: Fetch TVL/liquidity and APY from all providers
        if (isAave) {
          const tokenInfo = provider.tokenData?.[tokenKey];
          if (!tokenInfo) {
            console.log("[Aave Earning] Missing token data for", tokenKey, "on provider", provider.id);
            continue;
          }
          // Aave totalSupply is already decimal adjusted
          tvlToken = Number(tokenInfo.totalSupply);
          apy = Number(tokenInfo.supplyApy ?? 0);
        } else if (isMorphoVault) {
          // Filter out vaults that don't match the token key
          if (provider.assetSlot !== tokenKey) continue;
          const vault = provider.vault || {};
          const state = vault.state || {};
          const decimals = Number(vault.asset?.decimals ?? 18);
          // Use API liquidity (withdrawable amount) instead of totalAssets.
          // totalAssets includes lent-out funds that can't be withdrawn.
          const rawLiquidity = vault.liquidity?.underlying;
          if (rawLiquidity != null) {
            try {
              tvlToken = Number(ethers.formatUnits(BigInt(rawLiquidity), decimals));
            } catch {
              tvlToken = null;
            }
          } else {
            // Fallback to totalAssets if API liquidity unavailable
            const rawTotalAssets = state.totalAssets ?? "0";
            try {
              tvlToken = Number(ethers.formatUnits(BigInt(rawTotalAssets), decimals));
            } catch {
              tvlToken = null;
            }
            console.warn(`[Earning] Morpho vault ${provider.id}: liquidity.underlying unavailable, falling back to totalAssets`);
          }
          apy = Number(
            state.weeklyNetApy ??
              0
          );
          console.log(`[Earning Debug] Morpho vault state for ${provider.id}: totalAssets=${state.totalAssets}, liquidity=${rawLiquidity}, liquidityUsd=${vault.liquidity?.usd}, weeklyNetApy=${state.weeklyNetApy}, computed tvlToken=${tvlToken}, computed apy=${apy}`);
        } else if (isEulerVault) {
          if (provider.assetSlot !== tokenKey) continue;
          // Euler ERC4626 vaults — use totalAssets as TVL proxy
          const decimals = Number(provider.assetDecimals ?? 18);
          if (provider.totalAssets != null) {
            try {
              tvlToken = Number(ethers.formatUnits(BigInt(provider.totalAssets), decimals));
            } catch {
              tvlToken = null;
            }
          }
          apy = Number(provider.supplyApy ?? 0);
          console.log(`[Earning Debug] Euler vault ${provider.id}: totalAssets=${provider.totalAssets}, computed tvlToken=${tvlToken}, apy=${apy}`);
        }

        if (!Number.isFinite(tvlToken)) {
          console.log("[Earning] Invalid TVL for provider", provider.id, "token", tokenKey, "TVL:", tvlToken, "APY:", apy);
          continue;
        }

        const tokenPrice = Number(positionData[`${tokenKey}UsdPrice`]);
        if (!Number.isFinite(tokenPrice) || tokenPrice <= 0) {
          console.log("[Earning] Invalid token price for", tokenKey, "on provider", provider.id, "price:", tokenPrice);
          continue;
        }

        const tvlUsd = tvlToken * tokenPrice;

        if (!Number.isFinite(tvlUsd) || tvlUsd < netUsd * liquidityMultiplier) {
          console.log("[Earning] Insufficient TVL USD for provider", provider.id, "token", tokenKey, "TVL USD:", tvlUsd);
          if (isMorphoVault) {
            console.log(`[Earning Debug] Morpho vault ${provider.id} filtered out by TVL: tvlUsd=${tvlUsd}, required=${netUsd * liquidityMultiplier} (netUsd=${netUsd}, multiplier=${liquidityMultiplier})`);
          }
          continue;
        }

        // APY sanity cap: reject vaults/markets with unrealistic APY (>20%).
        // Morpho API sometimes reports inflated APY for vaults marked for removal.
        const APY_CAP = 0.20;
        if (apy > APY_CAP) {
          console.log(`[Earning] APY ${(apy * 100).toFixed(1)}% exceeds ${(APY_CAP * 100).toFixed(0)}% cap for ${provider.id}, filtering out`);
          continue;
        }

        if (!Number.isFinite(apy)) {
          apy = 0;
        }

        // Withdrawable liquidity check: ensure enough available to withdraw our position.
        // For Aave: available = totalSupply - totalBorrow (already decimal-adjusted).
        // For Morpho vaults: use API liquidity field (sum of withdrawable across all markets).
        const MIN_LIQUIDITY_USD = 100_000;
        let availableLiquidityUsd = tvlUsd; // default: assume all TVL is liquid
        if (isAave) {
          const tokenInfo = provider.tokenData?.[tokenKey];
          if (tokenInfo) {
            const availableToken = Number(tokenInfo.totalSupply) - Number(tokenInfo.totalBorrow);
            if (Number.isFinite(availableToken)) {
              availableLiquidityUsd = availableToken * tokenPrice;
            }
          }
        } else if (isMorphoVault && provider.vault) {
          const liquidityUsd = Number(provider.vault.liquidity?.usd);
          if (Number.isFinite(liquidityUsd)) {
            availableLiquidityUsd = liquidityUsd;
          }
        }
        const minRequired = Math.max(MIN_LIQUIDITY_USD, netUsd);
        if (availableLiquidityUsd < minRequired) {
          console.log(`[Earning] Insufficient withdrawable liquidity for ${provider.id}: available=$${availableLiquidityUsd.toFixed(0)}, required=$${minRequired.toFixed(0)} (min $${MIN_LIQUIDITY_USD} or netUsd=$${netUsd.toFixed(0)})`);
          continue;
        }

        candidates.push({ provider, tvlToken, tvlUsd, apy });
      }

      if (!candidates.length) {
        console.warn(`[Earning] No candidates found for ${tokenKey} — earning will be unavailable for this token`);
        continue;
      }

      candidates.forEach((c) => {
        console.log(`[Earning Provider] Candidate for ${tokenKey} on provider ${c.provider.id}: TVL Token=${c.tvlToken}, TVL USD=${c.tvlUsd}, APY=${c.apy}`);
      });

      const maxApy = Math.max(...candidates.map((c) => c.apy));
      const bestCandidate = candidates.find((c) => c.apy === maxApy);

      bestProviders[tokenKey] = {
        id: bestCandidate.provider.id,
        tvlToken: bestCandidate.tvlToken,
        tvlUsd: bestCandidate.tvlUsd,
        apy: bestCandidate.apy,
      };
    }

    return bestProviders;
  }

  /**
   * Check if all providers have cached positions.
   * @returns {boolean}
   */
  hasPosition() {
    const bestMarkets = this.getBestMarkets();
    if (bestMarkets.length === 0) return false;
    return bestMarkets.every(p => p.hasPosition());
  }

  /**
   * Update nonZeroMarketIds based on current provider positions.
   * @param {Array} providers - Providers to check
   * @param {Object} [context] - Context with userAddress
   * @private
   */
  _updateNonZeroMarketIds(providers, context) {
    const { userAddress } = context || {};
    if (!userAddress) {
      console.warn('[Lending Provider] _updateNonZeroMarketIds called without userAddress in context');
    }

    // Include tokenService in context for providers that need it
    const ctx = { tokenService: this.tokenService, ...context };

    for (const provider of providers) {
      const hasCached = provider.hasCachedPosition(ctx);
      const hasNonZero = hasCached ? provider.hasNonZeroPosition(ctx) : false;

      if (hasCached && hasNonZero) {
        if (!this.nonZeroMarketIds.includes(provider.id)) {
          this.nonZeroMarketIds.push(provider.id);
        }
      } else {
        const idx = this.nonZeroMarketIds.indexOf(provider.id);
        if (idx !== -1) {
          this.nonZeroMarketIds.splice(idx, 1);
        }
      }
    }

    this.nonZeroMarketIds.forEach((id) => {
      console.log(`[Lending Provider] Non-zero position market: ${id}`);
      const provider = this.providerMap[id];
      if (!provider) {
        console.log(`[Lending Provider] Non-zero position details: (provider not found in map)`);
        return;
      }
      try {
        const position = provider.readPosition();
        console.log(`[Lending Provider] Non-zero position details:`, JSON.stringify(position));
      } catch (err) {
        console.log(`[Lending Provider] Non-zero position details: (cache unavailable - ${err.message})`);
      }
    });
  }

  // ========== Multicall Orchestration ==========

  /**
   * Get multicall specs from all active providers.
   * Manager is orchestrator - delegates to individual providers.
   * Each provider handles its own pricing (Aave from getReserveData, Morpho from oracle feeds).
   *
   * @param {Object} context - { userAddress, tokenService }
   * @returns {Array<Object>} Combined multicall specs from all providers
   */
  getMulticallSpecs(context) {
    const providers = this.getBestMarkets();
    const allSpecs = [];

    // Collect specs from all providers (each handles its own pricing)
    for (const provider of providers) {
      const specs = provider.getMulticallSpecs(context);
      allSpecs.push(...specs);
    }

    // Add flash loan liquidity specs (only if not cached)
    const flashLoanSpecs = this.getFlashLoanMulticallSpecs();
    allSpecs.push(...flashLoanSpecs);

    return allSpecs;
  }

  /**
   * Distribute multicall results to all providers.
   * Each provider caches its own data including pricing.
   *
   * @param {Object} values - Map of spec name -> decoded value from multicall
   * @param {Object} context - { userAddress, tokenService }
   */
  parseAndCacheResults(values, context) {
    const providers = this.getBestMarkets();

    // Distribute to providers (each handles its own pricing)
    for (const provider of providers) {
      provider.parseAndCacheResults(values, context);
    }

    // Cache flash loan liquidity results
    this.parseFlashLoanResults(values);
  }

  /**
   * Get cached flash loan liquidity for a token slot.
   * @param {string} tokenSlot - 'token0' or 'token1'
   * @returns {{ morpho: BigInt|undefined, balancer: BigInt|undefined }}
   */
  getFlashLoanLiquidity(tokenSlot) {
    const morphoKey = `flashLoan:${tokenSlot}:morpho`;
    const balancerKey = `flashLoan:${tokenSlot}:balancer`;
    const morphoEntry = this._flashLoanCache.get(morphoKey);
    const balancerEntry = this._flashLoanCache.get(balancerKey);
    return {
      morpho: morphoEntry.valid ? morphoEntry.value : undefined,
      balancer: balancerEntry.valid ? balancerEntry.value : undefined,
    };
  }

  /**
   * Get multicall specs for flash loan liquidity only.
   * Called by fetchPosition to batch flash loan liquidity checks with other specs.
   * Only returns specs if cache is empty (follows position caching pattern).
   * @returns {Array<Object>} Multicall specs for flash loan liquidity
   */
  getFlashLoanMulticallSpecs() {
    const specs = [];
    const flashLoanAddrs = FLASH_LOAN_ADDRESSES[this.chain];

    if (!flashLoanAddrs || !this.tokenService) {
      return specs;
    }

    const erc20BalanceOfAbi = ['function balanceOf(address) view returns (uint256)'];
    const token0Addr = this.tokenService.getAddress('token0');
    const token1Addr = this.tokenService.getAddress('token1');

    // Only add specs for uncached keys (same pattern as providers)
    if (flashLoanAddrs.morphoBlue) {
      if (!this._flashLoanCache.isValid('flashLoan:token0:morpho')) {
        specs.push({
          name: 'flashLoan:token0:morpho',
          target: token0Addr,
          abi: erc20BalanceOfAbi,
          method: 'balanceOf',
          args: [flashLoanAddrs.morphoBlue],
        });
      }
      if (!this._flashLoanCache.isValid('flashLoan:token1:morpho')) {
        specs.push({
          name: 'flashLoan:token1:morpho',
          target: token1Addr,
          abi: erc20BalanceOfAbi,
          method: 'balanceOf',
          args: [flashLoanAddrs.morphoBlue],
        });
      }
    }

    if (flashLoanAddrs.balancerVault) {
      if (!this._flashLoanCache.isValid('flashLoan:token0:balancer')) {
        specs.push({
          name: 'flashLoan:token0:balancer',
          target: token0Addr,
          abi: erc20BalanceOfAbi,
          method: 'balanceOf',
          args: [flashLoanAddrs.balancerVault],
        });
      }
      if (!this._flashLoanCache.isValid('flashLoan:token1:balancer')) {
        specs.push({
          name: 'flashLoan:token1:balancer',
          target: token1Addr,
          abi: erc20BalanceOfAbi,
          method: 'balanceOf',
          args: [flashLoanAddrs.balancerVault],
        });
      }
    }

    return specs;
  }

  /**
   * Parse flash loan liquidity results from multicall.
   * Called by fetchPosition after multicall completes.
   * @param {Object} values - Map of spec name -> decoded value from multicall
   */
  parseFlashLoanResults(values) {
    const keys = [
      'flashLoan:token0:morpho',
      'flashLoan:token1:morpho',
      'flashLoan:token0:balancer',
      'flashLoan:token1:balancer',
    ];
    for (const key of keys) {
      if (values[key] !== undefined) {
        this._flashLoanCache.set(key, values[key]);
      }
    }
  }

  /**
   * Build aggregated position from all provider caches.
   * This is the multicall version of readAggregatedPosition().
   * Each provider handles its own USD pricing (Aave from getReserveData, Morpho from oracle feeds).
   *
   * @param {Object} context - { userAddress, tokenService }
   * @returns {Object} Aggregated protocol position
   */
  readPosition(context) {
    const providers = this.getBestMarkets();

    // Use shared aggregation logic from utils.js
    const aggregated = buildAggregatedPosition(providers, context);

    // Update nonZeroMarketIds
    this._updateNonZeroMarketIds(providers, context);

    return aggregated;
  }

  /**
   * Invalidate all provider caches and pricing cache.
   * Called after successful transactions.
   */
  invalidateAllCaches() {
    // Invalidate pricing cache in TokenService
    if (this.tokenService) {
      this.tokenService.invalidateCache();
    }

    // Invalidate all provider caches
    for (const provider of Object.values(this.providerMap)) {
      provider.invalidateCache();
    }

    // Invalidate flash loan liquidity cache (vault balances change after tx)
    this._flashLoanCache.invalidateAll();
  }

  /**
   * Invalidate specific cache keys across all providers.
   * Called when multicall specs fail, so they can be retried.
   * @param {string[]} keys - Cache keys to invalidate
   */
  invalidateKeys(keys) {
    // Delegate to providers
    for (const provider of Object.values(this.providerMap)) {
      if (provider.cache) {
        for (const key of keys) {
          provider.cache.invalidate(key);
        }
      }
    }
  }

  async supplyCollateral(market, params) {
    const key = market || "token0";
    const providerId = this.bestMarkets?.bestBorrow?.[key]?.id;
    if (!providerId) throw new Error("[Lending Provider] No active lending market set for supplyCollateral");
    const provider = this.providerMap[providerId];
    return provider.supplyCollateral(params);
  }

  async supply(market, params) {
    const key = market || "token0";
    const providerId = this.bestMarkets?.bestEarning?.[key]?.id;
    if (!providerId) throw new Error("[Lending Provider] No active earning market set for supply");
    const provider = this.providerMap[providerId];
    return provider.supply(params);
  }

  async withdraw(market, params) {
    const key = market || "token0";
    const providerId = this.bestMarkets?.bestEarning?.[key]?.id;
    if (!providerId) throw new Error("[Lending Provider] No active earning market set for withdraw");
    const provider = this.providerMap[providerId];
    return provider.withdraw(params);
  }

  async withdrawCollateral(market, params) {
    const key = market || "token0";
    const providerId = this.bestMarkets?.bestBorrow?.[key]?.id;
    if (!providerId) throw new Error("[Lending Provider] No active lending market set for withdrawCollateral");
    const provider = this.providerMap[providerId];
    return provider.withdrawCollateral(params);
  }

  async borrow(market, params) {
    const key = market || "token0";
    const providerId = this.bestMarkets?.bestBorrow?.[key]?.id;
    if (!providerId) throw new Error("[Lending Provider] No active lending market set for borrow");
    const provider = this.providerMap[providerId];
    if (!provider) throw new Error(`[Lending Provider] Provider not found for borrow: ${providerId}`);
    return provider.borrow(params);
  }

  async repay(market, params) {
    const key = market || "token0";
    const providerId = this.bestMarkets?.bestBorrow?.[key]?.id;
    if (!providerId) throw new Error("[Lending Provider] No active lending market set for repay");
    const provider = this.providerMap[providerId];
    if (!provider) throw new Error(`[Lending Provider] Provider not found for repay: ${providerId}`);
    return provider.repay(params);
  }

  /**
   * Get the position data and trading LTV for the selected lending provider for a specific market.
   * This should be used for leverage/deleverage operations instead of the aggregated position data.
   * @param {string} [market] - Token key ('token0' or 'token1')
   * @param {Object} [context] - Context with userAddress
   */
  readLendingPosition(market, context) {
    const key = market || "token0";
    const bestMarket = this.bestMarkets?.bestBorrow?.[key];
    if (!bestMarket) {
      console.warn(`[Lending Provider] No active lending market set for ${key} — direction unavailable`);
      return null;
    }

    const provider = this.providerMap[bestMarket.id];
    if (!provider) throw new Error(`[Lending Provider] Provider not found: ${bestMarket.id}`);

    // Include tokenService in context for providers that need it (e.g., MorphoLendingProvider)
    const ctx = {
      userAddress: provider._lastUserAddress,
      tokenService: this.tokenService,
      ...context,
    };
    if (!provider.hasCachedPosition(ctx)) {
      throw new Error(`[Lending Provider] Provider position not cached for: ${bestMarket.id}`);
    }

    const position = provider.readPosition();

    if (!position.relativeOraclePrice) {
      const loanSlot = key;
      const collateralSlot = key === 'token0' ? 'token1' : 'token0';
      const collRaw = position[collateralSlot]?.rawPriceBigInt;
      const debtRaw = position[loanSlot]?.rawPriceBigInt;
      if (collRaw && debtRaw) {
        const collBI = BigInt(collRaw);
        const debtBI = BigInt(debtRaw);
        if (debtBI > 0n) {
          position.relativeOraclePrice = {
            price: ((collBI * (10n ** 36n)) / debtBI).toString(),
            collateralSlot,
            loanSlot,
          };
        }
      }
    }

    return {
      position,
      tradingLtv: bestMarket.tradingLtv,
      targetLtv: bestMarket.targetLtv,
      providerId: bestMarket.id,
    };
  }

  /**
   * Get the position data for the selected earning provider for a specific market.
   * This should be used for supply/withdraw operations instead of the aggregated position data.
   * @param {string} [market] - Token key ('token0' or 'token1')
   * @param {Object} [context] - Context with userAddress
   */
  readEarningPosition(market, context) {
    const key = market || "token0";
    const bestMarket = this.bestMarkets?.bestEarning?.[key];
    if (!bestMarket) throw new Error(`[Earning Provider] No active earning market set for ${key}`);

    const provider = this.providerMap[bestMarket.id];
    if (!provider) throw new Error(`[Earning Provider] Provider not found: ${bestMarket.id}`);

    // Include tokenService in context for providers that need it
    const ctx = {
      userAddress: provider._lastUserAddress,
      tokenService: this.tokenService,
      ...context,
    };
    if (!provider.hasCachedPosition(ctx)) {
      throw new Error(`[Earning Provider] Provider position not cached for: ${bestMarket.id}`);
    }

    return {
      position: provider.readPosition(),
      providerId: bestMarket.id,
    };
  }

  /**
   * Select which market to unwind from based on ease of withdrawal.
   * Priority:
   * 1. Morpho earning positions (easiest - no debt)
   * 2. Morpho lending positions with lowest leverage (highest safety margin)
   * 3. Error if only Aave markets (shouldn't happen - Aave is singleton per chain)
   *
   * Leverage = (collateral_usd + wallet_usd_for_collateral_token) / debt_usd
   *
   * @param {Object} walletPosition - Wallet balances {token0: {wallet}, token1: {wallet}}
   * @param {Object} [context] - Context with userAddress
   * @returns {{marketId: string, token: string, marketType: string}} - Market to unwind
   * @throws {Error} - If unable to determine market to unwind
   */
  selectMarketToUnwind(walletPosition, context) {
    if (this.nonZeroMarketIds.length === 0) {
      throw new Error('[Multi-Market Unwind] No non-zero markets found');
    }

    const earningMarkets = [];
    const lendingMarkets = [];
    const bothMarkets = [];

    // Categorize markets by marketType
    for (const marketId of this.nonZeroMarketIds) {
      const provider = this.providerMap[marketId];
      if (!provider) {
        throw new Error(`[Multi-Market Unwind] Provider not found for market ${marketId}`);
      }

      if (provider.marketType === 'earning') {
        // For earning markets, determine token from assetSlot (MorphoEarningProvider)
        const token = provider.assetSlot || 'token0';
        earningMarkets.push({ marketId, provider, token });
      } else if (provider.marketType === 'lending') {
        // For lending markets (Morpho), determine token from collateralSlot
        const token = provider.collateralSlot;
        if (!token) {
          throw new Error(`[Multi-Market Unwind] Lending provider ${marketId} missing collateralSlot`);
        }
        lendingMarkets.push({ marketId, provider, token });
      } else if (provider.marketType === 'both') {
        // Aave - supports both
        bothMarkets.push({ marketId, provider });
      } else {
        throw new Error(`[Multi-Market Unwind] Unknown marketType ${provider.marketType} for provider ${marketId}`);
      }
    }

    // Priority 1: Unwind earning positions first (no debt, easiest)
    if (earningMarkets.length > 0) {
      const { marketId, token } = earningMarkets[0];
      console.log(`[Multi-Market Unwind] Priority 1: Earning ${token} in market ${marketId}`);
      return { marketId, token, marketType: 'earning' };
    }

    // Priority 2: Unwind lending positions (pick lowest leverage = safest)
    if (lendingMarkets.length > 0) {
      let lowestLeverageMarket = null;
      let lowestLeverage = Infinity;

      for (const { marketId, provider, token } of lendingMarkets) {
        // Include tokenService in context for providers that need it
        const ctx = {
          userAddress: provider._lastUserAddress,
          tokenService: this.tokenService,
          ...context,
        };
        let position;
        try {
          position = provider.readPosition();
        } catch {
          throw new Error(`[Multi-Market Unwind] Missing cached position for market ${marketId}`);
        }

        const collateralSlot = token; // Already determined from provider.collateralSlot
        const loanSlot = collateralSlot === 'token0' ? 'token1' : 'token0';

        const collateralPos = position[collateralSlot];
        const loanPos = position[loanSlot];

        if (!collateralPos || !loanPos) {
          throw new Error(`[Multi-Market Unwind] Missing position data for market ${marketId}`);
        }

        // Get collateral and debt in USD
        const collateralUsd = Number(collateralPos.usdNet || 0);
        const debtUsd = Math.abs(Number(loanPos.usdNet || 0)); // Debt is typically negative in usdNet

        // Add wallet balance of collateral token to collateral side
        const walletBalance = Number(walletPosition[collateralSlot]?.wallet || 0);
        const collateralUsdPrice = Number(collateralPos.usdPrice || 0);
        const walletUsd = walletBalance * collateralUsdPrice;

        const totalCollateralUsd = collateralUsd + walletUsd;

        // Calculate leverage
        if (debtUsd === 0) {
          // No debt - this is like a supply position, very safe
          console.log(`[Multi-Market Unwind] Market ${marketId} (${collateralSlot} collateral): no debt, selecting immediately`);
          return { marketId, token: collateralSlot, marketType: 'lending' };
        }

        const leverage = totalCollateralUsd / debtUsd;

        console.log(`[Multi-Market Unwind] Market ${marketId} (${collateralSlot} collateral): collateral=${totalCollateralUsd.toFixed(2)} USD, debt=${debtUsd.toFixed(2)} USD, leverage=${leverage.toFixed(2)}`);

        if (leverage < lowestLeverage) {
          lowestLeverage = leverage;
          lowestLeverageMarket = { marketId, token: collateralSlot, leverage };
        }
      }

      if (!lowestLeverageMarket) {
        throw new Error('[Multi-Market Unwind] No valid lending market found to unwind');
      }

      console.log(`[Multi-Market Unwind] Priority 2: Lending ${lowestLeverageMarket.token} in market ${lowestLeverageMarket.marketId} (leverage: ${lowestLeverageMarket.leverage.toFixed(2)})`);
      return { marketId: lowestLeverageMarket.marketId, token: lowestLeverageMarket.token, marketType: 'lending' };
    }

    // Priority 3: If we only have 'both' markets (Aave), this is an error
    if (bothMarkets.length > 0) {
      throw new Error(`[Multi-Market Unwind] Only 'both' type markets found in multi-market scenario - this should not happen (Aave is singleton per chain). Markets: ${bothMarkets.map(m => m.marketId).join(', ')}`);
    }

    // Should never reach here - all cases should be handled above
    throw new Error('[Multi-Market Unwind] Unable to determine market to unwind - no valid markets found');
  }
}
