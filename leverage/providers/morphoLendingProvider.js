import { ethers } from "ethers";
import { MarketParams } from "@morpho-org/blue-sdk";
import { chainId as chainIds } from "../../config/chains.js";
import { chainlinkEthUsdFeed, chainlinkAssetFeeds } from "../../config/addresses.js";
import { Position, MarketRole } from "../../services/constants.js";
import {
  loadMorphoPools,
  morphoSupplyCollateral,
  morphoWithdrawCollateral,
  morphoBorrow,
  morphoRepay,
  createMorphoBlueContract,
} from "../morpho.js";
import { calculateTargetLtv } from "../utils.js";
import {
  BaseProvider,
  LendingBehavior,
  applyMixins,
  logProviderTokenPosition,
  createProviderId,
} from "./base.js";
import { isBlacklisted } from "../../config/blacklist.js";

// Minimal ABIs for multicall
const MORPHO_BLUE_ABI = [
  'function position(bytes32 id, address user) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)',
  'function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)',
];
const MORPHO_ORACLE_ABI = [
  'function price() view returns (uint256)',
];

// MorphoChainlinkOracleV2 feed reading ABI
const MORPHO_ORACLE_FEEDS_ABI = [
  'function BASE_FEED_1() view returns (address)',
  'function BASE_FEED_2() view returns (address)',
  'function QUOTE_FEED_1() view returns (address)',
  'function QUOTE_FEED_2() view returns (address)',
];

// Chainlink Aggregator ABI for price fetching
const CHAINLINK_ABI = [
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
  'function decimals() view returns (uint8)',
];

export class MorphoLendingProvider extends BaseProvider {
  constructor({
    id,
    chain,
    chainNumericId,
    market,
    collateralSlot,
    morphoContract,
    tradingLtv,
    targetLtv,
    marketRole,
    oracleFeeds,  // { baseFeed1, baseFeed2, quoteFeed1, quoteFeed2, decimals }
    denominationFeed,   // { address, decimals } - Chainlink USD feed for the loan token's denomination
    decimals,     // { token0: number, token1: number }
  }) {
    super({
      id,
      protocol: "morpho",
      chain,
      marketType: "lending",
      marketRoles: marketRole ? [marketRole] : [],
    });

    this.tokenTradingLTV = tradingLtv; // one-sided in Morpho
    this.tokenTargetLTV = targetLtv; // one-sided in Morpho

    // Store token decimals for position formatting (immutable after construction)
    this.decimals = Object.freeze({
      token0: decimals?.token0 ?? 18,
      token1: decimals?.token1 ?? 18,
    });
    this.marketUniqueKey = market.id;
    this.marketParams = market.marketParams;
    this.collateralSymbol = market.collateralSymbol;
    this.loanSymbol = market.loanSymbol;
    this.collateralAddress = market.collateralAddress;
    this.loanAddress = market.loanAddress;
    this.direction = `${collateralSlot}->${collateralSlot === "token0" ? "token1" : "token0"}`;
    this.chainNumericId = chainNumericId;
    this.collateralSlot = collateralSlot;
    this.loanSlot = collateralSlot === "token0" ? "token1" : "token0";
    this.morphoContract = morphoContract;
    this.morphoContractAddress = morphoContract.target || morphoContract.address;
    this.oracleAddress = market.marketParams.oracle;

    // Oracle feed addresses for dynamic USD pricing
    // These are the underlying Chainlink feeds from MorphoChainlinkOracleV2
    // BASE feeds are for collateral, QUOTE feeds are for loan
    // If address is zero, the feed returns 1 (no effect on multiplication)
    this.oracleFeeds = oracleFeeds || null;

    // Denomination feed: Chainlink USD feed for the loan token's base asset
    // Required because Morpho oracle feeds return relative prices (e.g., wstETH/ETH, LBTC/BTC)
    // ETH markets use ETH/USD, BTC markets use BTC/USD, USD markets use null (already in USD)
    this.denominationFeed = denominationFeed || null;

    this.marketMetrics = {
      totalSupplyAssets: BigInt(market.totalSupplyAssets),
      totalBorrowAssets: BigInt(market.totalBorrowAssets),
      collateralDecimals: Number(market.collateralDecimals),
      loanDecimals: Number(market.loanDecimals),
    };
    // Store full market data for display purposes (REPL markets command)
    this.marketData = {
      lltv: market.lltv, // percentage string e.g. "86.0"
      borrowApy: market.borrowApy, // decimal string e.g. "0.05"
      supplyApy: market.supplyApy,
      collateralPriceUsd: market.collateralPriceUsd,
      loanPriceUsd: market.loanPriceUsd,
      totalSupplyAssets: market.totalSupplyAssets,
      totalBorrowAssets: market.totalBorrowAssets,
    };

    // Compute marketId synchronously (static import of MarketParams)
    this._marketId = new MarketParams({
      loanToken: this.marketParams.loanToken,
      collateralToken: this.marketParams.collateralToken,
      oracle: this.marketParams.oracle,
      irm: this.marketParams.irm,
      lltv: BigInt(this.marketParams.lltv),
    }).id;
  }

