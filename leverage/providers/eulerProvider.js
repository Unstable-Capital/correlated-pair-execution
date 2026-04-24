import { ethers } from "ethers";
import { Position, MarketRole } from "../../services/constants.js";
import { calculateTargetLtv } from "../utils.js";
import {
  BaseProvider,
  LendingBehavior,
  applyMixins,
  logProviderTokenPosition,
  createProviderId,
} from "./base.js";
import { getChainlinkPriceSpecs, computeUsdPrices } from "./chainlinkPriceHelper.js";

// Euler V2 eVault ABI (isolated lending vaults)
const EVAULT_ABI = [
  'function asset() view returns (address)',
  'function totalAssets() view returns (uint256)',
  'function totalBorrows() view returns (uint256)',
  'function balanceOf(address account) view returns (uint256)',
  'function debtOf(address account) view returns (uint256)',
  'function convertToAssets(uint256 shares) view returns (uint256)',
  'function maxWithdraw(address owner) view returns (uint256)',
  'function oracle() view returns (address)',
  'function LTVList() view returns (address[])',
  'function LTVFull(address collateral) view returns (uint16 borrowLTV, uint16 liquidationLTV, uint16 initialLiquidationLTV, uint48 targetTimestamp, uint32 rampDuration)',
];

// Euler V2 oracle ABI
const EULER_ORACLE_ABI = [
  'function getQuote(uint256 amount, address base, address quote) view returns (uint256)',
];

// LTV values are uint16 scaled by CONFIG_SCALE = 10000 (basis points)
const CONFIG_SCALE = 10000;

export class EulerLendingProvider extends BaseProvider {
  /**
   * @param {Object} params
   * @param {string} params.id - Provider ID
   * @param {string} params.chain - Chain name
   * @param {string} params.borrowVaultAddress - Borrow eVault address
   * @param {string} params.collateralVaultAddress - Collateral eVault address
   * @param {Object} params.borrowVaultContract - Ethers contract for borrow vault (with signer)
   * @param {string} params.collateralSlot - 'token0' or 'token1' (which token is collateral)
   * @param {string} params.borrowSymbol - Symbol of borrow asset
   * @param {string} params.collateralSymbol - Symbol of collateral asset
   * @param {number} params.borrowDecimals - Decimals of borrow asset
   * @param {number} params.collateralDecimals - Decimals of collateral asset
   * @param {number} params.tradingLtv - Trading LTV (0-1)
   * @param {number} params.targetLtv - Target LTV (0-1)
   * @param {Object} params.decimals - { token0: number, token1: number }
   * @param {string} [params.oracleAddress] - Oracle address for price queries
   * @param {Object} [params.marketMetrics] - { totalAssets, totalBorrows, loanDecimals }
   */
  constructor({
    id,
    chain,
    borrowVaultAddress,
    collateralVaultAddress,
    borrowVaultContract,
    collateralSlot,
    collateralTokenAddress,
    borrowTokenAddress,
    borrowSymbol,
    collateralSymbol,
    borrowDecimals,
    collateralDecimals,
    tradingLtv,
    targetLtv,
    decimals,
    oracleAddress,
    unitOfAccount,
    tokenData,
    marketMetrics,
  }) {
    super({
      id,
      protocol: "euler",
      chain,
      marketType: "lending",
    });

    this.borrowVaultAddress = borrowVaultAddress;
    this.collateralVaultAddress = collateralVaultAddress;
    this.borrowVaultContract = borrowVaultContract;
    this.collateralSlot = collateralSlot;
    this.loanSlot = collateralSlot === "token0" ? "token1" : "token0";
    this.borrowSymbol = borrowSymbol;
    this.collateralSymbol = collateralSymbol;
    this.borrowDecimals = borrowDecimals;
    this.collateralDecimals = collateralDecimals;
    this.tokenTradingLTV = tradingLtv;
    this.tokenTargetLTV = targetLtv;
    this.oracleAddress = oracleAddress ?? null;
    this.unitOfAccount = unitOfAccount ?? null;
    this.collateralTokenAddress = collateralTokenAddress ?? null;
    this.borrowTokenAddress = borrowTokenAddress ?? null;
    this.tokenData = tokenData ?? {};

    // Store token decimals for position formatting (immutable after construction)
    this.decimals = Object.freeze({
      token0: decimals?.token0 ?? 18,
      token1: decimals?.token1 ?? 18,
    });

    this.direction = `${collateralSlot}->${this.loanSlot}`;

    // Market metrics for liquidity calculation
    this.marketMetrics = marketMetrics ?? {
      totalAssets: 0n,
      totalBorrows: 0n,
      loanDecimals: borrowDecimals,
    };
  }

