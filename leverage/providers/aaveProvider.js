import { ethers } from "ethers";
import { address } from "../../config/addresses.js";
import { Position, MarketRole } from "../../services/constants.js";
import { AaveQueryError } from "../../errors.js";
import { aaveSupply, aaveWithdraw, aaveBorrow, aaveRepay, initializeAaveContracts } from "../aave.js";
import { calculateTargetLtv } from "../utils.js";
import {
  BaseProvider,
  LendingBehavior,
  EarningBehavior,
  applyMixins,
  logProviderTokenPosition,
  createProviderId,
} from "./base.js";

// Minimal ABIs for multicall
const AAVE_DATA_PROVIDER_ABI = [
  'function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebt, uint256 currentVariableDebt, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 stableBorrowRate, uint256 liquidityRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)',
];
const AAVE_ORACLE_ABI = [
  'function getAssetPrice(address asset) view returns (uint256)',
];

export class AaveProvider extends BaseProvider {
  constructor({ id, chain, aaveContracts, tokenTradingLTV, tokenTargetLTV, tokenService, decimals, marketRoles = [] }) {
    super({
      id,
      protocol: "aave",
      chain,
      marketType: "both", // Aave supports both lending and earning on same market
      marketRoles,
    });
    this.tokenTradingLTV = tokenTradingLTV; // two-sided for token0 and token1 in Aave
    this.tokenTargetLTV = tokenTargetLTV; // two-sided for token0 and token1 in Aave
    this.poolProxyAddress = aaveContracts.addresses.poolProxy;
    this.oracleAddress = aaveContracts.addresses.oracle;
    this.dataProviderAddress = aaveContracts.addresses.dataProvider;
    this.tokenData = aaveContracts.tokenData;
    this.contracts = aaveContracts.contracts;
    this.tokenService = tokenService; // Stored for symbols/addresses
    // Store token decimals at construction (immutable)
    this.decimals = Object.freeze({
      token0: decimals?.token0 ?? 18,
      token1: decimals?.token1 ?? 18,
    });
  }

  calculateTotalLiquidity(tokenKey, tokenUsdPrice) {
    const tokenInfo = this.tokenData[tokenKey];
    const supply = tokenInfo.totalSupply;
    const borrow = tokenInfo.totalBorrow;
    // For liquidity to target (before interest rate kink), use:
    // const usageRatio = tokenInfo.optimalUsageRatio;
    // const available = supply * usageRatio - borrow;
    const available = supply - borrow;
    const price = Number(tokenUsdPrice);
    return available * price;
  }

  getTargetLtv(tokenKey) {
    return Number(this.tokenTargetLTV[tokenKey]);
  }

  getTradingLtv(tokenKey) {
    return Number(this.tokenTradingLTV[tokenKey]);
  }

  // ========== Multicall Support ==========

  /**
   * Get cache keys.
   * No userAddress needed since this is a single-user system (signing wallet only).
   * @private
   */
  _cacheKeys() {
    return {
      reserve0: `${this.id}:reserve:token0`,
      reserve1: `${this.id}:reserve:token1`,
      price0: `${this.id}:price:token0`,
      price1: `${this.id}:price:token1`,
    };
  }