  // ========== Multicall Support ==========

  /**
   * Get cache keys.
   * No userAddress needed since this is a single-user system (signing wallet only).
   * @private
   */
  _cacheKeys() {
    return {
      position: `${this.id}:position`,
      market: `${this.id}:market`,
      price: `${this.id}:price`,
      // Oracle feed prices (for USD calculation)
      // Decimals are stored in this.oracleFeeds.decimals (immutable, read once at startup)
      baseFeed1Price: `${this.id}:baseFeed1Price`,
      baseFeed2Price: `${this.id}:baseFeed2Price`,
      quoteFeed1Price: `${this.id}:quoteFeed1Price`,
      quoteFeed2Price: `${this.id}:quoteFeed2Price`,
      // Denomination USD price (ETH/USD, BTC/USD, etc.) for converting relative prices to actual USD
      denominationPrice: `${this.id}:denominationPrice`,
    };
  }

  /**
   * Get multicall specs for Morpho Lending position data.
   * Returns specs only for data that isn't cached.
   * Includes oracle feed prices for USD calculation.
   * @param {Object} context - { userAddress } for position query args
   */
  getMulticallSpecs({ userAddress }) {
    const specs = [];
    const keys = this._cacheKeys();
    const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

    if (!this.cache.isValid(keys.position)) {
      specs.push({
        name: keys.position,
        target: this.morphoContractAddress,
        abi: MORPHO_BLUE_ABI,
        method: 'position',
        args: [this._marketId, userAddress],
      });
    }

    if (!this.cache.isValid(keys.market)) {
      specs.push({
        name: keys.market,
        target: this.morphoContractAddress,
        abi: MORPHO_BLUE_ABI,
        method: 'market',
        args: [this._marketId],
      });
    }

    if (!this.cache.isValid(keys.price)) {
      specs.push({
        name: keys.price,
        target: this.oracleAddress,
        abi: MORPHO_ORACLE_ABI,
        method: 'price',
        args: [],
      });
    }

    // Add oracle feed price specs for USD calculation
    // Only add if we have feed addresses and they're not zero (zero means price = 1)
    // Decimals are read once at startup and stored in this.oracleFeeds.decimals
    if (this.oracleFeeds) {
      const feedSpecs = [
        { feed: this.oracleFeeds.baseFeed1, priceKey: keys.baseFeed1Price },
        { feed: this.oracleFeeds.baseFeed2, priceKey: keys.baseFeed2Price },
        { feed: this.oracleFeeds.quoteFeed1, priceKey: keys.quoteFeed1Price },
        { feed: this.oracleFeeds.quoteFeed2, priceKey: keys.quoteFeed2Price },
      ];

      for (const { feed, priceKey } of feedSpecs) {
        if (feed && feed !== ZERO_ADDRESS && !this.cache.isValid(priceKey)) {
          specs.push({
            name: priceKey,
            target: feed,
            abi: CHAINLINK_ABI,
            method: 'latestRoundData',
            args: [],
          });
        }
      }
    }

    // Add denomination feed spec for converting relative prices to actual USD
    if (this.denominationFeed?.address && !this.cache.isValid(keys.denominationPrice)) {
      specs.push({
        name: keys.denominationPrice,
        target: this.denominationFeed.address,
        abi: CHAINLINK_ABI,
        method: 'latestRoundData',
        args: [],
      });
    }

    return specs;
  }