  // ========== Multicall Support ==========

  /**
   * Get cache keys.
   * No userAddress needed since this is a single-user system (signing wallet only).
   * @private
   */
  _cacheKeys() {
    return {
      debt: `${this.id}:debt`,
      collBalance: `${this.id}:collBalance`,
      collShareRatio: `${this.id}:collShareRatio`,
      oracleCollPrice: `${this.id}:oracleCollPrice`,
      oracleLoanPrice: `${this.id}:oracleLoanPrice`,
    };
  }

  /**
   * Get multicall specs for Euler V2 lending position data.
   * Returns specs only for data that isn't cached.
   *
   * Queries:
   * - borrowVault.balanceOf(user) -> supply shares in borrow vault (if user also supplies)
   * - borrowVault.debtOf(user) -> debt in underlying units
   * - collateralVault.balanceOf(user) -> supply shares in collateral vault (this IS the collateral)
   * - collateralVault.convertToAssets(1e18) -> share-to-asset ratio for collateral vault
   * - Oracle price query if oracle address is set
   *
   * @param {Object} context - { userAddress }
   */
  getMulticallSpecs({ userAddress }) {
    const specs = [];
    const keys = this._cacheKeys();

    if (!this.cache.isValid(keys.debt)) {
      specs.push({
        name: keys.debt,
        target: this.borrowVaultAddress,
        abi: EVAULT_ABI,
        method: 'debtOf',
        args: [userAddress],
      });
    }

    if (!this.cache.isValid(keys.collBalance)) {
      specs.push({
        name: keys.collBalance,
        target: this.collateralVaultAddress,
        abi: EVAULT_ABI,
        method: 'balanceOf',
        args: [userAddress],
      });
    }

    if (!this.cache.isValid(keys.collShareRatio)) {
      // convertToAssets(1e18) gives us the share-to-asset ratio
      specs.push({
        name: keys.collShareRatio,
        target: this.collateralVaultAddress,
        abi: EVAULT_ABI,
        method: 'convertToAssets',
        args: [ethers.parseEther("1")],
      });
    }

    // Chainlink USD price feeds
    if (this.collateralTokenAddress && this.borrowTokenAddress) {
      const { specs: chainlinkSpecs } = getChainlinkPriceSpecs(
        this.id, this.chain, this.collateralTokenAddress, this.borrowTokenAddress, this.cache
      );
      specs.push(...chainlinkSpecs);
    }

    // Oracle price queries: price each vault in unitOfAccount terms, then derive ratio
    if (this.oracleAddress && this.unitOfAccount) {
      if (!this.cache.isValid(keys.oracleCollPrice)) {
        const oneCollUnit = ethers.parseUnits("1", this.decimals[this.collateralSlot]);
        specs.push({
          name: keys.oracleCollPrice,
          target: this.oracleAddress,
          abi: EULER_ORACLE_ABI,
          method: 'getQuote',
          args: [oneCollUnit, this.collateralVaultAddress, this.unitOfAccount],
        });
      }
      if (!this.cache.isValid(keys.oracleLoanPrice)) {
        const oneLoanUnit = ethers.parseUnits("1", this.decimals[this.loanSlot]);
        specs.push({
          name: keys.oracleLoanPrice,
          target: this.oracleAddress,
          abi: EULER_ORACLE_ABI,
          method: 'getQuote',
          args: [oneLoanUnit, this.borrowVaultAddress, this.unitOfAccount],
        });
      }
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

    if (values[keys.debt] !== undefined) {
      this.cache.set(keys.debt, values[keys.debt]);
    }
    if (values[keys.collBalance] !== undefined) {
      this.cache.set(keys.collBalance, values[keys.collBalance]);
    }
    if (values[keys.collShareRatio] !== undefined) {
      this.cache.set(keys.collShareRatio, values[keys.collShareRatio]);
    }
    if (values[keys.oracleCollPrice] !== undefined) {
      this.cache.set(keys.oracleCollPrice, values[keys.oracleCollPrice]);
    }
    if (values[keys.oracleLoanPrice] !== undefined) {
      this.cache.set(keys.oracleLoanPrice, values[keys.oracleLoanPrice]);
    }

    // Cache Chainlink feed results
    if (this.collateralTokenAddress && this.borrowTokenAddress) {
      const { keys: clKeys } = getChainlinkPriceSpecs(
        this.id, this.chain, this.collateralTokenAddress, this.borrowTokenAddress, this.cache
      );
      for (const key of Object.values(clKeys)) {
        if (values[key] !== undefined) this.cache.set(key, values[key]);
      }
    }
  }

  /**
   * Build position object from cached data.
   * Euler V2:
   * - Collateral = collateralVault.balanceOf(user) * shareRatio (collateral is vault shares)
   * - Debt = borrowVault.debtOf(user) (already in underlying units)
   */
  readPosition() {
    const keys = this._cacheKeys();

    const collBalanceEntry = this.cache.get(keys.collBalance);
    const collShareRatioEntry = this.cache.get(keys.collShareRatio);
    const debtEntry = this.cache.get(keys.debt);

    if (!collBalanceEntry.valid || !collShareRatioEntry.valid || !debtEntry.valid) {
      throw new Error(`[EulerLendingProvider ${this.id}] Cannot build position: cache incomplete`);
    }

    const position = this._buildPositionFromRawData(
      collBalanceEntry.value,
      collShareRatioEntry.value,
      debtEntry.value
    );

    // Derive oracle ratio from two unitOfAccount-denominated prices
    const oracleCollEntry = this.cache.get(keys.oracleCollPrice);
    const oracleLoanEntry = this.cache.get(keys.oracleLoanPrice);
    let oracleRatio = 0;
    if (oracleCollEntry.valid && oracleLoanEntry.valid && oracleCollEntry.value && oracleLoanEntry.value) {
      const collPrice = BigInt(oracleCollEntry.value);
      const loanPrice = BigInt(oracleLoanEntry.value);
      if (loanPrice > 0n) {
        // relativeOraclePrice: collateral value / loan value, scaled to 1e36
        const scaled = (collPrice * (10n ** 36n)) / loanPrice;
        position.relativeOraclePrice = {
          price: scaled.toString(),
          collateralSlot: this.collateralSlot,
          loanSlot: this.loanSlot,
        };
        // oracleRatio: how many loan tokens per 1 collateral token
        const ratio = Number(collPrice) / Number(loanPrice);
        if (Number.isFinite(ratio) && ratio > 0) {
          oracleRatio = ratio;
        }
      }
    }

    // Compute USD prices from Chainlink feeds + oracle ratio
    if (this.collateralTokenAddress && this.borrowTokenAddress) {
      const { keys: clKeys } = getChainlinkPriceSpecs(
        this.id, this.chain, this.collateralTokenAddress, this.borrowTokenAddress, this.cache
      );
      const { collateralUsdPrice, loanUsdPrice } = computeUsdPrices(this.cache, clKeys, oracleRatio, this.chain, this.collateralTokenAddress, this.borrowTokenAddress);
      if (collateralUsdPrice > 0) {
        position[this.collateralSlot].usdPrice = collateralUsdPrice.toString();
      }
      if (loanUsdPrice > 0) {
        position[this.loanSlot].usdPrice = loanUsdPrice.toString();
      }
    }

    return position;
  }

  /**
   * Build position from raw contract data.
   * @private
   * @param {BigInt|string} collShares - Collateral vault shares (balanceOf)
   * @param {BigInt|string} shareRatio - Share-to-asset ratio (convertToAssets(1e18))
   * @param {BigInt|string} debtRaw - Debt in underlying units (debtOf)
   */
  _buildPositionFromRawData(collShares, shareRatio, debtRaw) {
    const collSharesBI = BigInt(collShares);
    const shareRatioBI = BigInt(shareRatio);
    const debtBI = BigInt(debtRaw);

    // Collateral in underlying = shares * shareRatio / 1e18
    // When no debt, report zero collateral — the earning provider handles it as "asset".
    // Euler uses the same eVault for both collateral and earning; without this check,
    // the vault balance gets double-counted (collateral here + asset in earning provider).
    const WAD = 10n ** 18n;
    const collateralWei = debtBI > 0n ? (collSharesBI * shareRatioBI) / WAD : 0n;

    const collateralDecimals = this.decimals[this.collateralSlot];
    const loanDecimals = this.decimals[this.loanSlot];

    const collateralAmount = ethers.formatUnits(collateralWei, collateralDecimals);
    const debtAmount = ethers.formatUnits(debtBI, loanDecimals);

    const token0Collateral = this.collateralSlot === "token0" ? collateralAmount : "0";
    const token0Debt = this.loanSlot === "token0" ? debtAmount : "0";
    const token1Collateral = this.collateralSlot === "token1" ? collateralAmount : "0";
    const token1Debt = this.loanSlot === "token1" ? debtAmount : "0";

    const token0Net = Number(token0Collateral) - Number(token0Debt);
    const token1Net = Number(token1Collateral) - Number(token1Debt);

    // Raw wei for contract calls (no precision loss)
    const token0CollateralWei = this.collateralSlot === "token0" ? collateralWei.toString() : "0";
    const token0DebtWei = this.loanSlot === "token0" ? debtBI.toString() : "0";
    const token1CollateralWei = this.collateralSlot === "token1" ? collateralWei.toString() : "0";
    const token1DebtWei = this.loanSlot === "token1" ? debtBI.toString() : "0";

    return {
      token0: {
        usdPrice: "0",
        collateral: token0Collateral,
        debt: token0Debt,
        asset: "0",
        net: token0Net.toString(),
        usdNet: "0",
        collateralWei: token0CollateralWei,
        debtWei: token0DebtWei,
        assetWei: "0",
      },
      token1: {
        usdPrice: "0",
        collateral: token1Collateral,
        debt: token1Debt,
        asset: "0",
        net: token1Net.toString(),
        usdNet: "0",
        collateralWei: token1CollateralWei,
        debtWei: token1DebtWei,
        assetWei: "0",
      },
    };
  }

  /**
   * Check if provider has valid cached data.
   * @param {Object} [context] - Context (userAddress no longer needed for cache keys)
   */
  hasCachedPosition(context) {
    const keys = this._cacheKeys();
    return this.cache.isValid(keys.collBalance) &&
           this.cache.isValid(keys.collShareRatio) &&
           this.cache.isValid(keys.debt);
  }

  /**
   * Calculate total available liquidity in USD for the borrow vault.
   * @param {string} tokenKey - 'token0' or 'token1' (the borrow token)
   * @param {number|string} tokenUsdPrice - USD price of the token
   * @returns {number|null}
   */
  calculateTotalLiquidity(tokenKey, tokenUsdPrice) {
    // Only return liquidity for the loan side of this market
    if (this.loanSlot !== tokenKey) return null;

    const supply = Number(
      ethers.formatUnits(this.marketMetrics.totalAssets, this.marketMetrics.loanDecimals)
    );
    const borrow = Number(
      ethers.formatUnits(this.marketMetrics.totalBorrows, this.marketMetrics.loanDecimals)
    );
    const available = supply - borrow;
    const price = Number(tokenUsdPrice);
    return available * price;
  }

  getTargetLtv(tokenKey) {
    if (this.collateralSlot !== tokenKey) {
      throw new Error("Euler target LTV requested for unsupported collateral direction");
    }
    return Number(this.tokenTargetLTV);
  }

  getTradingLtv(tokenKey) {
    if (this.collateralSlot !== tokenKey) {
      throw new Error("Euler trading LTV requested for unsupported collateral direction");
    }
    return Number(this.tokenTradingLTV);
  }

  // ========== Lending Operations ==========
  // Euler V2 lending operations are handled on-chain by the FlashLoanExecutor
  // Solidity contract via EVC (Ethereum Vault Connector). These provider-level
  // stubs are for non-flash-loan operations which are not used in the current flow.

  async supplyCollateral() {
    throw new Error('Euler V2 direct supplyCollateral not implemented — use FlashLoanExecutor');
  }

  async withdrawCollateral() {
    throw new Error('Euler V2 direct withdrawCollateral not implemented — use FlashLoanExecutor');
  }

  async borrow() {
    throw new Error('Euler V2 direct borrow not implemented — use FlashLoanExecutor');
  }

  async repay() {
    throw new Error('Euler V2 direct repay not implemented — use FlashLoanExecutor');
  }

  /**
   * Determine position state for this Euler lending provider.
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

    const collateralSlotKey = isToken0Lending ? 'token0' : 'token1';
    const debtSlotKey = isToken0Lending ? 'token1' : 'token0';

    const collateral = Number(pos[collateralSlotKey]?.collateral ?? 0);
    const debt = Number(pos[debtSlotKey]?.debt ?? 0);

    if (collateral === 0) return Position.NEUTRAL;

    // Calculate current LTV using position values
    const collateralUsd = collateral * Number(pos[collateralSlotKey]?.usdPrice ?? 0);
    const debtUsd = debt * Number(pos[debtSlotKey]?.usdPrice ?? 0);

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

// Apply mixin to EulerLendingProvider
applyMixins(EulerLendingProvider, [LendingBehavior]);
