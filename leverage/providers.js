import { ethers } from "ethers";
import { chainId as chainIds } from "../config/chainIdConfig.js";
import { address } from "../config/addressConfig.js";
import { loadMarkets, fetchMarketPosition, morphoSupplyCollateral, morphoWithdrawCollateral, morphoBorrow, morphoRepay, createMorphoBlueContract } from "./morpho.js";
import { AaveQueryError } from "../errors.js";
import { aaveSupply, aaveWithdraw, aaveBorrow, aaveRepay, initializeAaveContracts } from "./aave.js";
import { calculateTargetLtv } from "./utils.js";

class BaseLendingProvider {
  constructor({ id, protocol, tokenTradingLTV, tokenTargetLTV, metadata = {} }) {
    if (!id || !protocol) {
      throw new Error("Lending provider requires id and protocol");
    }
    this.id = id;
    this.protocol = protocol;
    this.metadata = metadata;
    this.position = null;
    this.tokenTradingLTV = tokenTradingLTV; // two-sided for token0 and token1 in Aave; one-sided in Morpho
    this.tokenTargetLTV = tokenTargetLTV; // two-sided for token0 and token1 in Aave; one-sided in Morpho
  }

  async fetchPosition(context) {
    const position = await this.fetchProtocolPosition(context);
    this.position = position;
    return {
      position: this.position,
    };
  }

  // Subclasses must implement this to return the position object
  async fetchProtocolPosition() {
    throw new Error("fetchProtocolPosition must be implemented");
  }

  // Supply collateral
  async supplyCollateral() {
    throw new Error("supplyCollateral must be implemented");
  }

  // Optional generic supply hook (non-collateral)
  async supply() {
    // Intentionally blank; override if needed
  }