  /**
   * Parse multicall results and populate cache.
   * @param {Object} values - Map of spec name -> decoded value from multicall
   * @param {Object} [context] - Context (userAddress stored for reference)
   */
  parseAndCacheResults(values, context) {
    const keys = this._cacheKeys();
    if (context?.userAddress) {
      this._lastUserAddress = context.userAddress;
    }

    if (values[keys.position] !== undefined) {
      this.cache.set(keys.position, values[keys.position]);
    }
    if (values[keys.market] !== undefined) {
      this.cache.set(keys.market, values[keys.market]);
    }
    if (values[keys.price] !== undefined) {
      this.cache.set(keys.price, values[keys.price]);
    }
    // Cache oracle feed prices (decimals are stored in this.oracleFeeds.decimals at startup)
    const feedPriceKeys = [keys.baseFeed1Price, keys.baseFeed2Price, keys.quoteFeed1Price, keys.quoteFeed2Price];
    for (const priceKey of feedPriceKeys) {
      if (values[priceKey] !== undefined) {
        this.cache.set(priceKey, values[priceKey]);
      }
    }

    // Cache denomination USD price
    if (values[keys.denominationPrice] !== undefined) {
      this.cache.set(keys.denominationPrice, values[keys.denominationPrice]);
    }
  }

  /**
   * Compute oracle prices from cached feed data.
   * Multiplies feed prices together to form price chains, then converts to USD via ETH/USD feed.
   * Example: wstETH/ETH × ETH/USD = wstETH/USD
   * @private
   * @returns {{ collateralPriceUsd: number, loanPriceUsd: number } | null}
   */
  _computeOraclePricesFromFeeds() {
    if (!this.oracleFeeds || !this.oracleFeeds.decimals) {
      return null;
    }

    const keys = this._cacheKeys();
    const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
    const { decimals } = this.oracleFeeds;

    // Helper to extract price from Chainlink latestRoundData result
    // Returns 1 if feed is zero address (per Morpho's logic)
    const getFeedPrice = (feedAddress, priceKey, feedDecimals) => {
      if (!feedAddress || feedAddress === ZERO_ADDRESS) {
        return 1; // Zero address means price = 1
      }
      const priceEntry = this.cache.get(priceKey);
      if (!priceEntry.valid) {
        return null; // Missing data
      }
      // latestRoundData returns (roundId, answer, startedAt, updatedAt, answeredInRound)
      const answer = BigInt(priceEntry.value.answer ?? priceEntry.value[1] ?? 0);
      return Number(answer) / Math.pow(10, feedDecimals);
    };

    // Compute collateral relative price (BASE feeds) - e.g., wstETH/ETH
    const baseFeed1Price = getFeedPrice(this.oracleFeeds.baseFeed1, keys.baseFeed1Price, decimals.baseFeed1);
    const baseFeed2Price = getFeedPrice(this.oracleFeeds.baseFeed2, keys.baseFeed2Price, decimals.baseFeed2);

    // Compute loan relative price (QUOTE feeds) - typically 1 for ETH-denominated markets
    const quoteFeed1Price = getFeedPrice(this.oracleFeeds.quoteFeed1, keys.quoteFeed1Price, decimals.quoteFeed1);
    const quoteFeed2Price = getFeedPrice(this.oracleFeeds.quoteFeed2, keys.quoteFeed2Price, decimals.quoteFeed2);

    // Check for missing data
    if (baseFeed1Price === null || baseFeed2Price === null ||
        quoteFeed1Price === null || quoteFeed2Price === null) {
      return null;
    }

    // Get denomination USD price (ETH/USD for ETH markets, BTC/USD for BTC markets, etc.)
    let denomUsdPrice = 1; // Default to 1 if no denomination feed (stablecoin markets, or fallback)
    if (this.denominationFeed?.address) {
      const denomEntry = this.cache.get(keys.denominationPrice);
      if (!denomEntry.valid) {
        return null; // Denomination price required but not cached
      }
      const denomAnswer = BigInt(denomEntry.value.answer ?? denomEntry.value[1] ?? 0);
      const denomDecimals = this.denominationFeed.decimals ?? 8; // Chainlink USD feeds are 8 decimals
      denomUsdPrice = Number(denomAnswer) / Math.pow(10, denomDecimals);
    }

    // Compute actual USD prices by chaining with denomination feed
    // ETH market: collateralPriceUsd = (wstETH/ETH) × 1 × ETH/USD = wstETH/USD
    // BTC market: collateralPriceUsd = (LBTC/BTC) × 1 × BTC/USD = LBTC/USD
    const collateralPriceUsd = baseFeed1Price * baseFeed2Price * denomUsdPrice;
    const loanPriceUsd = quoteFeed1Price * quoteFeed2Price * denomUsdPrice;

    return { collateralPriceUsd, loanPriceUsd };
  }

