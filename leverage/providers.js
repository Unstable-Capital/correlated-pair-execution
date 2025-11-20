import { ethers } from "ethers";
import { chainId as chainIds } from "../config/chainIdConfig.js";
import { loadMarkets, fetchMarketPosition } from "./morpho.js";
import { AaveQueryError } from "../errors.js";
import { checkPosition as runCheckPosition } from "../services/utils.js";

class BaseLendingProvider {
  constructor({ id, protocol, metadata = {} }) {
    if (!id || !protocol) {
      throw new Error("Lending provider requires id and protocol");
    }
    this.id = id;
    this.protocol = protocol;
    this.metadata = metadata;
    this.position = null;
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
}

class AaveLendingProvider extends BaseLendingProvider {
  constructor({ id, chain, tokenContracts, aaveContracts }) {
    super({
      id,
      protocol: "aave",
      metadata: {
        chain,
        poolProxyAddress: aaveContracts.addresses.poolProxy,
        oracleAddress: aaveContracts.addresses.oracle,
        dataProviderAddress: aaveContracts.addresses.dataProvider,
        tokenLtvs: aaveContracts.tokenLtvs,
      },
    });
    this.contracts = aaveContracts.contracts;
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
}

class MorphoLendingProvider extends BaseLendingProvider {
  constructor({
    id,
    chain,
    chainNumericId,
    market,
    collateralSlot,
  }) {
    super({
      id,
      protocol: "morpho",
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
}

function createProviderId(protocol, parts = []) {
  return [protocol, ...parts].join(":");
}

export function createAaveLendingProvider({ chain, tokenContracts, aaveContracts }) {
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
  });
}

function createMorphoProvider({
  chain,
  chainNumericId,
  selectedMarket,
  collateralSlot,
}) {
  const loanSlot = collateralSlot === "token0" ? "token1" : "token0";
  const directionLabel = `${collateralSlot}->${loanSlot}`;
  const id = createProviderId("morpho", [
    chain,
    selectedMarket.id,
    directionLabel,
  ]);

  return new MorphoLendingProvider({
    id,
    chain,
    chainNumericId,
    market: selectedMarket,
    collateralSlot,
  });
}

async function createMorphoLendingProviders({ chain, tokenContracts }) {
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

async function buildLendingProviderList({ chain, tokenContracts, aaveContracts }) {
  const providers = [];
  const providerMap = {};

  const aaveProvider = createAaveLendingProvider({
    chain,
    tokenContracts,
    aaveContracts,
  });
  providers.push(aaveProvider);
  providerMap[aaveProvider.id] = aaveProvider;

  const morphoProviders = await createMorphoLendingProviders({
    chain,
    tokenContracts,
  });
  for (const provider of morphoProviders) {
    providers.push(provider);
    providerMap[provider.id] = provider;
  }

  return {
    providers,
    providerMap,
    defaultProviderId: aaveProvider.id, // default to Aave for now
  };
}

export class LendingProviderManager {
  constructor({ providers, providerMap, defaultProviderId }) {
    this.availableMarkets = providers;
    this.providerMap = providerMap;
    this.activeMarketId = defaultProviderId;
  }

  // Need `build` as the de factor "constructor", which can't be async
  static async build({ chain, tokenContracts, aaveContracts }) {
    const { providers, providerMap, defaultProviderId } =
      await buildLendingProviderList({ chain, tokenContracts, aaveContracts });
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

  async checkPosition({ tokenContracts, userAddress }) {
    const provider = this.getActiveMarket();
    if (!provider) {
      throw new Error("[Lending Provider] No active market set for position check");
    }
    return provider.fetchPosition({ tokenContracts, userAddress });
  }
}

export {
  BaseLendingProvider,
  AaveLendingProvider,
  MorphoLendingProvider,
};
