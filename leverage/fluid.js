/**
 * Fluid lending provider factory.
 *
 * Discovers Fluid vaults on-chain using the VaultResolver, filters for vaults
 * that match the token pair (token0/token1), and creates FluidLendingProvider
 * instances for each matching vault.
 *
 * This file handles the LENDING side of Fluid (isolated vault positions).
 * The DEX swap adapter lives at services/poolAdapters/fluid.js — that is separate.
 */

import { ethers } from "ethers";
import { createMulticaller } from "../services/multicall.js";
import { calculateTargetLtv } from "./utils.js";
import {
  FluidLendingProvider,
  FLUID_VAULT_RESOLVER_ADDRESS,
  CF_PRECISION,
} from "./providers/fluidLendingProvider.js";
import { createProviderId } from "./providers/base.js";
import { isBlacklisted, MIN_TVL_USD } from "../config/blacklist.js";
import { fetchTokenUsdPrices } from "./providers/chainlinkPriceHelper.js";

// ─── ABIs ────────────────────────────────────────────────────

const VAULT_RESOLVER_ABI = [
  'function getAllVaultsAddresses() view returns (address[])',
  `function getVaultEntireData(address vault_) view returns (tuple(
    address vault,
    bool isSmartCol,
    bool isSmartDebt,
    tuple(
      address liquidity,
      address factory,
      address operateImplementation,
      address adminImplementation,
      address secondaryImplementation,
      address deployer,
      address supply,
      address borrow,
      tuple(address token0, address token1) supplyToken,
      tuple(address token0, address token1) borrowToken,
      uint256 vaultId,
      uint256 vaultType,
      bytes32 supplyExchangePriceSlot,
      bytes32 borrowExchangePriceSlot,
      bytes32 userSupplySlot,
      bytes32 userBorrowSlot
    ) constantVariables,
    tuple(
      uint16 supplyRateMagnifier,
      uint16 borrowRateMagnifier,
      uint16 collateralFactor,
      uint16 liquidationThreshold,
      uint16 liquidationMaxLimit,
      uint16 withdrawalGap,
      uint16 liquidationPenalty,
      uint16 borrowFee,
      address oracle,
      uint256 oraclePriceOperate,
      uint256 oraclePriceLiquidate,
      address rebalancer,
      uint256 lastUpdateTimestamp
    ) configs,
    tuple(
      uint256 lastStoredLiquiditySupplyExchangePrice,
      uint256 lastStoredLiquidityBorrowExchangePrice,
      uint256 lastStoredVaultSupplyExchangePrice,
      uint256 lastStoredVaultBorrowExchangePrice,
      uint256 liquiditySupplyExchangePrice,
      uint256 liquidityBorrowExchangePrice,
      uint256 vaultSupplyExchangePrice,
      uint256 vaultBorrowExchangePrice,
      uint256 supplyRateLiquidity,
      uint256 borrowRateLiquidity,
      int256 supplyRateVault,
      int256 borrowRateVault,
      int256 rewardsOrFeeRateSupply,
      int256 rewardsOrFeeRateBorrow
    ) exchangePricesAndRates,
    tuple(
      uint256 totalSupplyVault,
      uint256 totalBorrowVault,
      uint256 totalSupplyLiquidityOrDex,
      uint256 totalBorrowLiquidityOrDex,
      uint256 absorbedSupply,
      uint256 absorbedBorrow
    ) totalSupplyAndBorrow,
    tuple(
      uint256 withdrawLimit,
      uint256 withdrawableUntilLimit,
      uint256 withdrawable,
      uint256 borrowLimit,
      uint256 borrowableUntilLimit,
      uint256 borrowable,
      uint256 borrowLimitUtilization,
      uint256 minimumBorrowing
    ) limitsAndAvailability,
    tuple(
      uint256 totalPositions,
      int256 topTick,
      uint256 currentBranch,
      uint256 totalBranch,
      uint256 totalBorrow,
      uint256 totalSupply,
      tuple(
        uint256 id,
        uint256 data,
        uint256 ratio,
        uint256 debtFactor,
        int256 partials,
        uint256 debtLiquidity,
        int256 baseBranchTick,
        int256 baseBranchData
      ) currentBranchState
    ) vaultState,
    tuple(
      uint256 modeWithInterest,
      uint256 supply,
      uint256 withdrawalLimit,
      uint256 lastUpdateTimestamp,
      uint256 expandPercent,
      uint256 expandDuration,
      uint256 baseWithdrawalLimit,
      bool isSupplyInterestFree
    ) liquidityUserSupplyData,
    tuple(
      uint256 modeWithInterest,
      uint256 borrow,
      uint256 borrowLimit,
      uint256 lastUpdateTimestamp,
      uint256 expandPercent,
      uint256 expandDuration,
      uint256 baseBorrowLimit,
      uint256 maxBorrowLimit,
      bool isBorrowInterestFree
    ) liquidityUserBorrowData
  ))`,
];