  /**
   * Build position object from cached data.
   * Uses stored decimals from construction (no parameters needed).
   * USD prices computed from oracle feeds.
   */
  readPosition() {
    const keys = this._cacheKeys();

    const positionEntry = this.cache.get(keys.position);
    const marketEntry = this.cache.get(keys.market);
    const priceEntry = this.cache.get(keys.price);

    if (!positionEntry.valid || !marketEntry.valid || !priceEntry.valid) {
      throw new Error(`[MorphoLendingProvider ${this.id}] Cannot build position: cache incomplete`);
    }

    // Compute USD prices from oracle feeds (chained with ETH/USD)
    let finalPrices = null;
    const feedPrices = this._computeOraclePricesFromFeeds();
    if (feedPrices) {
      // Map collateral/loan USD prices to token0/token1
      finalPrices = {
        token0Usd: this.collateralSlot === 'token0' ? feedPrices.collateralPriceUsd.toString() : feedPrices.loanPriceUsd.toString(),
        token1Usd: this.collateralSlot === 'token1' ? feedPrices.collateralPriceUsd.toString() : feedPrices.loanPriceUsd.toString(),
      };
    }

    return this._buildPositionFromRawData(
      positionEntry.value,
      marketEntry.value,
      priceEntry.value,
      finalPrices
    );
  }

  /**
   * Check if provider has valid cached data.
   * @param {Object} [context] - Context (userAddress no longer needed for cache keys)
   */
  hasCachedPosition(context) {
    const keys = this._cacheKeys();
    return this.cache.isValid(keys.position) &&
           this.cache.isValid(keys.market) &&
           this.cache.isValid(keys.price);
  }

