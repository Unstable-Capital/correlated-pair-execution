import { ethers } from "ethers";
import { chainId as chainIds } from "../config/chainIdConfig.js";
import { address } from "../config/addressConfig.js";
import { loadMorphoPools, loadMorphoVaults, loadMorphoMarketById, loadMorphoVaultById, fetchMorphoPoolUserPosition, fetchMorphoVaultUserPosition, fetchMorphoMarketPrices, morphoSupplyCollateral, morphoWithdrawCollateral, morphoBorrow, morphoRepay, morphoSupplyVault, morphoRedeemVault, createMorphoBlueContract } from "./morpho.js";
import { metaMorphoAbi } from "@morpho-org/blue-sdk-viem";
import { AaveQueryError } from "../errors.js";
import { aaveSupply, aaveWithdraw, aaveBorrow, aaveRepay, initializeAaveContracts } from "./aave.js";
import { calculateTargetLtv } from "./utils.js";
import { logTrade } from "../services/logger.js";

class BaseProvider {
  constructor({ id, protocol, chain, marketType }) {
    this.id = id;
    this.protocol = protocol;
    this.chain = chain;
    this.marketType = marketType; // 'earning', 'lending', or 'both' (for Aave)
    this.position = null;

    if (!marketType || !['earning', 'lending', 'both'].includes(marketType)) {
      throw new Error(`[Provider] marketType must be 'earning', 'lending', or 'both', got: ${marketType}`);
    }
  }

  /**
   * Fetch position using GraphQL API (for startup/scanning).
   * Uses the default fetchProtocolPosition which may use indexer with delay.
   */
  async fetchPosition(context) {
    this.position = await this.fetchProtocolPosition(context);
    return this.position;
  }

  /**
   * Fetch position using direct contract calls (for execution).
   * Uses fetchProtocolPositionOnchain which reflects real-time on-chain state.
   * Falls back to fetchProtocolPosition if onchain method not implemented (e.g. Aave).
   */
  async fetchPositionOnchain(context) {
    if (typeof this.fetchProtocolPositionOnchain === "function") {
      this.position = await this.fetchProtocolPositionOnchain(context);
    } else {
      // Fallback to GQL version for providers that don't need onchain (e.g. Aave uses contract calls anyway)
      this.position = await this.fetchProtocolPosition(context);
    }
    return this.position;
  }

  // Subclasses must implement this to return the position object
  async fetchProtocolPosition() {
    throw new Error("fetchProtocolPosition must be implemented");
  }

  hasNonZeroPosition() {
    if (!this.position) {
      throw new Error("Provider position not fetched yet");
    }
    const hasNonZero = (value, key = null) => {
      if (key === "usdPrice") {
        return false;
      }
      if (value == null) {
        return false;
      }
      if (typeof value === "object") {
        return Object.entries(value).some(([childKey, childValue]) => hasNonZero(childValue, childKey));
      }
      const numeric = Number(value);
      return Number.isFinite(numeric) && numeric !== 0;
    };
    return hasNonZero(this.position);
  }
}

function logProviderTokenPosition(providerId, tokenSymbol, { wallet = "0", collateral = "0", asset = "0", debt = "0", net, usdNet }) {
  const netNum = Number(net || 0);
  const usdNetNum = Number(usdNet || 0);
  const msg = `[Provider ${providerId}] ${tokenSymbol} NET: ${netNum.toFixed(6)} ($${usdNetNum.toFixed(
    2
  )}) | wallet: ${wallet} | collateral: ${collateral} | asset: ${asset} | debt: ${debt}`;
  console.log(msg);
  logTrade(msg);
}

// Abstract-capability class for lending-style operations. Applied as a mixin to providers.
class LendingBehavior {
  // Supply collateral
  async supplyCollateral() {
    throw new Error("supplyCollateral must be implemented");
  }

  // Withdraw collateral
  async withdrawCollateral() {
    throw new Error("withdrawCollateral must be implemented");
  }

  // Borrow asset
  async borrow() {
    throw new Error("borrow must be implemented");
  }

  // Repay debt
  async repay() {
    throw new Error("repay must be implemented");
  }

  calculateliquidityToTargetUsage() {
    throw new Error("calculateliquidityToTargetUsage must be implemented");
  }

  getTargetLtv() {
    throw new Error("getTargetLtv must be implemented");
  }

  getTradingLtv() {
    throw new Error("getTradingLtv must be implemented");
  }
}

// Abstract-capability class for earning-style operations. Applied as a mixin to providers.
class EarningBehavior {
  // Optional generic supply hook (non-collateral)
  async supply() {
    throw new Error("supply must be implemented");
  }

  async withdraw() {
    throw new Error("withdraw must be implemented");
  }
}

class AaveProvider extends BaseProvider {
  constructor({ id, chain, tokenContracts, aaveContracts, tokenTradingLTV, tokenTargetLTV }) {
    super({
      id,
      protocol: "aave",
      chain,
      marketType: "both", // Aave supports both lending and earning on same market
    });
    this.tokenTradingLTV = tokenTradingLTV; // two-sided for token0 and token1 in Aave
    this.tokenTargetLTV = tokenTargetLTV; // two-sided for token0 and token1 in Aave
    this.poolProxyAddress = aaveContracts.addresses.poolProxy;
    this.oracleAddress = aaveContracts.addresses.oracle;
    this.dataProviderAddress = aaveContracts.addresses.dataProvider;
    this.tokenData = aaveContracts.tokenData;
    this.contracts = aaveContracts.contracts;
  }

  calculateliquidityToTargetUsage(tokenKey, tokenUsdPrice) {
    const tokenInfo = this.tokenData[tokenKey];
    const usageRatio = tokenInfo.optimalUsageRatio;
    const supply = tokenInfo.totalSupply;
    const borrow = tokenInfo.totalBorrow;
    const available = supply * usageRatio - borrow;
    const price = Number(tokenUsdPrice);
    return available * price;
  }

  getTargetLtv(tokenKey) {
    return Number(this.tokenTargetLTV[tokenKey]);
  }

  getTradingLtv(tokenKey) {
    return Number(this.tokenTradingLTV[tokenKey]);
  }