  /**
   * Get multicall specs for Aave position data.
   * Returns specs only for data that isn't cached.
   * @param {Object} context - { userAddress, tokenService } for query args
   */
  getMulticallSpecs({ userAddress, tokenService }) {
    const specs = [];
    const keys = this._cacheKeys();
    const token0Addr = tokenService.getAddress('token0');
    const token1Addr = tokenService.getAddress('token1');

    if (!this.cache.isValid(keys.reserve0)) {
      specs.push({
        name: keys.reserve0,
        target: this.dataProviderAddress,
        abi: AAVE_DATA_PROVIDER_ABI,
        method: 'getUserReserveData',
        args: [token0Addr, userAddress],
      });
    }

    if (!this.cache.isValid(keys.reserve1)) {
      specs.push({
        name: keys.reserve1,
        target: this.dataProviderAddress,
        abi: AAVE_DATA_PROVIDER_ABI,
        method: 'getUserReserveData',
        args: [token1Addr, userAddress],
      });
    }

    if (!this.cache.isValid(keys.price0)) {
      specs.push({
        name: keys.price0,
        target: this.oracleAddress,
        abi: AAVE_ORACLE_ABI,
        method: 'getAssetPrice',
        args: [token0Addr],
      });
    }

    if (!this.cache.isValid(keys.price1)) {
      specs.push({
        name: keys.price1,
        target: this.oracleAddress,
        abi: AAVE_ORACLE_ABI,
        method: 'getAssetPrice',
        args: [token1Addr],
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

    if (values[keys.reserve0] !== undefined) {
      this.cache.set(keys.reserve0, values[keys.reserve0]);
    }
    if (values[keys.reserve1] !== undefined) {
      this.cache.set(keys.reserve1, values[keys.reserve1]);
    }
    if (values[keys.price0] !== undefined) {
      this.cache.set(keys.price0, values[keys.price0]);
    }
    if (values[keys.price1] !== undefined) {
      this.cache.set(keys.price1, values[keys.price1]);
    }
  }

  /**
   * Build position object from cached data.
   * No parameters required - uses stored decimals and tokenService.
   */
  readPosition() {
    const keys = this._cacheKeys();

    const reserve0Entry = this.cache.get(keys.reserve0);
    const reserve1Entry = this.cache.get(keys.reserve1);
    const price0Entry = this.cache.get(keys.price0);
    const price1Entry = this.cache.get(keys.price1);

    if (!reserve0Entry.valid || !reserve1Entry.valid ||
        !price0Entry.valid || !price1Entry.valid) {
      throw new Error(`[AaveProvider ${this.id}] Cannot build position: cache incomplete`);
    }

    return this._buildPositionFromRawData(
      reserve0Entry.value,
      reserve1Entry.value,
      price0Entry.value,
      price1Entry.value
    );
  }

  /**
   * Check if provider has valid cached data.
   * @param {Object} [context] - Context (userAddress no longer needed for cache keys)
   */
  hasCachedPosition(context) {
    const keys = this._cacheKeys();
    return this.cache.isValid(keys.reserve0) &&
           this.cache.isValid(keys.reserve1) &&
           this.cache.isValid(keys.price0) &&
           this.cache.isValid(keys.price1);
  }

  /**
   * Build position from raw contract data.
   * Used by readPosition() to transform cached multicall results.
   * Uses stored decimals and tokenService (no parameters needed).
   * @private
   */
  _buildPositionFromRawData(token0ReserveData, token1ReserveData, token0Price, token1Price) {
    const token0CollateralOrAsset = ethers.formatUnits(
      token0ReserveData.currentATokenBalance ?? token0ReserveData[0],
      this.decimals.token0
    );
    const token0Debt = ethers.formatUnits(
      token0ReserveData.currentVariableDebt ?? token0ReserveData[2],
      this.decimals.token0
    );
    const token1CollateralOrAsset = ethers.formatUnits(
      token1ReserveData.currentATokenBalance ?? token1ReserveData[0],
      this.decimals.token1
    );
    const token1Debt = ethers.formatUnits(
      token1ReserveData.currentVariableDebt ?? token1ReserveData[2],
      this.decimals.token1
    );
    const token0Usd = ethers.formatUnits(token0Price, 8);
    const token1Usd = ethers.formatUnits(token1Price, 8);
    const token0Net = (Number(token0CollateralOrAsset) - Number(token0Debt)).toString();
    const token1Net = (Number(token1CollateralOrAsset) - Number(token1Debt)).toString();
    const token0UsdNet = (Number(token0Net) * Number(token0Usd)).toString();
    const token1UsdNet = (Number(token1Net) * Number(token1Usd)).toString();

    // Determine if this is a pure earning position (asset) vs leverage/mixed position (collateral)
    const hasToken0Balance = Number(token0CollateralOrAsset) > 0;
    const hasToken1Balance = Number(token1CollateralOrAsset) > 0;
    const hasAnyDebt = Number(token0Debt) > 0 || Number(token1Debt) > 0;
    const onlyOneBalance = (hasToken0Balance && !hasToken1Balance) || (!hasToken0Balance && hasToken1Balance);

    let token0Asset = "0";
    let token0Collateral = token0CollateralOrAsset;
    let token1Asset = "0";
    let token1Collateral = token1CollateralOrAsset;

    // Raw wei values for contract calls (avoid Number precision loss)
    const token0CollateralOrAssetWei = BigInt(token0ReserveData.currentATokenBalance ?? token0ReserveData[0] ?? 0);
    const token0DebtWei = BigInt(token0ReserveData.currentVariableDebt ?? token0ReserveData[2] ?? 0);
    const token1CollateralOrAssetWei = BigInt(token1ReserveData.currentATokenBalance ?? token1ReserveData[0] ?? 0);
    const token1DebtWei = BigInt(token1ReserveData.currentVariableDebt ?? token1ReserveData[2] ?? 0);

    let token0AssetWei = "0";
    let token0CollateralWei = token0CollateralOrAssetWei.toString();
    let token1AssetWei = "0";
    let token1CollateralWei = token1CollateralOrAssetWei.toString();

    if (onlyOneBalance && !hasAnyDebt) {
      if (hasToken0Balance && this.hasRole(MarketRole.TOKEN0_EARNING)) {
        token0Asset = token0CollateralOrAsset;
        token0Collateral = "0";
        token0AssetWei = token0CollateralOrAssetWei.toString();
        token0CollateralWei = "0";
      }
      if (hasToken1Balance && this.hasRole(MarketRole.TOKEN1_EARNING)) {
        token1Asset = token1CollateralOrAsset;
        token1Collateral = "0";
        token1AssetWei = token1CollateralOrAssetWei.toString();
        token1CollateralWei = "0";
      }
    }

    logProviderTokenPosition(this.id, this.tokenService.getSymbol('token0'), {
      wallet: "0",
      collateral: token0Collateral,
      asset: token0Asset,
      debt: token0Debt,
      net: token0Net,
      usdNet: token0UsdNet,
    });
    logProviderTokenPosition(this.id, this.tokenService.getSymbol('token1'), {
      wallet: "0",
      collateral: token1Collateral,
      asset: token1Asset,
      debt: token1Debt,
      net: token1Net,
      usdNet: token1UsdNet,
    });

    return {
      token0: {
        usdPrice: token0Usd,
        collateral: token0Collateral,
        debt: token0Debt,
        asset: token0Asset,
        net: token0Net,
        usdNet: token0UsdNet,
        collateralWei: token0CollateralWei,
        debtWei: token0DebtWei.toString(),
        assetWei: token0AssetWei,
        rawPriceBigInt: token0Price.toString(),
      },
      token1: {
        usdPrice: token1Usd,
        collateral: token1Collateral,
        debt: token1Debt,
        asset: token1Asset,
        net: token1Net,
        usdNet: token1UsdNet,
        collateralWei: token1CollateralWei,
        debtWei: token1DebtWei.toString(),
        assetWei: token1AssetWei,
        rawPriceBigInt: token1Price.toString(),
      },
    };
  }

  async supplyCollateral({ tokenContract, amount, assetDecimals, priceUsd, tokenSymbol, approve }) {
    if (!tokenContract) {
      throw new Error('[AaveProvider.supplyCollateral] tokenContract is required');
    }

    return aaveSupply({
      signingSupplyTokenContract: tokenContract,
      signingAavePool: this.contracts.pool,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      approve,
      referralCode: 0,
    });
  }

  async withdrawCollateral({ tokenContract, amount, assetDecimals, priceUsd, tokenSymbol, receiver }) {
    if (!tokenContract) {
      throw new Error('[AaveProvider.withdrawCollateral] tokenContract is required');
    }

    return aaveWithdraw({
      withdrawTokenContract: tokenContract,
      signingAavePool: this.contracts.pool,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      to: receiver,
    });
  }

  async borrow({ tokenContract, amount, assetDecimals, priceUsd, tokenSymbol, onBehalfOf }) {
    if (!tokenContract) {
      throw new Error('[AaveProvider.borrow] tokenContract is required');
    }

    return aaveBorrow({
      borrowTokenContract: tokenContract,
      signingAavePool: this.contracts.pool,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      interestRateMode: 2,
      referralCode: 0,
      onBehalfOf,
    });
  }

  async repay({ tokenContract, amount, assetDecimals, priceUsd, tokenSymbol, onBehalfOf, approve }) {
    if (!tokenContract) {
      throw new Error('[AaveProvider.repay] tokenContract is required');
    }

    return aaveRepay({
      signingRepayTokenContract: tokenContract,
      signingAavePool: this.contracts.pool,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      interestRateMode: 2,
      onBehalfOf,
      approve,
    });
  }

  // Supply for earnings (same as supplyCollateral for Aave)
  async supply({ tokenContract, amount, assetDecimals, priceUsd, tokenSymbol, approve, gasFetchPromise, estimateGas = false }) {
    if (!tokenContract) {
      throw new Error('[AaveProvider.supply] tokenContract is required');
    }

    return aaveSupply({
      signingSupplyTokenContract: tokenContract,
      signingAavePool: this.contracts.pool,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      approve,
      referralCode: 0,
      gasFetchPromise,
      estimateGas,
    });
  }

  // Withdraw for earnings (same as withdrawCollateral for Aave)
  async withdraw({ tokenContract, amount, assetDecimals, priceUsd, tokenSymbol, receiver, gasFetchPromise, estimateGas = false }) {
    if (!tokenContract) {
      throw new Error('[AaveProvider.withdraw] tokenContract is required');
    }

    return aaveWithdraw({
      withdrawTokenContract: tokenContract,
      signingAavePool: this.contracts.pool,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      to: receiver,
      gasFetchPromise,
      estimateGas,
    });
  }

  /**
   * Determine position state for this Aave provider.
   * Aave can have all position types including single-market error states.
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

    const t0 = pos.token0 || {};
    const t1 = pos.token1 || {};

    const t0Collateral = Number(t0.collateral ?? 0);
    const t0Debt = Number(t0.debt ?? 0);
    const t0Asset = Number(t0.asset ?? 0);
    const t1Collateral = Number(t1.collateral ?? 0);
    const t1Debt = Number(t1.debt ?? 0);
    const t1Asset = Number(t1.asset ?? 0);

    // ===== SINGLE-MARKET ERROR SCENARIOS (only Aave can have these) =====

    // All scenarios with debt on both tokens
    if (t0Debt > 0 && t1Debt > 0) {
      if (t0Collateral > 0) {
        if (t1Collateral > 0) {
          return Position.BOTH_DEBT_BOTH_COLLATERAL;
        }
        return Position.BOTH_DEBT_TOKEN0_COLLATERAL;
      }
      if (t1Collateral > 0) {
        return Position.BOTH_DEBT_TOKEN1_COLLATERAL;
      }
      return Position.BOTH_DEBT_NO_COLLATERAL;
    }

    // All scenarios with collateral on both tokens
    if (t0Collateral > 0 && t1Collateral > 0) {
      if (t0Debt > 0) {
        return Position.BOTH_COLLATERAL_TOKEN0_DEBT;
      }
      if (t1Debt > 0) {
        return Position.BOTH_COLLATERAL_TOKEN1_DEBT;
      }
      return Position.BOTH_COLLATERAL_NO_DEBT;
    }

    // All scenarios with debt and collateral on same token
    if (t0Collateral > 0 && t0Debt > 0) {
      return Position.TOKEN0_COLLATERAL_AND_DEBT;
    }
    if (t1Collateral > 0 && t1Debt > 0) {
      return Position.TOKEN1_COLLATERAL_AND_DEBT;
    }

    // ===== VALID SCENARIOS =====

    // TOKEN[01]_SUPPLY: asset > 0, is best earning for that token
    if (t0Asset > 0 && t0Collateral === 0 && t0Debt === 0 &&
        t1Asset === 0 && t1Collateral === 0 && t1Debt === 0 &&
        this.hasRole(MarketRole.TOKEN0_EARNING)) {
      return Position.TOKEN0_SUPPLY;
    }
    if (t1Asset > 0 && t1Collateral === 0 && t1Debt === 0 &&
        t0Asset === 0 && t0Collateral === 0 && t0Debt === 0 &&
        this.hasRole(MarketRole.TOKEN1_EARNING)) {
      return Position.TOKEN1_SUPPLY;
    }

    // TOKEN[01](_FULLY_LEVERAGED): collateral > 0 on one token only
    // Debt on the other token is optional (collateral-only = 0% LTV, not fully leveraged)
    // Token0 position: token0 collateral, token1 debt
    // Use token1TargetLTV because we're BORROWING token1 (the debt token)
    if (t0Collateral > 0 && t1Collateral === 0 && t0Debt === 0) {
      const t0UsdPrice = Number(t0.usdPrice ?? 0);
      const t1UsdPrice = Number(t1.usdPrice ?? 0);
      const collateralUsd = t0Collateral * t0UsdPrice;
      const debtUsd = t1Debt * t1UsdPrice;
      const currentLTV = collateralUsd > 0 ? debtUsd / collateralUsd : 0;
      // Use token1TargetLTV: target for borrowing token1 with token0 collateral
      const isFullyLeveraged = token1TargetLTV > 0 && currentLTV >= token1TargetLTV;
      return isFullyLeveraged ? Position.TOKEN0_FULLY_LEVERAGED : Position.TOKEN0;
    }

    // Token1 position: token1 collateral, token0 debt
    // Use token0TargetLTV because we're BORROWING token0 (the debt token)
    if (t1Collateral > 0 && t0Collateral === 0 && t1Debt === 0) {
      const t0UsdPrice = Number(t0.usdPrice ?? 0);
      const t1UsdPrice = Number(t1.usdPrice ?? 0);
      const collateralUsd = t1Collateral * t1UsdPrice;
      const debtUsd = t0Debt * t0UsdPrice;
      const currentLTV = collateralUsd > 0 ? debtUsd / collateralUsd : 0;
      // Use token0TargetLTV: target for borrowing token0 with token1 collateral
      const isFullyLeveraged = token0TargetLTV > 0 && currentLTV >= token0TargetLTV;
      return isFullyLeveraged ? Position.TOKEN1_FULLY_LEVERAGED : Position.TOKEN1;
    }

    return Position.NEUTRAL;
  }
}

// Apply mixins to AaveProvider
applyMixins(AaveProvider, [LendingBehavior, EarningBehavior]);

export async function createAaveProvider({
  chain,
  tokenService,
  signingWallet,
  safetyMarginPercent,
  roundingMarginPercent,
  targetNumTrades,
  marketRoles = [],
}) {
  const poolProxyAddress = address[chain].aave.poolProxy;

  const aaveContracts = await initializeAaveContracts(
    poolProxyAddress,
    signingWallet,
    tokenService.getAddress('token0'),
    tokenService.getAddress('token1')
  );

  const t0 = aaveContracts.tokenData.token0;
  const t1 = aaveContracts.tokenData.token1;

  if ((!t0.isActive || t0.isFrozen) && (!t1.isActive || t1.isFrozen)) {
    console.warn(`[Aave] Skipping — both reserves inactive/frozen on ${chain}`);
    return null;
  }

  const token0TradingLTV = Math.max(
    0,
    Math.min(
      Number(t0.liquidationLtv) - safetyMarginPercent * 100,
      Number(t0.borrowLtv) - roundingMarginPercent * 100
    )
  ) / 10000;
  const token1TradingLTV = Math.max(
    0,
    Math.min(
      Number(t1.liquidationLtv) - safetyMarginPercent * 100,
      Number(t1.borrowLtv) - roundingMarginPercent * 100
    )
  ) / 10000;

  const tokenTradingLTV = {
    token0: token0TradingLTV,
    token1: token1TradingLTV,
  };

  const tokenTargetLTV = {
    token0: calculateTargetLtv(token0TradingLTV, targetNumTrades),
    token1: calculateTargetLtv(token1TradingLTV, targetNumTrades),
  };

  const id = createProviderId("aave", [
    chain,
    tokenService.getSymbol('token0'),
    tokenService.getSymbol('token1'),
  ]);

  // Extract decimals at construction (immutable)
  const decimals = {
    token0: tokenService.getDecimals('token0'),
    token1: tokenService.getDecimals('token1'),
  };

  return new AaveProvider({
    id,
    chain,
    aaveContracts,
    tokenTradingLTV,
    tokenTargetLTV,
    tokenService,
    decimals,
    marketRoles,
  });
}
