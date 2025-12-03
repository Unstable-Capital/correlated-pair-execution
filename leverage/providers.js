import { ethers } from "ethers";
import { chainId as chainIds } from "../config/chainIdConfig.js";
import { address } from "../config/addressConfig.js";
import { loadMorphoPools, loadMorphoVaults, fetchMorphoPoolUserPosition, fetchMorphoVaultUserPosition, morphoSupplyCollateral, morphoWithdrawCollateral, morphoBorrow, morphoRepay, morphoSupplyVault, morphoRedeemVault, createMorphoBlueContract } from "./morpho.js";
import { metaMorphoAbi } from "@morpho-org/blue-sdk-viem";
import { AaveQueryError } from "../errors.js";
import { aaveSupply, aaveWithdraw, aaveBorrow, aaveRepay, initializeAaveContracts } from "./aave.js";
import { calculateTargetLtv } from "./utils.js";
import { logTrade } from "../services/logger.js";

class BaseProvider {
  constructor({ id, protocol, chain }) {
    this.id = id;
    this.protocol = protocol;
    this.chain = chain;
    this.position = null;
  }

  async fetchPosition(context) {
    this.position = await this.fetchProtocolPosition(context);
    return this.position;
  }

  // Subclasses must implement this to return the position object
  async fetchProtocolPosition() {
    throw new Error("fetchProtocolPosition must be implemented");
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
          collateralBalance: token0Collateral,
          debtBalance: token0Debt,
          assetBalance: "0",
          netBalance: token0Net,
          usdNetBalance: token0UsdNet,
        },
        token1: {
          usdPrice: token1Usd,
          collateralBalance: token1Collateral,
          debtBalance: token1Debt,
          assetBalance: "0",
          netBalance: token1Net,
          usdNetBalance: token1UsdNet,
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

  async fetchProtocolPosition({ tokenContracts, userAddress }) {
    const marketPosition = await fetchMorphoPoolUserPosition(
      userAddress,
      this.marketUniqueKey,
      this.chainNumericId
    );
    if (!marketPosition) {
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
          usdPrice: "0",
          collateralBalance: "0",
          debtBalance: "0",
          assetBalance: "0",
          netBalance: "0",
          usdNetBalance: "0",
        },
        token1: {
          usdPrice: "0",
          collateralBalance: "0",
          debtBalance: "0",
          assetBalance: "0",
          netBalance: "0",
          usdNetBalance: "0",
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
        collateralBalance: token0Collateral,
        debtBalance: token0Debt,
        assetBalance: "0",
        netBalance: token0Net,
        usdNetBalance: token0UsdNet,
      },
      token1: {
        usdPrice: token1Usd,
        collateralBalance: token1Collateral,
        debtBalance: token1Debt,
        assetBalance: "0",
        netBalance: token1Net,
        usdNetBalance: token1UsdNet,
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
    });
    this.chainNumericId = chainNumericId;
    this.marketUniqueKey = market.id;
    this.assetSymbol = market.assetSymbol;
    this.assetAddress = market.assetAddress?.toLowerCase();
    this.assetSlot = assetSlot;
    this.signingVaultContract = signingVaultContract;
    this.signingAssetContract = signingAssetContract;
  }