const ERC20_ABI = [
  'function decimals() view returns (uint8)',
];

// ─── Constants ───────────────────────────────────────────────

const NATIVE_ETH = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const ADDRESS_ZERO = '0x0000000000000000000000000000000000000000';
const WETH_BY_CHAIN = {
  mainnet: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  ethereum: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  base: '0x4200000000000000000000000000000000000006',
  arbitrum: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
};

const MULTICALL_BATCH_SIZE = 50;

// ─── Factory ─────────────────────────────────────────────────

/**
 * Create FluidLendingProvider instances for all Fluid vaults matching the token pair.
 *
 * @param {Object} params
 * @param {string} params.chain - Chain name (mainnet, base, arbitrum)
 * @param {Object} params.tokenService - TokenService instance
 * @param {Object} params.signingWallet - Ethers signer/wallet
 * @param {number} params.safetyMarginPercent - Safety margin for LTV (e.g., 5 = 5%)
 * @param {number} params.targetNumTrades - Number of trades for target LTV calculation
 * @returns {Promise<Array<FluidLendingProvider>>}
 */
export async function createFluidLendingProviders({ chain, tokenService, signingWallet, safetyMarginPercent, targetNumTrades }) {
  const context = 'FluidLending';
  const provider = signingWallet.provider ?? signingWallet;

  const token0Address = tokenService.getAddress('token0').toLowerCase();
  const token1Address = tokenService.getAddress('token1').toLowerCase();
  const weth = WETH_BY_CHAIN[chain] ?? WETH_BY_CHAIN.mainnet;

  const decimals = {
    token0: tokenService.getDecimals('token0'),
    token1: tokenService.getDecimals('token1'),
  };

  // Step 1: Get all vault addresses
  const resolver = new ethers.Contract(FLUID_VAULT_RESOLVER_ADDRESS, VAULT_RESOLVER_ABI, provider);
  let vaultAddresses;
  try {
    vaultAddresses = await resolver.getAllVaultsAddresses();
  } catch (err) {
    console.log(`[${context}] Failed to fetch vault addresses on ${chain}: ${err.message}`);
    return [];
  }

  if (vaultAddresses.length === 0) {
    console.log(`[${context}] No vaults found on ${chain}`);
    return [];
  }

  console.log(`[${context}] Found ${vaultAddresses.length} vaults on ${chain}`);

  // Step 2: Batch-fetch vault data via multicall
  const mc = createMulticaller(provider, { context: `${context}:vaultData` });

  for (let i = 0; i < vaultAddresses.length; i += MULTICALL_BATCH_SIZE) {
    const batch = vaultAddresses.slice(i, i + MULTICALL_BATCH_SIZE);
    for (const addr of batch) {
      mc.add(`vault_${addr}`, FLUID_VAULT_RESOLVER_ADDRESS, VAULT_RESOLVER_ABI, 'getVaultEntireData', [addr]);
    }
  }

  const { values: vaultValues } = await mc.execute();

  // Fetch Chainlink USD prices for TVL filtering (shared across all vaults)
  const tokenUsdPrices = await fetchTokenUsdPrices('fluid-init', chain, token0Address, token1Address, provider);

  // Step 3: Filter vaults and match to token pair
  const providers = [];

  for (const addr of vaultAddresses) {
    const data = vaultValues[`vault_${addr}`];
    if (!data) continue;

    const cv = data.constantVariables ?? data[3];
    if (!cv) continue;

    // Skip smart collateral/debt vaults (DEX LP positions with two tokens)
    const isSmartCol = data.isSmartCol ?? data[1];
    const isSmartDebt = data.isSmartDebt ?? data[2];
    if (isSmartCol || isSmartDebt) continue;

    const supplyToken0 = (cv.supplyToken?.token0 ?? cv[8]?.token0)?.toLowerCase();
    const supplyToken1 = (cv.supplyToken?.token1 ?? cv[8]?.token1)?.toLowerCase();
    const borrowToken0 = (cv.borrowToken?.token0 ?? cv[9]?.token0)?.toLowerCase();
    const borrowToken1 = (cv.borrowToken?.token1 ?? cv[9]?.token1)?.toLowerCase();

    // Skip multi-asset vaults (token1 != address(0))
    if (supplyToken1 && supplyToken1 !== ADDRESS_ZERO) continue;
    if (borrowToken1 && borrowToken1 !== ADDRESS_ZERO) continue;

    if (!supplyToken0 || supplyToken0 === ADDRESS_ZERO) continue;
    if (!borrowToken0 || borrowToken0 === ADDRESS_ZERO) continue;

    // Normalize native ETH to WETH for matching
    const normalizedSupply = supplyToken0 === NATIVE_ETH ? weth : supplyToken0;
    const normalizedBorrow = borrowToken0 === NATIVE_ETH ? weth : borrowToken0;

    // Check if this vault matches our token pair
    // supplyToken is the collateral, borrowToken is the debt
    let collateralSlot = null;

    if (normalizedSupply === token0Address && normalizedBorrow === token1Address) {
      // token0 is collateral, token1 is debt
      collateralSlot = 'token0';
    } else if (normalizedSupply === token1Address && normalizedBorrow === token0Address) {
      // token1 is collateral, token0 is debt
      collateralSlot = 'token1';
    }

    if (!collateralSlot) continue;

    // Extract collateral factor and validate
    const configs = data.configs ?? data[4];
    if (!configs) continue;

    const collateralFactor = Number(configs.collateralFactor ?? configs[2] ?? 0);
    if (collateralFactor === 0) continue; // Vault not active

    if (isBlacklisted('fluid', addr)) {
      console.log(`[${context}] Skipping blacklisted vault ${addr}`);
      continue;
    }

    const totals = data.totalSupplyAndBorrow ?? data[5];
    const totalSupplyWei = BigInt(totals?.totalSupplyVault ?? totals?.[0] ?? 0);
    if (totalSupplyWei === 0n) {
      console.log(`[${context}] Skipping vault ${addr} — zero TVL`);
      continue;
    }

    const supplyUsdPrice = tokenUsdPrices[normalizedSupply] ?? 0;
    if (supplyUsdPrice > 0) {
      const supplyUsd = Number(ethers.formatUnits(totalSupplyWei, decimals[collateralSlot])) * supplyUsdPrice;
      if (supplyUsd < MIN_TVL_USD) {
        console.log(`[${context}] Skipping vault ${addr} — TVL $${supplyUsd.toFixed(0)} < $${MIN_TVL_USD}`);
        continue;
      }
    }

    // Calculate LTV: collateralFactor / 10000 gives 0-1 decimal
    const lltv = collateralFactor / CF_PRECISION;
    const tradingLtv = lltv * (1 - safetyMarginPercent / 100);
    const targetLtv = calculateTargetLtv(tradingLtv, targetNumTrades);

    if (!Number.isFinite(tradingLtv) || tradingLtv <= 0) continue;

    const vaultId = Number(cv.vaultId ?? cv[10] ?? 0);
    const id = createProviderId("fluid", [chain, addr]);

    const loanSlot = collateralSlot === 'token0' ? 'token1' : 'token0';

    const prov = new FluidLendingProvider({
      id,
      chain,
      vaultAddress: addr,
      supplyToken: normalizedSupply,
      borrowToken: normalizedBorrow,
      collateralSlot,
      supplyDecimals: decimals[collateralSlot],
      borrowDecimals: decimals[loanSlot],
      tradingLtv,
      targetLtv,
      decimals,
      tokenService,
      tokenData: { lltv },
    });

    console.log(
      `[${context}] Added provider ${id} vault=${vaultId} (${collateralSlot} collateral, ${loanSlot} borrow) LTV=${(tradingLtv * 100).toFixed(1)}%`
    );
    providers.push(prov);
  }

  console.log(`[${context}] Created ${providers.length} providers on ${chain}`);
  return providers;
}
