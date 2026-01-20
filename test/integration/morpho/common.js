import "dotenv/config";
import { ethers } from "ethers";
import { address as addressConfig } from "../../../config/addresses.js";
import { erc20Abi } from "../../../config/abis/index.js";
import { loadMorphoPools, createMorphoBlueContract } from "../../../leverage/morpho.js";
import { buildSigningWallet } from "../../../services/utils.js";

const DEFAULT_COLLATERAL = addressConfig.base.wsteth;
const DEFAULT_LOAN = addressConfig.base.weth;

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`[Morpho Test] Missing required environment variable: ${name}`);
  }
  return value;
}

export function getAmountFromEnv(envKey, fallback) {
  const raw = process.env[envKey];
  return raw != null && raw !== "" ? raw : fallback;
}

export function getCollateralPriceUsd() {
  return process.env.MORPHO_TEST_COLLATERAL_PRICE ?? "0";
}

export function getLoanPriceUsd() {
  return process.env.MORPHO_TEST_LOAN_PRICE ?? "0";
}

async function fetchMarketParams(collateralAddress, loanAddress) {
  const markets = await loadMorphoPools(collateralAddress, loanAddress, "base");
  if (!markets.length) {
    throw new Error(
      `[Morpho Test] No Morpho Blue markets found for collateral ${collateralAddress} and loan ${loanAddress}`
    );
  }

  // Just use the first load market returned for now
  let selectedMarket = markets[0];

  return {
    loanToken: selectedMarket.marketParams.loanToken,
    collateralToken: selectedMarket.marketParams.collateralToken,
    oracle: selectedMarket.marketParams.oracle,
    irm: selectedMarket.marketParams.irm,
    lltv: selectedMarket.marketParams.lltv,
  };
}

export async function setupMorphoTestContext() {
  // Default using wallet index-1 in our set
  const wallet = buildSigningWallet("base", 1);
  const morphoContract = createMorphoBlueContract("base", wallet);

  const collateralAddress =
    process.env.MORPHO_TEST_COLLATERAL ?? DEFAULT_COLLATERAL;
  const loanAddress = process.env.MORPHO_TEST_LOAN ?? DEFAULT_LOAN;

  const marketParams = await fetchMarketParams(collateralAddress, loanAddress);

  const collateralContract = new ethers.Contract(
    collateralAddress,
    erc20Abi,
    wallet
  );
  const loanContract = new ethers.Contract(loanAddress, erc20Abi, wallet);

  const [
    collateralDecimalsRaw,
    loanDecimalsRaw,
    collateralSymbol,
    loanSymbol,
  ] = await Promise.all([
    collateralContract.decimals(),
    loanContract.decimals(),
    collateralContract.symbol(),
    loanContract.symbol(),
  ]);

  return {
    wallet,
    morphoContract,
    collateralContract,
    loanContract,
    collateralDecimals: Number(collateralDecimalsRaw),
    loanDecimals: Number(loanDecimalsRaw),
    collateralSymbol,
    loanSymbol,
    marketParams,
  };
}