  async fetchProtocolPosition({ userAddress }) {
    if (!this.vault) {
      throw new Error("[Morpho Earning] Vault metadata missing on provider");
    }
    if (!this.assetSlot) {
      throw new Error("[Morpho Earning] assetSlot missing on provider");
    }

    const asset = this.vault.asset || {};
    const userPosition = await fetchMorphoVaultUserPosition(
      this.chainNumericId,
      this.vault.address,
      userAddress
    );
    const rawAssets = userPosition?.state?.assets ?? "0";
    const decimals = asset.decimals ?? 18;
    const assetBalance = Number(ethers.formatUnits(BigInt(rawAssets), decimals));
    const usdPrice = asset.oraclePriceUsd ?? asset.priceUsd ?? "0";
    const netBalance = assetBalance.toString();
    const usdNetBalance = (assetBalance * Number(usdPrice)).toString();
    const symbol = asset.symbol || this.assetSymbol || this.assetSlot;

    logProviderTokenPosition(this.id, symbol, {
      wallet: "0",
      collateral: "0",
      asset: assetBalance.toString(),
      debt: "0",
      net: netBalance,
      usdNet: usdNetBalance,
    });

    return {
      [this.assetSlot]: {
        collateralBalance: "0",
        debtBalance: "0",
        assetBalance: assetBalance.toString(),
        netBalance,
        usdNetBalance,
        usdPrice,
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
  };
}

export class LendingProviderManager {
  constructor({ providers, providerMap, bestLending = {}, bestEarning = {}, tokenContracts }) {
    this.availableMarkets = providers;
    this.providerMap = providerMap;
    this.activeMarkets = {
      bestLending,
      bestEarning,
    };
    this.tokenContracts = tokenContracts;
  }

  // Need `build` as the de factor "constructor", which can't be async
  static async build({
    chain,
    tokenContracts,
    signingWallet,
    safetyMarginPercent,
    roundingMarginPercent,
    targetNumTrades,
    walletPosition = null,
    userAddress = null,
  }) {
    if (!walletPosition || !userAddress) {
      throw new Error("[Lending Provider] Missing wallet position or user address for best provider computation");
    }

    // Here we return all available lending providers and all available earning providers.
    // Only Morpho vault is filtered to at least $5000 TVL.
    const { providers, providerMap } =
      await buildProvidersList({
      chain,
      tokenContracts,
      signingWallet,
      safetyMarginPercent,
      roundingMarginPercent,
      targetNumTrades,
    });

    // At this point there's no best earning or lending providers selected.
    const manager = new LendingProviderManager({ providers, providerMap, tokenContracts });

    try {
      // Here we check the position of all available providers, because we need them to determine the best providers.
      const protocolSnapshot = await manager.checkProtocolPosition({
        tokenContracts,
        userAddress,
      });
      // Position map will be updated as we execute trades
      manager.positionMap = protocolSnapshot.positionsByProviderId;

      const token0Totals = {
        wallet: Number(walletPosition.token0WalletBalance ?? 0),
        collateral: Number(protocolSnapshot.token0.totalCollateral ?? 0),
        debt: Number(protocolSnapshot.token0.totalDebt ?? 0),
        asset: Number(protocolSnapshot.token0.totalAsset ?? 0),
      };
      const token1Totals = {
        wallet: Number(walletPosition.token1WalletBalance ?? 0),
        collateral: Number(protocolSnapshot.token1.totalCollateral ?? 0),
        debt: Number(protocolSnapshot.token1.totalDebt ?? 0),
        asset: Number(protocolSnapshot.token1.totalAsset ?? 0),
      };
      console.log("[Lending Provider] Token totals:", { token0Totals, token1Totals });
      const p0 = Number(protocolSnapshot.token0.usdPrice ?? 0);
      const p1 = Number(protocolSnapshot.token1.usdPrice ?? 0);
      console.log("[Lending Provider] Token prices:", { token0Usd: p0, token1Usd: p1 });
      const net0 = token0Totals.wallet + token0Totals.collateral + token0Totals.asset - token0Totals.debt;
      const net1 = token1Totals.wallet + token1Totals.collateral + token1Totals.asset - token1Totals.debt;
      const positionData = {
        ...walletPosition,
        token0UsdPrice: p0,
        token1UsdPrice: p1,
        token0TotalUsdNetBalance: net0 * p0,
        token1TotalUsdNetBalance: net1 * p1,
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
      manager.activeMarkets = {
        bestLending,
        bestEarning,
      };
    } catch (err) {
      console.error("[Lending Provider] Failed to precompute best providers", err);
    }

    return manager;
  } 

  getActiveMarkets() {
    const ids = [
      this.activeMarkets?.bestLending?.token0,
      this.activeMarkets?.bestLending?.token1,
      this.activeMarkets?.bestEarning?.token0,
      this.activeMarkets?.bestEarning?.token1,
    ].filter(Boolean);
    return ids.map((id) => this.providerMap[id]).filter(Boolean);
  }

  getActiveMarketTradingLtv() {
    return {
      token0: this.activeMarkets.bestLending?.token0?.tradingLtv || null,
      token1: this.activeMarkets.bestLending?.token1?.tradingLtv || null,
    };
  }

  getActiveMarketTargetLtv() {
    return {
      token0: this.activeMarkets.bestLending?.token0?.targetLtv || null,
      token1: this.activeMarkets.bestLending?.token1?.targetLtv || null,
    };
  }

  getBestLendingProviders({ positionData }) {
    const netBalanceUsd = positionData.token0TotalUsdNetBalance + positionData.token1TotalUsdNetBalance;
    if (netBalanceUsd <= 0) {
      throw new Error("[Lending Provider] Cannot select best providers with non-positive USD net balance");
    }

    const tokens = ["token0", "token1"];
    const bestProviders = {};

    for (const tokenKey of tokens) {
      const candidates = [];
      const tokenUsdPrice = Number(positionData[`${tokenKey}UsdPrice`]);

      for (const provider of this.availableMarkets) {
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
          netBalanceUsd * leverageRatio;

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
        providerId: bestCandidate.provider.id,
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

    const netUsd = positionData.token0TotalUsdNetBalance + positionData.token1TotalUsdNetBalance;
    if (netUsd == null || netUsd <= 0) {
      throw new Error("[Earning Provider] Cannot select best providers with non-positive total USD net balance");
    }

    for (const tokenKey of tokens) {
      const candidates = [];

      for (const provider of this.availableMarkets) {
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
        providerId: bestCandidate.provider.id,
        tvlToken: bestCandidate.tvlToken,
        tvlUsd: bestCandidate.tvlUsd,
        apy: bestCandidate.apy,
      };
    }

    return bestProviders;
  }

  async checkProtocolPosition({ tokenContracts, userAddress }) {
    const positionsByProviderId = {};
    const totals = {
      token0: { totalCollateral: 0, totalDebt: 0, totalAsset: 0, totalUsdNetBalance: 0, usdPrice: null },
      token1: { totalCollateral: 0, totalDebt: 0, totalAsset: 0, totalUsdNetBalance: 0, usdPrice: null },
    };

    const ids = [
      this.activeMarkets?.bestLending.token0,
      this.activeMarkets?.bestLending.token1,
      this.activeMarkets?.bestEarning.token0,
      this.activeMarkets?.bestEarning.token1,
    ].filter(Boolean);
    // If activeMarkets is available, we only check the 4 active providers.
    // Otherwise check all available providers, which is the case when the program starts.
    const providers =
      ids.length > 0 ? ids.map((id) => this.providerMap[id]).filter(Boolean) : this.availableMarkets;

    for (const provider of providers) {
      try {
        const position = await provider.fetchPosition({ tokenContracts, userAddress });
        positionsByProviderId[provider.id] = position;

        console.log(`[Lending Provider] Fetched position for ${provider.id}:`, position);

        if (position.token0) {
          // These need fallback to zero because some providers, e.g. Morpho vault, only have one token side.
          totals.token0.totalCollateral += Number(position.token0.collateralBalance ?? 0);
          totals.token0.totalDebt += Number(position.token0.debtBalance ?? 0);
          totals.token0.totalAsset += Number(position.token0.assetBalance ?? 0);
          totals.token0.totalUsdNetBalance += Number(position.token0.usdNetBalance ?? 0);
          // Use the first Usd price that appears.
          // Warning: this is only used for calculating the initial net balance, and shouldn't be used for trading, because it depends on specific protocol's oracle.
          if (position.token0.usdPrice != null && totals.token0.usdPrice == null) {
            totals.token0.usdPrice = Number(position.token0.usdPrice);
          }
        }
        if (position.token1) {
          // These need fallback to zero because some providers, e.g. Morpho vault, only have one token side.
          totals.token1.totalCollateral += Number(position.token1.collateralBalance ?? 0);
          totals.token1.totalDebt += Number(position.token1.debtBalance ?? 0);
          totals.token1.totalAsset += Number(position.token1.assetBalance ?? 0);
          totals.token1.totalUsdNetBalance += Number(position.token1.usdNetBalance ?? 0);
          // Use the first Usd price that appears.
          // Warning: this is only used for calculating the initial net balance, and shouldn't be used for trading, because it depends on specific protocol's oracle.
          if (position.token1.usdPrice != null && totals.token1.usdPrice == null) {
            totals.token1.usdPrice = Number(position.token1.usdPrice);
          }
        }

        console.log(`[Lending Provider] Updated totals after ${provider.id}:`, totals);
      } catch (err) {
        console.error(`[Lending Provider] Failed to fetch position for ${provider.id}`, err);
      }
    }

    return {
      positionsByProviderId,
      token0: totals.token0,
      token1: totals.token1,
    };
  }

  async supplyCollateral(market, params) {
    const key = market || "token0";
    const providerId = this.activeMarkets?.bestLending?.[key];
    if (!providerId) throw new Error("[Lending Provider] No active lending market set for supplyCollateral");
    const provider = this.providerMap[providerId];
    return provider.supplyCollateral(params);
  }

  async supply(market, params) {
    const key = market || "token0";
    const providerId = this.activeMarkets?.bestEarning?.[key];
    if (!providerId) throw new Error("[Lending Provider] No active earning market set for supply");
    const provider = this.providerMap[providerId];
    return provider.supply(params);
  }

  async withdrawCollateral(market, params) {
    const key = market || "token0";
    const providerId = this.activeMarkets?.bestLending?.[key];
    if (!providerId) throw new Error("[Lending Provider] No active lending market set for withdrawCollateral");
    const provider = this.providerMap[providerId];
    return provider.withdrawCollateral(params);
  }

  async borrow(market, params) {
    const key = market || "token0";
    const providerId = this.activeMarkets?.bestLending?.[key];
    if (!providerId) throw new Error("[Lending Provider] No active lending market set for borrow");
    const provider = this.providerMap[providerId];
    return provider.borrow(params);
  }

  async repay(market, params) {
    const key = market || "token0";
    const providerId = this.activeMarkets?.bestLending?.[key];
    if (!providerId) throw new Error("[Lending Provider] No active lending market set for repay");
    const provider = this.providerMap[providerId];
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