  async fetchProtocolPosition({ tokenContracts, userAddress }) {
    try {
      const token0Address = tokenContracts.addresses.token0;
      const token1Address = tokenContracts.addresses.token1;

      const token0ReserveData =
        await this.contracts.dataProvider.getUserReserveData(
          token0Address,
          userAddress
        );
      const token1ReserveData =
        await this.contracts.dataProvider.getUserReserveData(
          token1Address,
          userAddress
        );
      const token0Price = await this.contracts.oracle.getAssetPrice(
        token0Address
      );
      const token1Price = await this.contracts.oracle.getAssetPrice(
        token1Address
      );

      const token0Collateral = ethers.formatUnits(
        token0ReserveData.currentATokenBalance,
        tokenContracts.token0Decimals
      );
      const token0Debt = ethers.formatUnits(
        token0ReserveData.currentVariableDebt,
        tokenContracts.token0Decimals
      );
      const token1Collateral = ethers.formatUnits(
        token1ReserveData.currentATokenBalance,
        tokenContracts.token1Decimals
      );
      const token1Debt = ethers.formatUnits(
        token1ReserveData.currentVariableDebt,
        tokenContracts.token1Decimals
      );
      const token0Usd = ethers.formatUnits(token0Price, 8);
      const token1Usd = ethers.formatUnits(token1Price, 8);
      const token0Net = (Number(token0Collateral) - Number(token0Debt)).toString();
      const token1Net = (Number(token1Collateral) - Number(token1Debt)).toString();
      const token0UsdNet = (Number(token0Net) * Number(token0Usd)).toString();
      const token1UsdNet = (Number(token1Net) * Number(token1Usd)).toString();

      logProviderTokenPosition(this.id, tokenContracts.token0Symbol, {
        wallet: "0",
        collateral: token0Collateral,
        asset: "0",
        debt: token0Debt,
        net: token0Net,
        usdNet: token0UsdNet,
      });
      logProviderTokenPosition(this.id, tokenContracts.token1Symbol, {
        wallet: "0",
        collateral: token1Collateral,
        asset: "0",
        debt: token1Debt,
        net: token1Net,
        usdNet: token1UsdNet,
      });

      return {
        token0: {
          usdPrice: token0Usd,
          collateral: token0Collateral,
          debt: token0Debt,
          asset: "0",
          net: token0Net,
          usdNet: token0UsdNet,
        },
        token1: {
          usdPrice: token1Usd,
          collateral: token1Collateral,
          debt: token1Debt,
          asset: "0",
          net: token1Net,
          usdNet: token1UsdNet,
        },
      };
    } catch (err) {
      throw new AaveQueryError("[Position Check] Failed to fetch Aave data", {
        cause: err,
      });
    }
  }

  async supplyCollateral({
      signingSupplyTokenContract,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      approve
    }) {
    return aaveSupply({
      signingSupplyTokenContract,
      signingAavePool: this.contracts.pool,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      approve,
      referralCode: 0
    });
  }

  async withdrawCollateral({
      withdrawTokenContract,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      to,
    }) {
    return aaveWithdraw({
      withdrawTokenContract,
      signingAavePool: this.contracts.pool,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      to,
    });
  }

