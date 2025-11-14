import "dotenv/config";
import { ChainId, Market } from "@morpho-org/blue-sdk";
import "@morpho-org/blue-sdk-viem/lib/augment/index.js";
import { apiSdk } from "@morpho-org/liquidation-sdk-viem";
import { createPublicClient, formatEther, http } from "viem";
import { base } from "viem/chains";
import { address as addressConfig } from "../config/addressConfig.js";

const baseRpcUrl = process.env.RPC_URL_BASE;
if (!baseRpcUrl) {
  throw new Error(
    "Missing RPC_URL_BASE in environment; required to fetch on-chain market data."
  );
}

// TODO: move this to index.js (this uses Morpho's sdk)
const baseClient = createPublicClient({
  chain: base,
  transport: http(baseRpcUrl),
});

const normalizeAddress = (value) => value?.toLowerCase();
const formatBig = (value) => (value == null ? null : value.toString());
const toBigInt = (value) =>
  typeof value === "bigint" ? value : value == null ? null : BigInt(value);
const formatPercent = (value) =>
  value == null ? null : `${(value * 100).toFixed(2)}%`;
const formatWadPercent = (value) =>
  value == null
    ? null
    : `${(Number(formatEther(toBigInt(value))) * 100).toFixed(2)}%`;

async function loadMarkets(collateralAddress, loanAddress) {
  if (!collateralAddress || !loanAddress) {
    throw new Error("Both collateral and loan addresses are required.");
  }

  // 1) grab every whitelisted market id on Base
  const { markets } = await apiSdk.getWhitelistedMarketIds({
    chainId: ChainId.BaseMainnet,
  });
  const marketIds = markets.items?.map((m) => m.uniqueKey) ?? [];

  // 2) fetch metadata (symbols, decimals, prices) for a subset
  const { markets: meta } = await apiSdk.getMarketsAssets({
    chainId: ChainId.BaseMainnet,
    marketIds,
  });

  const normalizedCollateral = normalizeAddress(collateralAddress);
  const normalizedLoan = normalizeAddress(loanAddress);
  const filteredMarkets =
    meta.items?.filter((market) => {
      const collateral = normalizeAddress(market.collateralAsset?.address);
      const loan = normalizeAddress(market.loanAsset.address);
      return collateral === normalizedCollateral && loan === normalizedLoan;
    }) ?? [];

  if (filteredMarkets.length === 0) {
    console.log(
      `No Morpho Blue markets found for collateral ${collateralAddress} and loan ${loanAddress}`
    );
    return [];
  }

  const marketsWithState = await Promise.all(
    filteredMarkets.map(async (market) => {
      const onChainMarket = await Market.fetch(
        market.uniqueKey,
        baseClient,
        {
          chainId: ChainId.BaseMainnet,
        }
      );

      return {
        id: market.uniqueKey,
        collateralSymbol: market.collateralAsset?.symbol,
        loanSymbol: market.loanAsset.symbol,
        collateralAddress: market.collateralAsset?.address,
        loanAddress: market.loanAsset.address,
        totalSupplyAssets: formatBig(onChainMarket.totalSupplyAssets),
        totalBorrowAssets: formatBig(onChainMarket.totalBorrowAssets),
        totalSupplyShares: formatBig(onChainMarket.totalSupplyShares),
        totalBorrowShares: formatBig(onChainMarket.totalBorrowShares),
        supplyApy: formatPercent(onChainMarket.supplyApy),
        borrowApy: formatPercent(onChainMarket.borrowApy),
        lltv: formatWadPercent(onChainMarket.params.lltv),
      };
    })
  );

  return marketsWithState;
}

const collateral = addressConfig.base.wsteth;
const loan = addressConfig.base.weth;

loadMarkets(collateral, loan)
  .then((markets) => {
    if (!markets.length) {
      return;
    }

    console.log(
      `Found ${markets.length} market(s) for collateral ${collateral} and loan ${loan}`
    );
    markets.forEach((market) => {
      console.log(JSON.stringify(market, null, 2));
    });
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