  /**
   * Build position from raw contract data.
   * Used by readPosition to transform raw multicall results.
   * Uses stored decimals from construction (no tokenService needed).
   * @private
   * @param {Object} positionData - Raw position data from contract
   * @param {Object} marketData - Raw market data from contract
   * @param {string|BigInt} oraclePrice - Morpho oracle price
   * @param {Object} [prices] - Optional USD prices { token0Usd, token1Usd }
   */
  _buildPositionFromRawData(positionData, marketData, oraclePrice, prices) {
    // Extract values (handle both tuple and object formats)
    const collateralWei = BigInt(positionData.collateral ?? positionData[2] ?? 0);
    const borrowShares = BigInt(positionData.borrowShares ?? positionData[1] ?? 0);
    const totalBorrowAssets = BigInt(marketData.totalBorrowAssets ?? marketData[2] ?? 0);
    const totalBorrowShares = BigInt(marketData.totalBorrowShares ?? marketData[3] ?? 0);

    // Convert borrow shares to assets
    let borrowAssetsWei = 0n;
    if (totalBorrowShares > 0n && borrowShares > 0n) {
      borrowAssetsWei = (borrowShares * totalBorrowAssets) / totalBorrowShares;
    }

    const loanSlot = this.collateralSlot === "token0" ? "token1" : "token0";
    const collateralDecimals = this.decimals[this.collateralSlot];
    const loanDecimals = this.decimals[loanSlot];

    const collateralAmount = ethers.formatUnits(collateralWei, collateralDecimals);
    const debtAmount = ethers.formatUnits(borrowAssetsWei, loanDecimals);

    // Morpho oracle price for ratio-based calculations
    const oraclePriceScaled = BigInt(oraclePrice);

    const token0Collateral = this.collateralSlot === "token0" ? collateralAmount : "0";
    const token0Debt = loanSlot === "token0" ? debtAmount : "0";
    const token1Collateral = this.collateralSlot === "token1" ? collateralAmount : "0";
    const token1Debt = loanSlot === "token1" ? debtAmount : "0";

    // Use provided USD prices from Chainlink, or default to "0"
    const token0Usd = prices?.token0Usd || "0";
    const token1Usd = prices?.token1Usd || "0";

    const token0Net = Number(token0Collateral) - Number(token0Debt);
    const token1Net = Number(token1Collateral) - Number(token1Debt);
    const token0UsdNet = token0Net * Number(token0Usd);
    const token1UsdNet = token1Net * Number(token1Usd);

    // Morpho oracle price metadata for ratio-based leverage calculations
    // oraclePrice: price of 1 collateral token in loan token terms, scaled by 1e36
    // Example: If wstETH/WETH oracle returns 1.15e36, then 1 wstETH = 1.15 WETH
    // This is the SAME price Morpho uses for liquidation calculations
    // Raw wei values for contract calls (avoid Number precision loss)
    const token0CollateralWei = this.collateralSlot === "token0" ? collateralWei.toString() : "0";
    const token0DebtWei = loanSlot === "token0" ? borrowAssetsWei.toString() : "0";
    const token1CollateralWei = this.collateralSlot === "token1" ? collateralWei.toString() : "0";
    const token1DebtWei = loanSlot === "token1" ? borrowAssetsWei.toString() : "0";

    return {
      token0: {
        usdPrice: token0Usd,
        collateral: token0Collateral,
        debt: token0Debt,
        asset: "0",
        net: token0Net.toString(),
        usdNet: token0UsdNet.toString(),
        // Raw wei for contract calls (no precision loss)
        collateralWei: token0CollateralWei,
        debtWei: token0DebtWei,
        assetWei: "0",
      },
      token1: {
        usdPrice: token1Usd,
        collateral: token1Collateral,
        debt: token1Debt,
        asset: "0",
        net: token1Net.toString(),
        usdNet: token1UsdNet.toString(),
        // Raw wei for contract calls (no precision loss)
        collateralWei: token1CollateralWei,
        debtWei: token1DebtWei,
        assetWei: "0",
      },
      // Morpho oracle data for ratio-based leverage calculations
      morphoOracle: {
        price: oraclePriceScaled.toString(),      // Collateral price in loan token terms (scaled by 1e36)
        priceScale: "1000000000000000000000000000000000000", // 1e36
        collateralSlot: this.collateralSlot,      // Which token slot is collateral
        loanSlot: loanSlot,                        // Which token slot is loan
      },
      relativeOraclePrice: {
        price: oraclePriceScaled.toString(),
        collateralSlot: this.collateralSlot,
        loanSlot: loanSlot,
      },
      // Borrow shares for Morpho repayment (required for max repay)
      borrowShares: borrowShares.toString(),
    };
  }

  calculateTotalLiquidity(tokenKey, tokenUsdPrice) {
    // tokenKey is the borrow token - check if this market supports borrowing it
    const loanSlot = this.collateralSlot === 'token0' ? 'token1' : 'token0';
    if (loanSlot !== tokenKey) return null; // Morpho market is one way
    const supply = Number(
      ethers.formatUnits(this.marketMetrics.totalSupplyAssets, this.marketMetrics.loanDecimals)
    );
    const borrow = Number(
      ethers.formatUnits(this.marketMetrics.totalBorrowAssets, this.marketMetrics.loanDecimals)
    );
    // For liquidity to target (before interest rate kink), use:
    // const targetUtilization = 0.9;
    // const available = supply * targetUtilization - borrow;
    const available = supply - borrow;
    const price = Number(tokenUsdPrice);
    return available * price;
  }