  // Withdraw collateral
  async withdraw() {
    throw new Error("withdraw must be implemented");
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

class AaveLendingProvider extends BaseLendingProvider {
  constructor({ id, chain, tokenContracts, aaveContracts, tokenTradingLTV, tokenTargetLTV }) {
    super({
      id,
      protocol: "aave",
      tokenTradingLTV,
      tokenTargetLTV,
      metadata: {
        chain,
        poolProxyAddress: aaveContracts.addresses.poolProxy,
        oracleAddress: aaveContracts.addresses.oracle,
        dataProviderAddress: aaveContracts.addresses.dataProvider,
        tokenData: aaveContracts.tokenData,
      },
    });
    this.contracts = aaveContracts.contracts;
  }

  calculateliquidityToTargetUsage(tokenKey) {
    const tokenInfo = this.metadata.tokenData[tokenKey];
    const usageRatio = tokenInfo.optimalUsageRatio;
    const supply = tokenInfo.totalSupply;
    const borrow = tokenInfo.totalBorrow;
    return supply * usageRatio - borrow;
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

      const position = {
        token0: {
          usdPrice: ethers.formatUnits(token0Price, 8),
          collateralBalance: ethers.formatUnits(
            token0ReserveData.currentATokenBalance,
            tokenContracts.token0Decimals
          ),
          debtBalance: ethers.formatUnits(
            token0ReserveData.currentVariableDebt,
            tokenContracts.token0Decimals
          ),
        },
        token1: {
          usdPrice: ethers.formatUnits(token1Price, 8),
          collateralBalance: ethers.formatUnits(
            token1ReserveData.currentATokenBalance,
            tokenContracts.token1Decimals
          ),
          debtBalance: ethers.formatUnits(
            token1ReserveData.currentVariableDebt,
            tokenContracts.token1Decimals
          ),
        },
      };

      return position;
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

  async withdraw({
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

  async supply() {
    // Intentionally blank; non-collateral supply not implemented for Aave
  }
}

class MorphoLendingProvider extends BaseLendingProvider {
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
      tokenTradingLTV: tradingLtv,
      tokenTargetLTV: targetLtv,
      metadata: {
        chain,
        marketUniqueKey: market.id,
        marketParams: market.marketParams,
        collateralSymbol: market.collateralSymbol,
        loanSymbol: market.loanSymbol,
        collateralAddress: market.collateralAddress,
        loanAddress: market.loanAddress,
        direction: `${collateralSlot}->${collateralSlot === "token0" ? "token1" : "token0"}`,
      },
    });

    this.chainNumericId = chainNumericId;
    this.marketUniqueKey = market.id;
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

  buildPositionFromMarket(marketPosition, tokenContracts) {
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

    const token0 = {
      usdPrice:
        this.collateralSlot === "token0"
          ? String(collateralOraclePrice)
          : String(loanOraclePrice),
      collateralBalance: this.collateralSlot === "token0" ? collateralAmount : "0",
      debtBalance: loanSlot === "token0" ? debtAmount : "0",
    };

    const token1 = {
      usdPrice:
        this.collateralSlot === "token1"
          ? String(collateralOraclePrice)
          : String(loanOraclePrice),
      collateralBalance: this.collateralSlot === "token1" ? collateralAmount : "0",
      debtBalance: loanSlot === "token1" ? debtAmount : "0",
    };

    return { token0, token1 };
  }

  async fetchProtocolPosition({ tokenContracts, userAddress }) {
    const marketPosition = await fetchMarketPosition(
      userAddress,
      this.marketUniqueKey,
      this.chainNumericId
    );
    const position = this.buildPositionFromMarket(
      marketPosition,
      tokenContracts
    );

    return position;
  }

  calculateliquidityToTargetUsage(tokenKey) {
    if (this.loanSlot !== tokenKey) return null; // Morpho market is one way
    const supply = Number(
      ethers.formatUnits(this.marketMetrics.totalSupplyAssets, this.marketMetrics.loanDecimals)
    );
    const borrow = Number(
      ethers.formatUnits(this.marketMetrics.totalBorrowAssets, this.marketMetrics.loanDecimals)
    );
    const targetLtv = 0.9; // This is hardcoded as it's true for all vaults
    return supply * targetLtv - borrow;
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
      marketParams: this.metadata.marketParams,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      approve
    });
  }

  async supply() {
    // Intentionally blank; non-collateral supply not implemented for Morpho
  }

  async withdraw({
      withdrawTokenContract,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      to,
    }) {
    return morphoWithdrawCollateral({
      signingMorphoBlue: this.morphoContract,
      marketParams: this.metadata.marketParams,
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
      marketParams: this.metadata.marketParams,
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
      marketParams: this.metadata.marketParams,
      amount,
      assetDecimals,
      priceUsd,
      tokenSymbol,
      approve,
      onBehalfOf,
    });
  }
}

function createProviderId(protocol, parts = []) {
  return [protocol, ...parts].join(":");
}

export async function createAaveLendingProvider({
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

  const safetyMargin = Math.max(
    0,
    Math.round(safetyMarginPercent / 100)
  );
  const roundingMargin = Math.max(
    0,
    Math.round(roundingMarginPercent / 100)
  );

  const t0 = aaveContracts.tokenData.token0;
  const t1 = aaveContracts.tokenData.token1;

  const token0TradingLTV = Math.max(
    0,
    Math.min(
      Number(t0.liquidationLtv) * (1 - safetyMargin),
      Number(t0.borrowLtv) * (1 - roundingMargin)
    )
  ) / 10000;
  const token1TradingLTV = Math.max(
    0,
    Math.min(
      Number(t1.liquidationLtv) * (1 - safetyMargin),
      Number(t1.borrowLtv) * (1 - roundingMargin)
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

  return new AaveLendingProvider({
    id,
    chain,
    tokenContracts,
    aaveContracts,
    tokenTradingLTV,
    tokenTargetLTV,
  });
}

function createMorphoProvider({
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
  if (!chainNumericId || chain !== "base") {
    return result;
  }

  const collateralSlots = ["token0", "token1"];

  for (const collateralSlot of collateralSlots) {
    const loanSlot = collateralSlot === "token0" ? "token1" : "token0";
    const collateralAddress = tokenContracts.addresses[collateralSlot];
    const loanAddress = tokenContracts.addresses[loanSlot];
    try {
      const markets = await loadMarkets(collateralAddress, loanAddress, chain);
      if (!markets.length) {
        console.log(
          `[Lending] No Morpho markets for ${collateralSlot} collateral and ${loanSlot} debt on ${chain}`
        );
        continue;
      }

      for (const market of markets) {
        const provider = createMorphoProvider({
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

async function buildLendingProviderList({
  chain,
  tokenContracts,
  signingWallet,
  safetyMarginPercent,
  roundingMarginPercent,
  targetNumTrades,
}) {
  const providers = [];
  const providerMap = {};

  const aaveProvider = await createAaveLendingProvider({
    chain,
    tokenContracts,
    signingWallet,
    safetyMarginPercent,
    roundingMarginPercent,
    targetNumTrades,
  });
  providers.push(aaveProvider);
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
    providers.push(provider);
    providerMap[provider.id] = provider;
  }

  return {
    providers,
    providerMap,
    defaultProviderId: aaveProvider.id, // Default to Aave for now
  };
}

export class LendingProviderManager {
  constructor({ providers, providerMap, defaultProviderId }) {
    this.availableMarkets = providers;
    this.providerMap = providerMap;
    this.activeMarketId = defaultProviderId;
  }

  // Need `build` as the de factor "constructor", which can't be async
  static async build({
    chain,
    tokenContracts,
    signingWallet,
    safetyMarginPercent,
    roundingMarginPercent,
    targetNumTrades,
  }) {
    const { providers, providerMap, defaultProviderId } =
    await buildLendingProviderList({
      chain,
      tokenContracts,
      signingWallet,
      safetyMarginPercent,
      roundingMarginPercent,
      targetNumTrades,
    });

    return new LendingProviderManager({ providers, providerMap, defaultProviderId });
  } 

  setActiveMarket(id) {
    if (!this.providerMap[id]) {
      throw new Error(`[Lending Provider] Unknown market id: ${id}`);
    }
    this.activeMarketId = id;
  }

  getActiveMarket() {
    return this.providerMap[this.activeMarketId];
  }

  getActiveMarketTradingLtv() {
    const provider = this.getActiveMarket();
    return provider.tokenTradingLTV;
  }

  getActiveMarketTargetLtv() {
    const provider = this.getActiveMarket();
    return provider.tokenTargetLTV;
  }

  getBestProviders({ positionData }) {
    const netBalanceUsd = positionData.token0UsdNetBalance + positionData.token1UsdNetBalance;
    if (netBalanceUsd <= 0) {
      throw new Error("[Lending Provider] Cannot select best providers with non-positive USD net balance");
    }

    const tokens = ["token0", "token1"];
    const bestProviders = {};

    for (const tokenKey of tokens) {
      const candidates = [];

      for (const provider of this.availableMarkets) {
        if (provider.protocol === "morpho" && provider.loanSlot !== tokenKey) {
          continue; // Morpho markets are one sided
        }

        const targetLtv = provider.getTargetLtv(tokenKey);
        const tradingLtv = provider.getTradingLtv(tokenKey);

        const liquidityToTargetUsage = provider.calculateliquidityToTargetUsage(tokenKey);

        const leverageRatio = 1 / (1 - targetLtv);
        const fullyLeveragedLiquidityRequired =
          netBalanceUsd * leverageRatio;

        // Filter step 1: Only consider markets where available liquidty before reaching the kink in interest curve is greater than liquidity required
        if (liquidityToTargetUsage > fullyLeveragedLiquidityRequired) {
          candidates.push({
            provider,
            liquidityToTargetUsage,
            fullyLeveragedLiquidityRequired,
            targetLtv,
            tradingLtv,
          });
        }
      }

      if (!candidates.length) {
        throw new Error(
          `[Lending Provider] No pools left after liquidity filtering for ${tokenKey}`
        );
      }

      // Filter step 2: Select the market(s) with the highest trading LTV
      const maxLtv = Math.max(...candidates.map((c) => c.tradingLtv));
      const topByLtv = candidates.filter((c) => c.tradingLtv === maxLtv);
      
      // Filter step 3: From these, select the one with the highest liquidity to target usage
      const maxLiquidity = Math.max(...topByLtv.map((c) => c.liquidityToTargetUsage));
      const bestCandidate = topByLtv.find((c) => c.liquidityToTargetUsage === maxLiquidity);

      bestProviders[tokenKey] = {
        providerId: bestCandidate.provider.id,
        provider: bestCandidate.provider,
        liquidityToTargetUsage: bestCandidate.liquidityToTargetUsage,
        fullyLeveragedLiquidityRequired:
          bestCandidate.fullyLeveragedLiquidityRequired,
        tradingLtv: bestCandidate.tradingLtv,
        targetLtv: bestCandidate.targetLtv,
      };
    }

    return bestProviders;
  }

  async checkPosition({ tokenContracts, userAddress }) {
    const provider = this.getActiveMarket();
    if (!provider) {
      throw new Error("[Lending Provider] No active market set for position check");
    }
    return provider.fetchPosition({ tokenContracts, userAddress });
  }

  async supplyCollateral(params) {
    const provider = this.getActiveMarket();
    return provider.supplyCollateral(params);
  }

  async supply(params) {
    const provider = this.getActiveMarket();
    return provider.supply(params);
  }

  async withdraw(params) {
    const provider = this.getActiveMarket();
    return provider.withdraw(params);
  }

  async borrow(params) {
    const provider = this.getActiveMarket();
    return provider.borrow(params);
  }

  async repay(params) {
    const provider = this.getActiveMarket();
    return provider.repay(params);
  }
}

export {
  BaseLendingProvider,
  AaveLendingProvider,
  MorphoLendingProvider,
};
