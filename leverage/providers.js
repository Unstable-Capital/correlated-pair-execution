import { ethers } from "ethers";
import { chainId as chainIds } from "../config/chainIdConfig.js";
import { address } from "../config/addressConfig.js";
import { loadMorphoPools, loadMorphoVaults, fetchMarketPosition, morphoSupplyCollateral, morphoWithdrawCollateral, morphoBorrow, morphoRepay, morphoSupplyVault, morphoRedeemVault, createMorphoBlueContract } from "./morpho.js";
import { metaMorphoAbi } from "@morpho-org/blue-sdk-viem";
import { AaveQueryError } from "../errors.js";
import { aaveSupply, aaveWithdraw, aaveBorrow, aaveRepay, initializeAaveContracts } from "./aave.js";
import { calculateTargetLtv } from "./utils.js";

class BaseProvider {
  constructor({ id, protocol, chain }) {
    this.id = id;
    this.protocol = protocol;
    this.chain = chain;
    this.position = null;
  }

  async fetchPosition(context) {
    this.position = await this.fetchProtocolPosition(context);
    return {
      position: this.position,
    };
  }

  // Subclasses must implement this to return the position object
  async fetchProtocolPosition() {
    throw new Error("fetchProtocolPosition must be implemented");
  }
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
    });
    this.tokenTradingLTV = tokenTradingLTV; // two-sided for token0 and token1 in Aave
    this.tokenTargetLTV = tokenTargetLTV; // two-sided for token0 and token1 in Aave
    this.poolProxyAddress = aaveContracts.addresses.poolProxy;
    this.oracleAddress = aaveContracts.addresses.oracle;
    this.dataProviderAddress = aaveContracts.addresses.dataProvider;
    this.tokenData = aaveContracts.tokenData;
    this.contracts = aaveContracts.contracts;
  }

  calculateliquidityToTargetUsage(tokenKey) {
    const tokenInfo = this.tokenData[tokenKey];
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
    });
    this.chainNumericId = chainNumericId;
    this.marketUniqueKey = market.id;
    this.assetSymbol = market.assetSymbol;
    this.assetAddress = market.assetAddress?.toLowerCase();
    this.assetSlot = assetSlot;
    this.signingVaultContract = signingVaultContract;
    this.signingAssetContract = signingAssetContract;
  }

  async fetchProtocolPosition() {
    if (!this.vault) {
      throw new Error("[Morpho Earning] Vault metadata missing on provider");
    }
    if (!this.assetSlot) {
      throw new Error("[Morpho Earning] assetSlot missing on provider");
    }

    const state = this.vault.state || {};
    const asset = this.vault.asset || {};

    const balance = state.totalAssets ?? "0";
    const balanceNum = Number(ethers.formatUnits(BigInt(balance), asset.decimals));
    const usdPrice = asset.oraclePriceUsd ?? asset.priceUsd ?? "0";

    return {
      [this.assetSlot]: {
        usdPrice,
        collateralBalance: "0",
        debtBalance: "0",
        assetBalance: balanceNum,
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
  if (!chainNumericId || chain !== "base") {
    return result;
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
  const providers = [];
  const providerMap = {};

  const aaveProvider = await createAaveProvider({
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

  const morphoVaultProviders = await createMorphoEarningProviders({
    chain,
    tokenContracts,
  });
  for (const provider of morphoVaultProviders) {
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
    await buildProvidersList({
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

  getBestLendingProviders({ positionData }) {
    const netBalanceUsd = positionData.token0UsdNetBalance + positionData.token1UsdNetBalance;
    if (netBalanceUsd <= 0) {
      throw new Error("[Lending Provider] Cannot select best providers with non-positive USD net balance");
    }

    const tokens = ["token0", "token1"];
    const bestProviders = {};

    for (const tokenKey of tokens) {
      const candidates = [];

      for (const provider of this.availableMarkets) {
        if (provider instanceof MorphoEarningProvider) {
          continue;
        }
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

  getBestEarningProviders({ positionData }) {
    const tokens = ["token0", "token1"];
    const bestProviders = {};
    const liquidityMultiplier = 10;
    const netUsd = positionData.token0UsdNetBalance + positionData.token1UsdNetBalance;
    if (netUsd == null || netUsd <= 0) {
      throw new Error("[Earning Provider] Cannot select best providers with non-positive USD net balance");
    }

    for (const tokenKey of tokens) {
      const candidates = [];

      for (const provider of this.availableMarkets) {
        const isAave = provider instanceof AaveProvider;
        const isMorphoVault = provider instanceof MorphoEarningProvider;
        if (!isAave && !isMorphoVault) continue;

        let tvlToken = null;
        let apy = null;

        if (isAave) {
          const tokenInfo = provider.tokenData?.[tokenKey];
          if (!tokenInfo) continue;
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
          continue;
        }

        const tokenPrice = Number(positionData[`${tokenKey}UsdPrice`]);
        if (!Number.isFinite(tokenPrice) || tokenPrice <= 0) {
          continue;
        }

        const tvlUsd = tvlToken * tokenPrice;

        if (!Number.isFinite(tvlUsd) || tvlUsd < netUsd * liquidityMultiplier) {
          continue;
        }

        if (!Number.isFinite(apy)) {
          apy = 0;
        }

        candidates.push({ provider, tvlToken, tvlUsd, apy });
      }

      if (!candidates.length) {
        continue;
      }

      const maxApy = Math.max(...candidates.map((c) => c.apy));
      const bestCandidate = candidates.find((c) => c.apy === maxApy);

      bestProviders[tokenKey] = {
        providerId: bestCandidate.provider.id,
        provider: bestCandidate.provider,
        tvlToken: bestCandidate.tvlToken,
        tvlUsd: bestCandidate.tvlUsd,
        apy: bestCandidate.apy,
      };
    }

    return bestProviders;
  }

  async checkProtocolPosition({ tokenContracts, userAddress }) {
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

  async withdrawCollateral(params) {
    const provider = this.getActiveMarket();
    return provider.withdrawCollateral(params);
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
  BaseProvider,
  LendingBehavior,
  EarningBehavior,
  AaveProvider,
  MorphoLendingProvider,
  MorphoEarningProvider,
};