  async borrow({
    borrowTokenContract,
    amount,
    assetDecimals,
    priceUsd,
    tokenSymbol,
    onBehalfOf,
  }) {
    return aaveBorrow({
      borrowTokenContract,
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

  async repay({
    signingRepayTokenContract,
    amount,
    assetDecimals,
    priceUsd,
    tokenSymbol,
    onBehalfOf,
    approve,
  }) {
    return aaveRepay({
      signingRepayTokenContract,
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

  // This supply is for earnings, but in practice it's the same as supplyCollateral
  async supply({
    signingSupplyTokenContract,
    amount,
    assetDecimals,
    priceUsd,
    tokenSymbol,
    approve,
  }) {
    return aaveSupply({
      signingSupplyTokenContract,
      signingAavePool: this.contracts.pool,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      approve,
      referralCode: 0,
    });
  }

  // This withdraw is for earnings, but in practice it's the same as withdrawCollateral
  async withdrawCollateral({
      withdrawTokenContract,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
    to,
  }) {
    return aaveWithdraw({
      withdrawTokenContract,
      signingAavePool: this.contracts.pool,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      to,
    });
  }
}

class MorphoLendingProvider extends BaseProvider {
  constructor({
    id,
    chain,
    chainNumericId,
    market,
    collateralSlot,
    morphoContract,
    tradingLtv,
    targetLtv,
  }) {
    super({
      id,
      protocol: "morpho",
      chain,
      marketType: "lending",
    });

    this.tokenTradingLTV = tradingLtv; // one-sided in Morpho
    this.tokenTargetLTV = targetLtv; // one-sided in Morpho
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
    this.marketMetrics = {
      totalSupplyAssets: BigInt(market.totalSupplyAssets),
      totalBorrowAssets: BigInt(market.totalBorrowAssets),
      collateralDecimals: Number(market.collateralDecimals),
      loanDecimals: Number(market.loanDecimals),
    };
  }

  /**
   * Fetch position using GraphQL API (for startup/scanning all markets).
   * This uses the Morpho indexer which may have delay.
   */
  async fetchProtocolPosition({ tokenContracts, userAddress }) {
    const marketPosition = await fetchMorphoPoolUserPosition(
      userAddress,
      this.marketUniqueKey,
      this.chainNumericId
    );
    if (!marketPosition) {
      // No user position, but we still need oracle prices
      const marketData = await fetchMorphoMarketPrices(this.marketUniqueKey, this.chainNumericId);
      const collateralOraclePrice = marketData.collateralAsset.oraclePriceUsd;
      const loanOraclePrice = marketData.loanAsset.oraclePriceUsd;
      const token0Usd = this.collateralSlot === "token0" ? String(collateralOraclePrice) : String(loanOraclePrice);
      const token1Usd = this.collateralSlot === "token1" ? String(collateralOraclePrice) : String(loanOraclePrice);

      logProviderTokenPosition(this.id, tokenContracts.token0Symbol, {
        wallet: "0",
        collateral: "0",
        asset: "0",
        debt: "0",
        net: "0",
        usdNet: "0",
      });
      logProviderTokenPosition(this.id, tokenContracts.token1Symbol, {
        wallet: "0",
        collateral: "0",
        asset: "0",
        debt: "0",
        net: "0",
        usdNet: "0",
      });
      return {
        token0: {
          usdPrice: token0Usd,
          collateral: "0",
          debt: "0",
          asset: "0",
          net: "0",
          usdNet: "0",
        },
        token1: {
          usdPrice: token1Usd,
          collateral: "0",
          debt: "0",
          asset: "0",
          net: "0",
          usdNet: "0",
        },
      };
    }
    const loanSlot = this.collateralSlot === "token0" ? "token1" : "token0";
    const collateralDecimals =
      this.collateralSlot === "token0"
        ? tokenContracts.token0Decimals
        : tokenContracts.token1Decimals;
    const loanDecimals =
      loanSlot === "token0"
        ? tokenContracts.token0Decimals
        : tokenContracts.token1Decimals;

    const collateralAmount = ethers.formatUnits(
      marketPosition.state.collateral,
      collateralDecimals
    );
    const debtAmount = ethers.formatUnits(
      marketPosition.state.borrowAssets,
      loanDecimals
    );

    const collateralAsset = marketPosition.market.collateralAsset;
    const loanAsset = marketPosition.market.loanAsset;
    const collateralOraclePrice = collateralAsset.oraclePriceUsd;
    const loanOraclePrice = loanAsset.oraclePriceUsd;

    const token0Collateral = this.collateralSlot === "token0" ? collateralAmount : "0";
    const token0Debt = loanSlot === "token0" ? debtAmount : "0";
    const token1Collateral = this.collateralSlot === "token1" ? collateralAmount : "0";
    const token1Debt = loanSlot === "token1" ? debtAmount : "0";
    const token0Usd = this.collateralSlot === "token0" ? String(collateralOraclePrice) : String(loanOraclePrice);
    const token1Usd = this.collateralSlot === "token1" ? String(collateralOraclePrice) : String(loanOraclePrice);
    const token0Net = (Number(token0Collateral) - Number(token0Debt)).toString();
    const token1Net = (Number(token1Collateral) - Number(token1Debt)).toString();
    const token0UsdNet = (Number(token0Net) * Number(token0Usd)).toString();
    const token1UsdNet = (Number(token1Net) * Number(token1Usd)).toString();

    logProviderTokenPosition(this.id, tokenContracts.token0Symbol, {
      wallet: "0",
      collateral: token0Collateral,
      asset: "0",
      debt: token0Debt,
      net: token0Net,
      usdNet: token0UsdNet,
    });
    logProviderTokenPosition(this.id, tokenContracts.token1Symbol, {
      wallet: "0",
      collateral: token1Collateral,
      asset: "0",
      debt: token1Debt,
      net: token1Net,
      usdNet: token1UsdNet,
    });

    return {
      token0: {
        usdPrice: token0Usd,
        collateral: token0Collateral,
        debt: token0Debt,
        asset: "0",
        net: token0Net,
        usdNet: token0UsdNet,
      },
      token1: {
        usdPrice: token1Usd,
        collateral: token1Collateral,
        debt: token1Debt,
        asset: "0",
        net: token1Net,
        usdNet: token1UsdNet,
      },
    };
  }

  /**
   * Fetch position using direct contract calls (for execution).
   * This uses RPC calls which reflect real-time on-chain state.
   * @param {Object} params
   * @param {Object} params.tokenContracts - Token contracts
   * @param {string} params.userAddress - User address
   * @param {Object} params.prices - Pre-fetched prices { token0Usd, token1Usd }
   */
  async fetchProtocolPositionOnchain({ tokenContracts, userAddress, prices }) {
    const { MarketParams } = await import("@morpho-org/blue-sdk");

    // Get market ID from market params
    const marketId = new MarketParams({
      loanToken: this.marketParams.loanToken,
      collateralToken: this.marketParams.collateralToken,
      oracle: this.marketParams.oracle,
      irm: this.marketParams.irm,
      lltv: BigInt(this.marketParams.lltv),
    }).id;

    // Fetch position directly from contract
    const position = await this.morphoContract.position(marketId, userAddress);
    const collateralWei = BigInt(position.collateral);
    const borrowShares = BigInt(position.borrowShares);

    // Fetch market data to convert shares to assets
    const marketData = await this.morphoContract.market(marketId);
    const totalBorrowAssets = BigInt(marketData.totalBorrowAssets);
    const totalBorrowShares = BigInt(marketData.totalBorrowShares);

    // Convert borrow shares to assets
    let borrowAssetsWei = 0n;
    if (totalBorrowShares > 0n && borrowShares > 0n) {
      borrowAssetsWei = (borrowShares * totalBorrowAssets) / totalBorrowShares;
    }

    const loanSlot = this.collateralSlot === "token0" ? "token1" : "token0";
    const collateralDecimals =
      this.collateralSlot === "token0"
        ? tokenContracts.token0Decimals
        : tokenContracts.token1Decimals;
    const loanDecimals =
      loanSlot === "token0"
        ? tokenContracts.token0Decimals
        : tokenContracts.token1Decimals;

    const collateralAmount = ethers.formatUnits(collateralWei, collateralDecimals);
    const debtAmount = ethers.formatUnits(borrowAssetsWei, loanDecimals);

    // Validate pre-fetched prices - required for accurate position calculation
    if (!prices || prices.token0Usd == null || prices.token1Usd == null) {
      throw new Error(`[Morpho Lending] Missing required price data for onchain position fetch: ${JSON.stringify(prices)}`);
    }
    const token0Usd = prices.token0Usd;
    const token1Usd = prices.token1Usd;

    const token0Collateral = this.collateralSlot === "token0" ? collateralAmount : "0";
    const token0Debt = loanSlot === "token0" ? debtAmount : "0";
    const token1Collateral = this.collateralSlot === "token1" ? collateralAmount : "0";
    const token1Debt = loanSlot === "token1" ? debtAmount : "0";
    const token0Net = (Number(token0Collateral) - Number(token0Debt)).toString();
    const token1Net = (Number(token1Collateral) - Number(token1Debt)).toString();
    const token0UsdNet = (Number(token0Net) * Number(token0Usd)).toString();
    const token1UsdNet = (Number(token1Net) * Number(token1Usd)).toString();

    logProviderTokenPosition(this.id, tokenContracts.token0Symbol, {
      wallet: "0",
      collateral: token0Collateral,
      asset: "0",
      debt: token0Debt,
      net: token0Net,
      usdNet: token0UsdNet,
    });
    logProviderTokenPosition(this.id, tokenContracts.token1Symbol, {
      wallet: "0",
      collateral: token1Collateral,
      asset: "0",
      debt: token1Debt,
      net: token1Net,
      usdNet: token1UsdNet,
    });

    return {
      token0: {
        usdPrice: token0Usd,
        collateral: token0Collateral,
        debt: token0Debt,
        asset: "0",
        net: token0Net,
        usdNet: token0UsdNet,
      },
      token1: {
        usdPrice: token1Usd,
        collateral: token1Collateral,
        debt: token1Debt,
        asset: "0",
        net: token1Net,
        usdNet: token1UsdNet,
      },
    };
  }

  calculateliquidityToTargetUsage(tokenKey, tokenUsdPrice) {
    if (this.loanSlot !== tokenKey) return null; // Morpho market is one way
    const supply = Number(
      ethers.formatUnits(this.marketMetrics.totalSupplyAssets, this.marketMetrics.loanDecimals)
    );
    const borrow = Number(
      ethers.formatUnits(this.marketMetrics.totalBorrowAssets, this.marketMetrics.loanDecimals)
    );
    const targetLtv = 0.9; // This is hardcoded as it's true for all vaults
    const available = supply * targetLtv - borrow;
    const price = Number(tokenUsdPrice);
    return available * price;
  }

  getTargetLtv(tokenKey) {
    if (this.loanSlot !== tokenKey) {
      throw new Error("Morpho target LTV requested for unsupported direction");
    }
    return Number(this.tokenTargetLTV);
  }

  getTradingLtv(tokenKey) {
    if (this.loanSlot !== tokenKey) {
      throw new Error("Morpho trading LTV requested for unsupported direction");
    }
    return Number(this.tokenTradingLTV);
  }

  async supplyCollateral({
      signingSupplyTokenContract,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      approve
    }) {
    return morphoSupplyCollateral({
      signingMorphoBlue: this.morphoContract,  
      signingSupplyTokenContract,
      marketParams: this.marketParams,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      approve
    });
  }

  async withdrawCollateral({
      withdrawTokenContract,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      to,
    }) {
    return morphoWithdrawCollateral({
      signingMorphoBlue: this.morphoContract,
      marketParams: this.marketParams,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      onBehalfOf: to,
      receiver: to,
    });
  }

  async borrow({
    amount,
    assetDecimals,
    priceUsd,
    tokenSymbol,
    onBehalfOf,
    receiver,
  }) {
    return morphoBorrow({
      signingMorphoBlue: this.morphoContract,
      marketParams: this.marketParams,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      onBehalfOf,
      receiver,
    });
  }

  async repay({
    signingRepayTokenContract,
    amount,
    assetDecimals,
    priceUsd,
    tokenSymbol,
    approve,
    onBehalfOf,
  }) {
    return morphoRepay({
      signingMorphoBlue: this.morphoContract,
      signingRepayTokenContract,
      marketParams: this.marketParams,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      approve,
      onBehalfOf,
    });
  }
}

class MorphoEarningProvider extends BaseProvider {
  constructor({
    id,
    chain,
    chainNumericId,
    market,
    assetSlot = null,
    signingVaultContract = null,
    signingAssetContract = null,
  }) {
    super({
      id,
      protocol: "morpho",
      chain,
      marketType: "earning",
    });
    this.chainNumericId = chainNumericId;
    this.marketUniqueKey = market.id;
    this.assetSymbol = market.assetSymbol;
    this.assetAddress = market.assetAddress?.toLowerCase();
    this.assetSlot = assetSlot;
    this.signingVaultContract = signingVaultContract;
    this.signingAssetContract = signingAssetContract;
  }

  /**
   * Fetch position using GraphQL API (for startup/scanning all markets).
   * This uses the Morpho indexer which may have delay.
   */
  async fetchProtocolPosition({ userAddress }) {
    if (!this.vault) {
      throw new Error("[Morpho Earning] Vault metadata missing on provider");
    }
    if (!this.assetSlot) {
      throw new Error("[Morpho Earning] assetSlot missing on provider");
    }

    const assetInfo = this.vault.asset || {};
    const userPosition = await fetchMorphoVaultUserPosition(
      this.chainNumericId,
      this.vault.address,
      userAddress
    );
    const rawAssets = userPosition?.state?.assets ?? "0";
    const decimals = assetInfo.decimals ?? 18;
    const asset = ethers.formatUnits(BigInt(rawAssets), decimals);
    const usdPrice = assetInfo.oraclePriceUsd ?? assetInfo.priceUsd ?? "0";
    const usdNet = (Number(asset) * Number(usdPrice)).toString();
    const symbol = assetInfo.symbol || this.assetSymbol || this.assetSlot;
    logProviderTokenPosition(this.id, symbol, {
      usdPrice,
      collateral: "0",
      debt: "0",
      asset,
      net: asset,
      usdNet,
    });

    return {
      [this.assetSlot]: {
        usdPrice,
        collateral: "0",
        debt: "0",
        asset,
        net: asset,
        usdNet,
      },
    };
  }

  /**
   * Fetch position using direct contract calls (for execution).
   * This uses RPC calls which reflect real-time on-chain state.
   * @param {Object} params
   * @param {string} params.userAddress - User address
   * @param {Object} params.prices - Pre-fetched prices { token0Usd, token1Usd }
   */
  async fetchProtocolPositionOnchain({ userAddress, prices }) {
    if (!this.signingVaultContract) {
      throw new Error("[Morpho Earning] Vault contract missing on provider for onchain fetch");
    }
    if (!this.assetSlot) {
      throw new Error("[Morpho Earning] assetSlot missing on provider");
    }

    // Get user's vault shares directly from contract
    const shares = await this.signingVaultContract.balanceOf(userAddress);
    const sharesBI = BigInt(shares);

    // Convert shares to assets using the vault's conversion function
    let assetsWei = 0n;
    if (sharesBI > 0n) {
      assetsWei = await this.signingVaultContract.convertToAssets(sharesBI);
    }

    // Validate vault metadata is available
    if (!this.vault || !this.vault.asset) {
      throw new Error("[Morpho Earning] Vault asset metadata missing for onchain position fetch");
    }
    const assetInfo = this.vault.asset;
    if (assetInfo.decimals == null) {
      throw new Error("[Morpho Earning] Asset decimals missing in vault metadata");
    }
    const decimals = assetInfo.decimals;
    const asset = ethers.formatUnits(assetsWei, decimals);

    // Validate pre-fetched prices - required for accurate position calculation
    if (!prices) {
      throw new Error("[Morpho Earning] Missing required price data for onchain position fetch");
    }
    const priceValue = this.assetSlot === "token0" ? prices.token0Usd : prices.token1Usd;
    if (priceValue == null) {
      throw new Error(`[Morpho Earning] Missing price for ${this.assetSlot} in onchain position fetch`);
    }
    const usdPrice = priceValue;
    const usdNet = (Number(asset) * Number(usdPrice)).toString();

    // Symbol should be available from vault metadata
    if (!assetInfo.symbol && !this.assetSymbol) {
      throw new Error("[Morpho Earning] Asset symbol missing in vault metadata");
    }
    const symbol = assetInfo.symbol || this.assetSymbol;

    logProviderTokenPosition(this.id, symbol, {
      usdPrice,
      collateral: "0",
      debt: "0",
      asset,
      net: asset,
      usdNet,
    });

    return {
      [this.assetSlot]: {
        usdPrice,
        collateral: "0",
        debt: "0",
        asset,
        net: asset,
        usdNet,
      },
    };
  }

  async supply({ amount, assetDecimals, tokenSymbol, priceUsd, receiver = null, approve = true }) {
    if (!this.signingVaultContract || !this.signingAssetContract) {
      throw new Error("[Morpho Earning] Vault or asset contract missing on provider");
    }

    return morphoSupplyVault({
      signingVaultContract: this.signingVaultContract,
      signingAssetContract: this.signingAssetContract,
      amount,
      assetDecimals,
      tokenSymbol,
      priceUsd,
      receiver,
      approve,
    });
  }

  async withdraw({ receiver = null, owner = null, sharesAmount = "max", assetDecimals, tokenSymbol, priceUsd }) {
    if (!this.signingVaultContract) {
      throw new Error("[Morpho Earning] Vault contract missing on provider");
    }

    return morphoRedeemVault({
      signingVaultContract: this.signingVaultContract,
      receiver,
      owner,
      sharesAmount,
      assetDecimals,
      tokenSymbol,
      priceUsd,
    });
  }
}

// Simple mixin helper to graft capability class prototypes onto provider classes.
// Basically hooks up `LendingBehavior` and `EarningBehavior` base classes to `AaveProvider` and `MorphoProvider` target classes.
function applyMixins(targetClass, baseClasses) {
  for (const baseClass of baseClasses) {
    Object.getOwnPropertyNames(baseClass.prototype).forEach((name) => {
      if (name === "constructor") return;
      if (Object.prototype.hasOwnProperty.call(targetClass.prototype, name)) {
        return; // keep provider's implementation if it exists
      }
      // If provider implementation doesn't exist, copy from base class, which include methods that throw if not implemented.
      // This essentially helps enforce that the provider implements the required methods at run time.
      Object.defineProperty(
        targetClass.prototype,
        name,
        Object.getOwnPropertyDescriptor(baseClass.prototype, name)
      );
    });
  }
}

applyMixins(AaveProvider, [LendingBehavior, EarningBehavior]);
applyMixins(MorphoLendingProvider, [LendingBehavior]);
applyMixins(MorphoEarningProvider, [EarningBehavior]);

function createProviderId(protocol, parts = []) {
  return [protocol, ...parts].join(":");
}

export async function createAaveProvider({
  chain,
  tokenContracts,
  signingWallet,
  safetyMarginPercent,
  roundingMarginPercent,
  targetNumTrades,
}) {
  const poolProxyAddress = address[chain].aave.poolProxy;

  const aaveContracts = await initializeAaveContracts(
    poolProxyAddress,
    signingWallet,
    tokenContracts.addresses.token0,
    tokenContracts.addresses.token1
  );

  const t0 = aaveContracts.tokenData.token0;
  const t1 = aaveContracts.tokenData.token1;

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
    tokenContracts.token0Symbol,
    tokenContracts.token1Symbol,
  ]);

  return new AaveProvider({
    id,
    chain,
    tokenContracts,
    aaveContracts,
    tokenTradingLTV,
    tokenTargetLTV,
  });
}

function createMorphoLendingProvider({
  chain,
  chainNumericId,
  selectedMarket,
  collateralSlot,
  morphoContract,
  safetyMarginPercent,
  targetNumTrades,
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

  return new MorphoLendingProvider({
    id,
    chain,
    chainNumericId,
    market: selectedMarket,
    collateralSlot,
    morphoContract,
    tradingLtv,
    targetLtv,
  });
}

async function createMorphoLendingProviders({ chain, tokenContracts, morphoContract, safetyMarginPercent, targetNumTrades }) {
  const result = [];
  const chainNumericId = chainIds[chain];
  if (!chainNumericId) {
    throw new Error(`[Lending] Unsupported chain for Morpho lending providers: ${chain}`);
  }

  const collateralSlots = ["token0", "token1"];

  for (const collateralSlot of collateralSlots) {
    const loanSlot = collateralSlot === "token0" ? "token1" : "token0";
    const collateralAddress = tokenContracts.addresses[collateralSlot];
    const loanAddress = tokenContracts.addresses[loanSlot];
    try {
      const markets = await loadMorphoPools(collateralAddress, loanAddress, chain);
      if (!markets.length) {
        console.log(
          `[Lending] No Morpho markets for ${collateralSlot} collateral and ${loanSlot} debt on ${chain}`
        );
        continue;
      }

      for (const market of markets) {
        const provider = createMorphoLendingProvider({
          chain,
          chainNumericId,
          selectedMarket: market,
          collateralSlot,
          morphoContract,
          safetyMarginPercent,
          targetNumTrades,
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

function createMorphoEarningProvider({ chain, chainNumericId, vault, assetSlot, assetContract }) {
  const id = createProviderId("morpho", [chain, "vault", vault.address]);
  const signer = assetContract.runner;
  if (!signer) {
    throw new Error("[Earning] Asset contract missing signer/runner");
  }
  const signingVaultContract = new ethers.Contract(vault.address, metaMorphoAbi, signer);
  const signingAssetContract = assetContract || null;
  return new MorphoEarningProvider({
    id,
    chain,
    chainNumericId,
    market: {
      id: vault.address,
      assetSymbol: vault.asset?.symbol,
      assetAddress: vault.asset?.address,
    },
    assetSlot,
    signingVaultContract,
    signingAssetContract,
  });
}

async function createMorphoEarningProviders({ chain, tokenContracts }) {
  const result = [];
  const chainNumericId = chainIds[chain];

  const assets = [
    { slot: "token0", address: tokenContracts.addresses.token0, contract: tokenContracts.token0 },
    { slot: "token1", address: tokenContracts.addresses.token1, contract: tokenContracts.token1 },
  ];

  for (const { slot, address: assetAddress, contract: assetContract } of assets) {
    try {
      const vaults = await loadMorphoVaults(assetAddress, chain);
      if (!vaults.length) {
        console.log(`[Earning] No Morpho vaults for asset ${assetAddress} on ${chain}`);
        continue;
      }

      for (const vault of vaults) {
        const provider = createMorphoEarningProvider({
          chain,
          chainNumericId,
          vault,
          assetSlot: slot,
          assetContract,
        });
        provider.state = vault.state;
        provider.vault = vault;
        result.push(provider);
        console.log(`[Earning] Added Morpho vault provider ${vault.symbol || vault.address}`);
      }
    } catch (err) {
      console.log(`[Earning] Failed to load Morpho vaults for asset ${assetAddress} on ${chain}`);
      throw err;
    }
  }

  return result;
}

async function buildProvidersList({
  chain,
  tokenContracts,
  signingWallet,
  safetyMarginPercent,
  roundingMarginPercent,
  targetNumTrades,
}) {
  const providerMap = {};

  const aaveProvider = await createAaveProvider({
    chain,
    tokenContracts,
    signingWallet,
    safetyMarginPercent,
    roundingMarginPercent,
    targetNumTrades,
  });
  providerMap[aaveProvider.id] = aaveProvider;

  const morphoContract = createMorphoBlueContract(chain, signingWallet);
  const morphoProviders = await createMorphoLendingProviders({
    chain,
    tokenContracts,
    morphoContract,
    safetyMarginPercent,
    targetNumTrades,
  });
  for (const provider of morphoProviders) {
    providerMap[provider.id] = provider;
  }

  const morphoVaultProviders = await createMorphoEarningProviders({
    chain,
    tokenContracts,
  });
  for (const provider of morphoVaultProviders) {
    providerMap[provider.id] = provider;
  }

  return providerMap;
}

// Enum returned along side `Position.MULTI_MARKET` to indicate which markets have position
// Returned as a vector of unique `Market` enums by `determinePosition`
export const MultiMarketPosition = {
  TOKEN0_LEND: 'TOKEN0_LEND',
  TOKEN1_LEND: 'TOKEN1_LEND',
  TOKEN0_EARN: 'TOKEN0_EARN',
  TOKEN1_EARN: 'TOKEN1_EARN',
};

export class LendingProviderManager {
  constructor({ providerMap, bestLending = {}, bestEarning = {}, tokenContracts }) {
    this.providerMap = providerMap;
    this.bestMarkets = {
      bestLending,
      bestEarning,
    };
    this.nonZeroMarketIds = [];
    this.tokenContracts = tokenContracts;
    this.totalPosition = {};
  }

  /**
   * Build manager and auto-select best markets based on position data.
   * Discovers all available markets and checks positions in all of them.
   */
  static async build({
    chain,
    tokenContracts,
    signingWallet,
    safetyMarginPercent,
    roundingMarginPercent,
    targetNumTrades,
    walletPosition = null,
    userAddress = null,
    skipValidation = false,
  }) {
    if (!walletPosition || !userAddress) {
      throw new Error("[Lending Provider] Missing wallet position or user address for best provider computation");
    }

    // Discover all available lending and earning providers
    const providerMap = await buildProvidersList({
      chain,
      tokenContracts,
      signingWallet,
      safetyMarginPercent,
      roundingMarginPercent,
      targetNumTrades,
    });

    const manager = new LendingProviderManager({ providerMap, tokenContracts });

    // Check positions in all available providers
    await manager.checkProtocolPosition({
      tokenContracts,
      userAddress,
    });

    try {
      const token0Totals = {
        wallet: Number(walletPosition.token0.wallet),
        collateral: Number(manager.totalPosition.token0.collateral),
        debt: Number(manager.totalPosition.token0.debt),
        asset: Number(manager.totalPosition.token0.asset),
      };
      const token1Totals = {
        wallet: Number(walletPosition.token1.wallet),
        collateral: Number(manager.totalPosition.token1.collateral),
        debt: Number(manager.totalPosition.token1.debt),
        asset: Number(manager.totalPosition.token1.asset),
      };
      console.log("[Lending Provider] Token totals:", { token0Totals, token1Totals });
      const p0 = Number(manager.totalPosition.token0.usdPrice);
      const p1 = Number(manager.totalPosition.token1.usdPrice);
      console.log("[Lending Provider] Token prices:", { token0Usd: p0, token1Usd: p1 });
      const net0 = token0Totals.wallet + token0Totals.collateral + token0Totals.asset - token0Totals.debt;
      const net1 = token1Totals.wallet + token1Totals.collateral + token1Totals.asset - token1Totals.debt;
      const positionData = {
        token0UsdPrice: p0,
        token1UsdPrice: p1,
        token0TotalUsdNet: net0 * p0,
        token1TotalUsdNet: net1 * p1,
      };

      // Calculating best lending providers requires the following `positionData`:
      // 1. Token USD price to calculate liquidity to target usage
      // 2. User total USD net balance to calculate fully leveraged liquidity required
      const bestLending = manager.getBestLendingProviders({
        positionData,
      });

      // Calculating best earning providers requires the following `positionData`:
      // 1. Token USD price to calculate TVL
      // 2. User total USD net balance to calculate minimum required TVL (net balance times a multiplier)
      const bestEarning = manager.getBestEarningProviders({
        positionData,
      });
      console.log("[Lending Provider] Best lending providers:", bestLending);
      console.log("[Lending Provider] Best earning providers:", bestEarning);
      manager.bestMarkets = {
        bestLending,
        bestEarning,
      };
    } catch (err) {
      console.error("[Lending Provider] Failed to precompute best providers", err);
    }

    // Check that non-zero markets are included in best markets, which are just set
    if (!skipValidation) {
      manager.validateNonZeroMarkets();
    }

    return manager;
  }

  /**
   * Build manager with hardcoded best markets (for testing).
   * Only creates providers for the specified markets - skips market discovery.
   */
  static async buildTest({
    chain,
    tokenContracts,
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
    if (bestMarkets.bestLending?.token0?.id) marketIds.add(bestMarkets.bestLending.token0.id);
    if (bestMarkets.bestLending?.token1?.id) marketIds.add(bestMarkets.bestLending.token1.id);
    if (bestMarkets.bestEarning?.token0?.id) marketIds.add(bestMarkets.bestEarning.token0.id);
    if (bestMarkets.bestEarning?.token1?.id) marketIds.add(bestMarkets.bestEarning.token1.id);

    console.log(`[Lending Provider] Building providers for ${marketIds.size} unique markets...`);

    for (const marketId of marketIds) {
      if (providerMap[marketId]) continue; // Already created

      if (marketId.startsWith("aave:")) {
        // Aave provider
        console.log(`[Lending Provider] Creating Aave provider: ${marketId}`);
        const aaveProvider = await createAaveProvider({
          chain,
          tokenContracts,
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
        const normalizedToken0 = tokenContracts.addresses.token0.toLowerCase();
        const assetSlot = normalizedVaultAsset === normalizedToken0 ? "token0" : "token1";
        const assetContract = assetSlot === "token0" ? tokenContracts.token0 : tokenContracts.token1;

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

        const provider = createMorphoLendingProvider({
          chain,
          chainNumericId,
          selectedMarket: marketData,
          collateralSlot,
          morphoContract,
          safetyMarginPercent,
          targetNumTrades,
        });
        providerMap[provider.id] = provider;
      } else {
        console.warn(`[Lending Provider] Unknown market ID format: ${marketId}`);
      }
    }

    // Create manager with only the specified providers
    const manager = new LendingProviderManager({ providerMap, tokenContracts });
    manager.bestMarkets = bestMarkets;

    // Check positions only in the created providers
    await manager.checkProtocolPosition({
      tokenContracts,
      userAddress,
    });

    console.log(`[Lending Provider] Created ${Object.keys(providerMap).length} providers for testing`);
    return manager;
  }

  // Return a map from provider id to array of `MultiMarketPosition` enums
  // Value is an array because one market id can correspond to multiple positions (lend and earn)
  // This is especially true for Aave, which supports both lending and earning on the same market
  getBestMarketIds() {
    const entries = [
      [this.bestMarkets?.bestLending?.token0?.id, MultiMarketPosition.TOKEN0_LEND],
      [this.bestMarkets?.bestLending?.token1?.id, MultiMarketPosition.TOKEN1_LEND],
      [this.bestMarkets?.bestEarning?.token0?.id, MultiMarketPosition.TOKEN0_EARN],
      [this.bestMarkets?.bestEarning?.token1?.id, MultiMarketPosition.TOKEN1_EARN],
    ].filter(([id]) => Boolean(id)); // Destructure to the first element and filter to non-null

    if (entries.length !== 0 && entries.length !== 4) {
      throw new Error("[Lending Provider] Incomplete best markets id");
    }

    const map = {};
    for (const [id, positionType] of entries) {
      if (!map[id]) {
        map[id] = [];
      }
      map[id].push(positionType);
    }
    return map; // plain object map id -> [enum]
  }

  getBestMarkets() {
    const ids = Object.keys(this.getBestMarketIds());
    const markets = ids.map((id) => this.providerMap[id]).filter(Boolean);
    if (markets.length !== ids.length) {
      throw new Error("[Lending Provider] Some best markets not found in provider map");
    }
    return markets;
  }

  // Return a vector of `MultiMarketPosition` enums indicating which markets have non-zero position
  getMultiMarketPosition() {
    const multiMarketPosition = [];
    const bestMarketIds = this.getBestMarketIds();
    for (const nonZeroId of this.nonZeroMarketIds) {
      const positionEnum = bestMarketIds[nonZeroId];
      if (positionEnum) {
        multiMarketPosition.push(positionEnum);
      } else {
        throw new Error(
          `[Lending Provider] Non-zero position market ${nonZeroId} not included in best markets`
        );
      }
    }
    // This should be unique, as `nonZeroMarketIds` is already validated in `checkPosition`
    return multiMarketPosition;
  }

  validateNonZeroMarkets() {
    const bestMarketIds = Object.keys(this.getBestMarketIds());
    // Check for inclusion in bestMarketIds if set
    if (bestMarketIds.length > 0) {
      for (const nonZeroId of this.nonZeroMarketIds) {
        if (!bestMarketIds.includes(nonZeroId)) {
          throw new Error(
            `[Lending Provider] Non-zero position market ${nonZeroId} not included in best markets ${bestMarketIds.join(
              ", "
            )}`
          );
        }
      }
    }
    // Check for duplicates
    const uniqueIds = new Set(this.nonZeroMarketIds);
    if (uniqueIds.size !== this.nonZeroMarketIds.length) {
      throw new Error("[Lending Provider] Duplicate non-zero position market IDs found");
    }
  }

  getActiveMarketTradingLtv() {
    return {
      token0: this.bestMarkets.bestLending?.token0?.tradingLtv || null,
      token1: this.bestMarkets.bestLending?.token1?.tradingLtv || null,
    };
  }

  getActiveMarketTargetLtv() {
    return {
      token0: this.bestMarkets.bestLending?.token0?.targetLtv || null,
      token1: this.bestMarkets.bestLending?.token1?.targetLtv || null,
    };
  }

  getBestLendingProviders({ positionData }) {
    const netUsd = positionData.token0TotalUsdNet + positionData.token1TotalUsdNet;
    if (netUsd <= 0) {
      throw new Error("[Lending Provider] Cannot select best providers with non-positive USD net balance");
    }

    const tokens = ["token0", "token1"];
    const bestProviders = {};

    for (const tokenKey of tokens) {
      const candidates = [];
      const tokenUsdPrice = Number(positionData[`${tokenKey}UsdPrice`]);

      for (const provider of Object.values(this.providerMap)) {
        if (provider instanceof MorphoEarningProvider) {
          console.log(`[Lending Provider] Skipping earning-only provider ${provider.id} for lending selection`);
          continue;
        }
        if (provider.protocol === "morpho" && provider.loanSlot !== tokenKey) {
          console.log(`[Lending Provider] Skipping Morpho provider ${provider.id} for unsupported lending direction ${tokenKey}`);
          continue; // Morpho markets are one sided
        }

        const targetLtv = provider.getTargetLtv(tokenKey);
        const tradingLtv = provider.getTradingLtv(tokenKey);

        const liquidityToTargetUsage = provider.calculateliquidityToTargetUsage(tokenKey, tokenUsdPrice);

        const leverageRatio = 1 / (1 - targetLtv);
        const fullyLeveragedLiquidityRequired =
          netUsd * leverageRatio;

        // Filter step 1: Only consider markets where available liquidty before reaching the kink in interest curve is greater than liquidity required
        if (liquidityToTargetUsage > fullyLeveragedLiquidityRequired) {
          console.log(`[Lending Provider] Candidate market for ${tokenKey} on provider ${provider.id}: liquidityToTargetUsage=${liquidityToTargetUsage}, fullyLeveragedLiquidityRequired=${fullyLeveragedLiquidityRequired}, targetLtv=${targetLtv}, tradingLtv=${tradingLtv}`);
          candidates.push({
            provider,
            liquidityToTargetUsage,
            fullyLeveragedLiquidityRequired,
            targetLtv,
            tradingLtv,
          });
        } else {
          console.log(`[Lending Provider] Rejected market for ${tokenKey} on provider ${provider.id}: insufficient liquidity (liquidityToTargetUsage=${liquidityToTargetUsage}, fullyLeveragedLiquidityRequired=${fullyLeveragedLiquidityRequired})`);
        }
      }

      if (!candidates.length) {
        throw new Error(
          `[Lending Provider] No pools left after liquidity filtering for ${tokenKey}`
        );
      }

      candidates.forEach((c) => {
        console.log(`[Lending Provider] Post-filter candidate for ${tokenKey} on provider ${c.provider.id}: liquidityToTargetUsage=${c.liquidityToTargetUsage}, fullyLeveragedLiquidityRequired=${c.fullyLeveragedLiquidityRequired}, targetLtv=${c.targetLtv}, tradingLtv=${c.tradingLtv}`);
      });

      // Filter step 2: Select the market(s) with the highest trading LTV
      const maxLtv = Math.max(...candidates.map((c) => c.tradingLtv));
      const topByLtv = candidates.filter((c) => c.tradingLtv === maxLtv);
      
      // Filter step 3: From these, select the one with the highest liquidity to target usage
      const maxLiquidity = Math.max(...topByLtv.map((c) => c.liquidityToTargetUsage));
      const bestCandidate = topByLtv.find((c) => c.liquidityToTargetUsage === maxLiquidity);

      bestProviders[tokenKey] = {
        id: bestCandidate.provider.id,
        liquidityToTargetUsage: bestCandidate.liquidityToTargetUsage,
        fullyLeveragedLiquidityRequired:
          bestCandidate.fullyLeveragedLiquidityRequired,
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
        if (!isAave && !isMorphoVault) continue;

        let tvlToken = null;
        let apy = null;

        // Step 1: Fetch TVL and APY from all providers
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
          const rawTotalAssets = state.totalAssets ?? "0";
          try {
            tvlToken = Number(ethers.formatUnits(BigInt(rawTotalAssets), decimals));
          } catch {
            tvlToken = null;
          }
          apy = Number(
            state.weeklyNetApy ??
              0
          );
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
          continue;
        }

        if (!Number.isFinite(apy)) {
          apy = 0;
        }

        candidates.push({ provider, tvlToken, tvlUsd, apy });
      }

      if (!candidates.length) {
        throw new Error("[Earning] No candidates found for " + tokenKey);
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
   * Check protocol positions using GraphQL API (for startup/scanning all markets).
   * This uses the Morpho indexer which may have delay.
   * Used during program startup to scan all available providers.
   */
  async checkProtocolPosition({ tokenContracts, userAddress }) {
    const total = {
      token0: { collateral: 0, debt: 0, asset: 0, usdNet: 0, usdPrice: null },
      token1: { collateral: 0, debt: 0, asset: 0, usdNet: 0, usdPrice: null },
    };

    // If bestMarkets is available, we only check the 4 active providers.
    // Otherwise check all available providers, which is the case when the program starts.
    const bestMarkets = this.getBestMarkets();
    const providers =
      bestMarkets.length > 0 ? bestMarkets : Object.values(this.providerMap);

    for (const provider of providers) {
      try {
        // Position is also stored in provider instance as a class variable
        const position = await provider.fetchPosition({ tokenContracts, userAddress });
        console.log(`[Lending Provider] Fetched position for ${provider.id}:`, position);

        // Keep nonZeroMarketIds up to date
        if (provider.hasNonZeroPosition()) {
          if (!this.nonZeroMarketIds.includes(provider.id)) {
            this.nonZeroMarketIds.push(provider.id);
          }
        } else {
          const idx = this.nonZeroMarketIds.indexOf(provider.id);
          if (idx !== -1) {
            this.nonZeroMarketIds.splice(idx, 1);
          }
        }

        if (position.token0) {
          // These need fallback to zero because some providers, e.g. Morpho vault, only have one token side.
          total.token0.collateral += Number(position.token0.collateral ?? 0);
          total.token0.debt += Number(position.token0.debt ?? 0);
          total.token0.asset += Number(position.token0.asset ?? 0);
          total.token0.usdNet += Number(position.token0.usdNet ?? 0);
          // Use the first non-zero Usd price that appears.
          // Warning: this is only used for calculating the initial net balance, and shouldn't be used for trading, because it depends on specific protocol's oracle.
          const priceNum = Number(position.token0.usdPrice ?? 0);
          if (priceNum > 0 && (total.token0.usdPrice == null || total.token0.usdPrice === 0)) {
            total.token0.usdPrice = priceNum;
          }
        }
        if (position.token1) {
          // These need fallback to zero because some providers, e.g. Morpho vault, only have one token side.
          total.token1.collateral += Number(position.token1.collateral ?? 0);
          total.token1.debt += Number(position.token1.debt ?? 0);
          total.token1.asset += Number(position.token1.asset ?? 0);
          total.token1.usdNet += Number(position.token1.usdNet ?? 0);
          // Use the first non-zero Usd price that appears.
          // Warning: this is only used for calculating the initial net balance, and shouldn't be used for trading, because it depends on specific protocol's oracle.
          const priceNum = Number(position.token1.usdPrice ?? 0);
          if (priceNum > 0 && (total.token1.usdPrice == null || total.token1.usdPrice === 0)) {
            total.token1.usdPrice = priceNum;
          }
        }

        console.log(`[Lending Provider] Updated totals after ${provider.id}:`, total);
      } catch (err) {
        console.error(`[Lending Provider] Failed to fetch position for ${provider.id}`, err);
      }
    }

    // Store total position to provider manager
    this.totalPosition = total;

    this.nonZeroMarketIds.forEach((id) => {
      console.log(`[Lending Provider] Non-zero position market: ${id}`);
      console.log(`[Lending Provider] Non-zero position details:`, this.providerMap[id].position);
    });

    // Validate that the non-zero markets are included in best markets if set
    this.validateNonZeroMarkets();
  }

  /**
   * Check protocol positions using direct contract calls (for execution).
   * This uses RPC calls which reflect real-time on-chain state.
   * Requires best markets to be already selected (errors if not).
   * Used during trade execution for real-time position updates.
   */
  async checkProtocolPositionOnchain({ tokenContracts, userAddress }) {
    const bestMarkets = this.getBestMarkets();
    if (bestMarkets.length === 0) {
      throw new Error("[Lending Provider] checkProtocolPositionOnchain requires best markets to be set");
    }

    const total = {
      token0: { collateral: 0, debt: 0, asset: 0, usdNet: 0, usdPrice: null },
      token1: { collateral: 0, debt: 0, asset: 0, usdNet: 0, usdPrice: null },
    };

    // Step 1: Find Aave provider first to get prices (Aave uses on-chain oracle calls)
    const aaveProvider = bestMarkets.find((p) => p.protocol === "aave");
    let prices = { token0Usd: "0", token1Usd: "0" };

    if (aaveProvider) {
      try {
        // Aave's fetchProtocolPosition already uses contract calls for prices
        const aavePosition = await aaveProvider.fetchPosition({ tokenContracts, userAddress });
        prices = {
          token0Usd: aavePosition.token0?.usdPrice ?? "0",
          token1Usd: aavePosition.token1?.usdPrice ?? "0",
        };
        console.log(`[Lending Provider] Got prices from Aave oracle: token0=${prices.token0Usd}, token1=${prices.token1Usd}`);

        // Aggregate Aave position
        this._aggregatePosition(total, aavePosition, aaveProvider);
      } catch (err) {
        console.error(`[Lending Provider] Failed to fetch Aave position for prices:`, err);
        throw err;
      }
    }

    // Step 2: Fetch positions from other providers using onchain method with pre-fetched prices
    for (const provider of bestMarkets) {
      if (provider.protocol === "aave") {
        continue; // Already processed above
      }

      try {
        // Use fetchPositionOnchain which calls the contract-based method
        const position = await provider.fetchPositionOnchain({
          tokenContracts,
          userAddress,
          prices,
        });
        console.log(`[Lending Provider] Fetched onchain position for ${provider.id}:`, position);

        // Aggregate position
        this._aggregatePosition(total, position, provider);
      } catch (err) {
        console.error(`[Lending Provider] Failed to fetch onchain position for ${provider.id}`, err);
      }
    }

    // Store total position to provider manager
    this.totalPosition = total;

    this.nonZeroMarketIds.forEach((id) => {
      console.log(`[Lending Provider] Non-zero position market: ${id}`);
      console.log(`[Lending Provider] Non-zero position details:`, this.providerMap[id].position);
    });

    // Validate that the non-zero markets are included in best markets
    this.validateNonZeroMarkets();
  }

  /**
   * Helper to aggregate a provider's position into the total.
   * Also updates nonZeroMarketIds tracking.
   */
  _aggregatePosition(total, position, provider) {
    // Keep nonZeroMarketIds up to date
    if (provider.hasNonZeroPosition()) {
      if (!this.nonZeroMarketIds.includes(provider.id)) {
        this.nonZeroMarketIds.push(provider.id);
      }
    } else {
      const idx = this.nonZeroMarketIds.indexOf(provider.id);
      if (idx !== -1) {
        this.nonZeroMarketIds.splice(idx, 1);
      }
    }

    if (position.token0) {
      total.token0.collateral += Number(position.token0.collateral ?? 0);
      total.token0.debt += Number(position.token0.debt ?? 0);
      total.token0.asset += Number(position.token0.asset ?? 0);
      total.token0.usdNet += Number(position.token0.usdNet ?? 0);
      const priceNum = Number(position.token0.usdPrice ?? 0);
      if (priceNum > 0 && (total.token0.usdPrice == null || total.token0.usdPrice === 0)) {
        total.token0.usdPrice = priceNum;
      }
    }
    if (position.token1) {
      total.token1.collateral += Number(position.token1.collateral ?? 0);
      total.token1.debt += Number(position.token1.debt ?? 0);
      total.token1.asset += Number(position.token1.asset ?? 0);
      total.token1.usdNet += Number(position.token1.usdNet ?? 0);
      const priceNum = Number(position.token1.usdPrice ?? 0);
      if (priceNum > 0 && (total.token1.usdPrice == null || total.token1.usdPrice === 0)) {
        total.token1.usdPrice = priceNum;
      }
    }

    console.log(`[Lending Provider] Updated totals after ${provider.id}:`, total);
  }

  async supplyCollateral(market, params) {
    const key = market || "token0";
    const providerId = this.bestMarkets?.bestLending?.[key]?.id;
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
    const providerId = this.bestMarkets?.bestLending?.[key]?.id;
    if (!providerId) throw new Error("[Lending Provider] No active lending market set for withdrawCollateral");
    const provider = this.providerMap[providerId];
    return provider.withdrawCollateral(params);
  }

  async borrow(market, params) {
    const key = market || "token0";
    const providerId = this.bestMarkets?.bestLending?.[key]?.id;
    if (!providerId) throw new Error("[Lending Provider] No active lending market set for borrow");
    const provider = this.providerMap[providerId];
    if (!provider) throw new Error(`[Lending Provider] Provider not found for borrow: ${providerId}`);
    return provider.borrow(params);
  }

  async repay(market, params) {
    const key = market || "token0";
    const providerId = this.bestMarkets?.bestLending?.[key]?.id;
    if (!providerId) throw new Error("[Lending Provider] No active lending market set for repay");
    const provider = this.providerMap[providerId];
    if (!provider) throw new Error(`[Lending Provider] Provider not found for repay: ${providerId}`);
    return provider.repay(params);
  }

  /**
   * Get the position data and trading LTV for the selected lending provider for a specific market.
   * This should be used for leverage/deleverage operations instead of the aggregated position data.
   */
  getLendingProviderPositionData(market) {
    const key = market || "token0";
    const bestMarket = this.bestMarkets?.bestLending?.[key];
    if (!bestMarket) throw new Error(`[Lending Provider] No active lending market set for ${key}`);

    const provider = this.providerMap[bestMarket.id];
    if (!provider) throw new Error(`[Lending Provider] Provider not found: ${bestMarket.id}`);
    if (!provider.position) throw new Error(`[Lending Provider] Provider position not fetched for: ${bestMarket.id}`);

    return {
      position: provider.position,
      tradingLtv: bestMarket.tradingLtv,
      targetLtv: bestMarket.targetLtv,
      providerId: bestMarket.id,
    };
  }

  /**
   * Get the position data for the selected earning provider for a specific market.
   * This should be used for supply/withdraw operations instead of the aggregated position data.
   */
  getEarningProviderPositionData(market) {
    const key = market || "token0";
    const bestMarket = this.bestMarkets?.bestEarning?.[key];
    if (!bestMarket) throw new Error(`[Earning Provider] No active earning market set for ${key}`);

    const provider = this.providerMap[bestMarket.id];
    if (!provider) throw new Error(`[Earning Provider] Provider not found: ${bestMarket.id}`);
    if (!provider.position) throw new Error(`[Earning Provider] Provider position not fetched for: ${bestMarket.id}`);

    return {
      position: provider.position,
      providerId: bestMarket.id,
    };
  }
}

export {
  BaseProvider,
  LendingBehavior,
  EarningBehavior,
  AaveProvider,
  MorphoLendingProvider,
  MorphoEarningProvider,
};