  getTargetLtv(tokenKey) {
    // tokenKey is the collateral token for lending market selection
    if (this.collateralSlot !== tokenKey) {
      throw new Error("Morpho target LTV requested for unsupported collateral direction");
    }
    return Number(this.tokenTargetLTV);
  }

  getTradingLtv(tokenKey) {
    // tokenKey is the collateral token for lending market selection
    if (this.collateralSlot !== tokenKey) {
      throw new Error("Morpho trading LTV requested for unsupported collateral direction");
    }
    return Number(this.tokenTradingLTV);
  }

  async supplyCollateral({ tokenContract, amount, assetDecimals, priceUsd, tokenSymbol, approve }) {
    if (!tokenContract) {
      throw new Error('[MorphoLendingProvider.supplyCollateral] tokenContract is required');
    }

    return morphoSupplyCollateral({
      signingMorphoBlue: this.morphoContract,
      signingSupplyTokenContract: tokenContract,
      marketParams: this.marketParams,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      approve,
    });
  }

  async withdrawCollateral({ tokenContract, amount, assetDecimals, priceUsd, tokenSymbol, receiver }) {
    return morphoWithdrawCollateral({
      signingMorphoBlue: this.morphoContract,
      marketParams: this.marketParams,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      onBehalfOf: receiver,
      receiver,
    });
  }

  async borrow({ tokenContract, amount, assetDecimals, priceUsd, tokenSymbol, onBehalfOf, receiver }) {
    // tokenContract not used by Morpho but accepted for common interface
    return morphoBorrow({
      signingMorphoBlue: this.morphoContract,
      marketParams: this.marketParams,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      onBehalfOf,
      receiver: receiver || onBehalfOf,
    });
  }

  async repay({ tokenContract, amount, assetDecimals, priceUsd, tokenSymbol, onBehalfOf, approve }) {
    if (!tokenContract) {
      throw new Error('[MorphoLendingProvider.repay] tokenContract is required');
    }

    return morphoRepay({
      signingMorphoBlue: this.morphoContract,
      signingRepayTokenContract: tokenContract,
      marketParams: this.marketParams,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      approve,
      onBehalfOf,
      chain: this.chain,
    });
  }

  /**
   * Determine position state for this Morpho lending provider.
   * Morpho lending can only be TOKEN[01](_FULLY_LEVERAGED) or NEUTRAL.
   * @param {number} token0TargetLTV - Target LTV for token0 leverage
   * @param {number} token1TargetLTV - Target LTV for token1 leverage
   * @returns {string} Position enum value
   */
  determinePosition(token0TargetLTV = 0, token1TargetLTV = 0) {
    let pos;
    try {
      pos = this.readPosition();
    } catch {
      return Position.NEUTRAL;
    }
    if (!pos) return Position.NEUTRAL;

    const isToken0Lending = this.hasRole(MarketRole.TOKEN1_BORROW);
    const isToken1Lending = this.hasRole(MarketRole.TOKEN0_BORROW);

    // Get collateral and debt based on role
    // TOKEN1_BORROW: token0 is collateral, token1 is debt
    // TOKEN0_BORROW: token1 is collateral, token0 is debt
    const collateralSlot = isToken0Lending ? 'token0' : 'token1';
    const debtSlot = isToken0Lending ? 'token1' : 'token0';

    const collateral = Number(pos[collateralSlot]?.collateral ?? 0);
    const debt = Number(pos[debtSlot]?.debt ?? 0);

    // No position if no collateral
    if (collateral === 0) return Position.NEUTRAL;

    // Calculate current LTV
    const collateralUsd = collateral * Number(pos[collateralSlot]?.usdPrice ?? 0);
    const debtUsd = debt * Number(pos[debtSlot]?.usdPrice ?? 0);

    // Determine if fully leveraged (at or above target LTV)
    // Use the target LTV for the DEBT token (what we're borrowing)
    // isToken0Lending = token0 collateral, borrowing token1 -> use token1TargetLTV
    // isToken1Lending = token1 collateral, borrowing token0 -> use token0TargetLTV
    const targetLTV = isToken0Lending ? token1TargetLTV : token0TargetLTV;
    const currentLTV = collateralUsd > 0 ? debtUsd / collateralUsd : 0;
    const isFullyLeveraged = targetLTV > 0 && currentLTV >= targetLTV;

    if (isToken0Lending) {
      return isFullyLeveraged ? Position.TOKEN0_FULLY_LEVERAGED : Position.TOKEN0;
    } else if (isToken1Lending) {
      return isFullyLeveraged ? Position.TOKEN1_FULLY_LEVERAGED : Position.TOKEN1;
    }

    return Position.NEUTRAL;
  }
}

// Apply mixin to MorphoLendingProvider
applyMixins(MorphoLendingProvider, [LendingBehavior]);

/**
 * Read oracle feed addresses and decimals from MorphoChainlinkOracleV2 contract.
 * These are the underlying Chainlink feeds used to compute the price ratio.
 * Decimals are immutable and only need to be read once at startup.
 * @param {string} oracleAddress - Oracle contract address
 * @param {Object} provider - Ethers provider
 * @returns {Promise<Object>} { baseFeed1, baseFeed2, quoteFeed1, quoteFeed2, decimals: { baseFeed1, baseFeed2, quoteFeed1, quoteFeed2 } }
 */
async function readOracleFeedAddresses(oracleAddress, provider) {
  const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

  try {
    const oracleContract = new ethers.Contract(oracleAddress, MORPHO_ORACLE_FEEDS_ABI, provider);

    const [baseFeed1, baseFeed2, quoteFeed1, quoteFeed2] = await Promise.all([
      oracleContract.BASE_FEED_1(),
      oracleContract.BASE_FEED_2(),
      oracleContract.QUOTE_FEED_1(),
      oracleContract.QUOTE_FEED_2(),
    ]);

    console.log(`[Morpho] Oracle ${oracleAddress} feeds: BASE_FEED_1=${baseFeed1}, BASE_FEED_2=${baseFeed2}, QUOTE_FEED_1=${quoteFeed1}, QUOTE_FEED_2=${quoteFeed2}`);

    // Fetch decimals via RPC for all non-zero feeds (called once at startup)
    const isZero = (addr) => !addr || addr === ZERO_ADDRESS;

    const fetchDecimals = async (feedAddr) => {
      if (isZero(feedAddr)) return 0;
      const contract = new ethers.Contract(feedAddr, CHAINLINK_ABI, provider);
      return Number(await contract.decimals());
    };

    // Fetch all decimals in parallel
    const [baseFeed1Decimals, baseFeed2Decimals, quoteFeed1Decimals, quoteFeed2Decimals] = await Promise.all([
      fetchDecimals(baseFeed1),
      fetchDecimals(baseFeed2),
      fetchDecimals(quoteFeed1),
      fetchDecimals(quoteFeed2),
    ]);

    console.log(`[Morpho] Oracle ${oracleAddress} decimals: baseFeed1=${baseFeed1Decimals}, baseFeed2=${baseFeed2Decimals}, quoteFeed1=${quoteFeed1Decimals}, quoteFeed2=${quoteFeed2Decimals}`);

    return {
      baseFeed1,
      baseFeed2,
      quoteFeed1,
      quoteFeed2,
      decimals: {
        baseFeed1: baseFeed1Decimals,
        baseFeed2: baseFeed2Decimals,
        quoteFeed1: quoteFeed1Decimals,
        quoteFeed2: quoteFeed2Decimals,
      },
    };
  } catch (err) {
    // Oracle may not be MorphoChainlinkOracleV2 or may not expose these methods
    console.warn(`[Morpho] Failed to read oracle feeds from ${oracleAddress}: ${err.message}`);
    return null;
  }
}

export async function createMorphoLendingProvider({
  chain,
  chainNumericId,
  selectedMarket,
  collateralSlot,
  morphoContract,
  safetyMarginPercent,
  targetNumTrades,
  marketRole,
  decimals,  // { token0: number, token1: number }
}) {
  const loanSlot = collateralSlot === "token0" ? "token1" : "token0";
  const directionLabel = `${collateralSlot}->${loanSlot}`;
  const id = createProviderId("morpho", [
    chain,
    selectedMarket.id,
    directionLabel,
  ]);

  const tradingLtv = Number(selectedMarket.marketParams.lltv) / 1e18 * (1 - safetyMarginPercent / 100);
  const targetLtv = calculateTargetLtv(
    tradingLtv,
    targetNumTrades
  );

  // Read oracle feed addresses from the oracle contract
  const oracleAddress = selectedMarket.marketParams.oracle;
  const provider = morphoContract.runner || morphoContract.provider;
  const oracleFeeds = await readOracleFeedAddresses(oracleAddress, provider);

  // Determine denomination feed from the loan token address.
  // Morpho oracle feeds give relative prices (e.g., wstETH/ETH, LBTC/BTC).
  // We need the loan token's USD price to convert to actual USD.
  // Look up the loan token in chainlinkAssetFeeds — use feed1 (the direct USD feed).
  const loanAddress = selectedMarket.loanAddress?.toLowerCase?.()
    ?? selectedMarket.marketParams?.loanToken?.toLowerCase?.();
  const assetFeed = chainlinkAssetFeeds[chain]?.[loanAddress];
  let denominationFeed = null;
  if (assetFeed?.feed1) {
    denominationFeed = { address: assetFeed.feed1, decimals: 8 };
  } else {
    // Fallback to ETH/USD (existing behavior for unknown tokens)
    const ethUsdFeedAddress = chainlinkEthUsdFeed[chain];
    if (ethUsdFeedAddress) {
      denominationFeed = { address: ethUsdFeedAddress, decimals: 8 };
      console.warn(`[MorphoLending] No asset feed for loan token ${loanAddress} on ${chain}, falling back to ETH/USD`);
    }
  }

  return new MorphoLendingProvider({
    id,
    chain,
    chainNumericId,
    market: selectedMarket,
    collateralSlot,
    morphoContract,
    tradingLtv,
    targetLtv,
    marketRole,
    oracleFeeds,
    denominationFeed,
    decimals,
  });
}

export async function createMorphoLendingProviders({ chain, tokenService, morphoContract, safetyMarginPercent, targetNumTrades }) {
  const result = [];
  const chainNumericId = chainIds[chain];
  if (!chainNumericId) {
    throw new Error(`[Lending] Unsupported chain for Morpho lending providers: ${chain}`);
  }

  // Extract decimals once from tokenService (immutable)
  const decimals = {
    token0: tokenService.getDecimals('token0'),
    token1: tokenService.getDecimals('token1'),
  };

  const collateralSlots = ["token0", "token1"];

  for (const collateralSlot of collateralSlots) {
    const loanSlot = collateralSlot === "token0" ? "token1" : "token0";
    const collateralAddress = tokenService.getAddress(collateralSlot);
    const loanAddress = tokenService.getAddress(loanSlot);
    try {
      const markets = await loadMorphoPools(collateralAddress, loanAddress, chain);
      if (!markets.length) {
        console.log(
          `[Lending] No Morpho markets for ${collateralSlot} collateral and ${loanSlot} debt on ${chain}`
        );
        continue;
      }

      for (const market of markets) {
        if (isBlacklisted('morpho', market.id)) {
          console.log(`[Lending] Skipping blacklisted Morpho market ${market.id}`);
          continue;
        }
        const totalSupply = BigInt(market.totalSupplyAssets ?? 0);
        if (totalSupply === 0n) {
          console.log(`[Lending] Skipping zero-supply Morpho market ${market.id}`);
          continue;
        }

        const provider = await createMorphoLendingProvider({
          chain,
          chainNumericId,
          selectedMarket: market,
          collateralSlot,
          morphoContract,
          safetyMarginPercent,
          targetNumTrades,
          decimals,
        });
        console.log(
          `[Lending] Added Morpho provider (${collateralSlot} collateral) market ${market.id}`
        );
        result.push(provider);
      }
    } catch (err) {
      console.log(
        `[Lending] Failed to load Morpho markets for ${collateralSlot}/${loanSlot}`
      );
      throw err;
    }
  }

  return result;
}

export { createMorphoBlueContract };
