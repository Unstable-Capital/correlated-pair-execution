/**
 * Fluid Lending adapter for pair discovery.
 *
 * Discovers all Fluid vaults on a chain using the FluidVaultResolver contract.
 * Each vault is an isolated lending market with a single collateral token and a
 * single borrow token.
 *
 * The resolver's getVaultsEntireData() returns all vault data in a single call,
 * including tokens, LTV (collateralFactor), liquidation threshold, supply/borrow
 * totals, and interest rates.
 *
 * Fluid vaults support "smart collateral" and "smart debt" modes where supply or
 * borrow tokens are DEX LP positions (token0 + token1). For simplicity, this
 * adapter only processes standard vaults where supplyToken.token1 == address(0)
 * and borrowToken.token1 == address(0) (i.e., single-asset collateral and debt).
 *
 * Deployed on: Ethereum mainnet, Base, Arbitrum (same resolver address on all chains).
 */

import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { ILendingAdapter } from './ILendingAdapter.js';

// ─── Contract Addresses ─────────────────────────────────────

const FLUID_VAULT_RESOLVER = '0xA5C3E16523eeeDDcC34706b0E6bE88b4c6EA95cC';

const SUPPORTED_CHAINS = ['mainnet', 'ethereum', 'base', 'arbitrum'];

// ─── Minimal ABIs ───────────────────────────────────────────

// VaultResolver ABI — only the functions we need.
// getVaultsEntireData() returns VaultEntireData[] for all vaults.
// getAllVaultsAddresses() returns all vault addresses.
const VAULT_RESOLVER_ABI = [
  'function getAllVaultsAddresses() view returns (address[])',
  'function getTotalVaults() view returns (uint256)',
  // getVaultEntireData returns a complex nested struct. We define the full tuple
  // inline so ethers can decode it. Field order matches the Solidity struct.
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
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
];

const NATIVE_ETH = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const ADDRESS_ZERO = '0x0000000000000000000000000000000000000000';
const WETH_BY_CHAIN = {
  mainnet: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  ethereum: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  base: '0x4200000000000000000000000000000000000006',
  arbitrum: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
};

// Collateral factor and liquidation threshold are stored as uint16 values
// where the value represents a percentage * 100 (e.g., 8500 = 85%).
// To convert to a 0-1 decimal: divide by 10000.
const CF_PRECISION = 10000;

// Vault supply/borrow rate from the resolver is in 1e2 precision (percent * 100)
// i.e., a value of 500 means 5.00% APR. Divide by 10000 to get 0-1 decimal.
const RATE_PRECISION = 10000;

// Multicall batch size to avoid oversized RPC calls
const MULTICALL_BATCH_SIZE = 50;

// ─── Adapter ────────────────────────────────────────────────

export class FluidLendingAdapter extends ILendingAdapter {
  get name() { return 'fluid'; }

  get supportedChains() {
    return ['mainnet', 'base', 'arbitrum'];
  }

  /**
   * Discover all Fluid lending vaults on a chain.
   *
   * @param {string} chain - Chain name (e.g., 'base', 'mainnet', 'arbitrum')
   * @param {import('ethers').Provider} provider - ethers JSON-RPC provider
   * @returns {Promise<Array<Object>>} Array of LendingMarket objects
   */
  async discoverMarkets(chain, provider) {
    const context = 'FluidLendingAdapter';

    if (!SUPPORTED_CHAINS.includes(chain)) {
      console.warn(`[${context}] Chain "${chain}" is not supported, returning empty array`);
      return [];
    }

    console.log(`[${context}] Scanning Fluid vaults on ${chain}`);

    try {
      return await this._discover(chain, provider);
    } catch (err) {
      console.error(`[${context}] Failed on ${chain}: ${err.message}`);
      return [];
    }
  }

  /**
   * @param {string} chain
   * @param {import('ethers').Provider} provider
   * @returns {Promise<Array<Object>>}
   */
  async _discover(chain, provider) {
    const context = 'FluidLendingAdapter';
    const resolver = new ethers.Contract(FLUID_VAULT_RESOLVER, VAULT_RESOLVER_ABI, provider);

    // Step 1: Get all vault addresses
    let vaultAddresses;
    try {
      vaultAddresses = await resolver.getAllVaultsAddresses();
    } catch (err) {
      console.warn(`[${context}] Failed to fetch vault addresses on ${chain}: ${err.message}`);
      return [];
    }

    if (vaultAddresses.length === 0) {
      console.log(`[${context}] No vaults found on ${chain}`);
      return [];
    }

    console.log(`[${context}] Found ${vaultAddresses.length} vaults on ${chain}`);

    // Step 2: Batch-fetch vault data via multicall
    const vaultDataCalls = vaultAddresses.map((addr) => ({
      name: `vault_${addr}`,
      target: FLUID_VAULT_RESOLVER,
      abi: VAULT_RESOLVER_ABI,
      method: 'getVaultEntireData',
      args: [addr],
    }));

    const allVaultData = {};
    const allFailed = [];

    for (let i = 0; i < vaultDataCalls.length; i += MULTICALL_BATCH_SIZE) {
      const batch = vaultDataCalls.slice(i, i + MULTICALL_BATCH_SIZE);
      const { values, failedNames } = await multicall(provider, batch, {
        context: `${context}:vaultData`,
        logErrors: false,
      });
      Object.assign(allVaultData, values);
      allFailed.push(...failedNames);
    }

    if (allFailed.length > 0) {
      console.warn(`[${context}] ${allFailed.length} vault data calls failed`);
    }

    // Step 3: Collect unique token addresses for ERC20 metadata
    const tokenAddresses = new Set();
    const vaultEntries = [];

    for (const addr of vaultAddresses) {
      const data = allVaultData[`vault_${addr}`];
      if (!data) continue;

      const cv = data.constantVariables;
      const supplyToken0 = cv.supplyToken.token0?.toLowerCase();
      const supplyToken1 = cv.supplyToken.token1?.toLowerCase();
      const borrowToken0 = cv.borrowToken.token0?.toLowerCase();
      const borrowToken1 = cv.borrowToken.token1?.toLowerCase();

      // Skip smart collateral/debt vaults (DEX LP positions with two tokens)
      // — only process simple single-asset vaults
      if (supplyToken1 && supplyToken1 !== ADDRESS_ZERO) {
        continue; // Smart collateral vault — skip
      }
      if (borrowToken1 && borrowToken1 !== ADDRESS_ZERO) {
        continue; // Smart debt vault — skip
      }

      if (!supplyToken0 || supplyToken0 === ADDRESS_ZERO) continue;
      if (!borrowToken0 || borrowToken0 === ADDRESS_ZERO) continue;

      // Normalize native ETH to WETH for token metadata lookup
      const weth = WETH_BY_CHAIN[chain] ?? WETH_BY_CHAIN.mainnet;
      const normalizedSupply = supplyToken0 === NATIVE_ETH ? weth : supplyToken0;
      const normalizedBorrow = borrowToken0 === NATIVE_ETH ? weth : borrowToken0;

      tokenAddresses.add(normalizedSupply);
      tokenAddresses.add(normalizedBorrow);

      vaultEntries.push({
        address: addr,
        data,
        supplyTokenAddr: normalizedSupply,
        borrowTokenAddr: normalizedBorrow,
      });
    }

    console.log(`[${context}] ${vaultEntries.length} standard vaults (excluding smart col/debt)`);

    if (vaultEntries.length === 0) return [];

    // Step 4: Fetch ERC20 metadata for all unique tokens
    const tokenMeta = await this._fetchTokenMetadata([...tokenAddresses], provider, context);

    // Step 5: Build LendingMarket objects
    const markets = [];

    for (const entry of vaultEntries) {
      const { address: vaultAddr, data, supplyTokenAddr, borrowTokenAddr } = entry;

      const supplyMeta = tokenMeta.get(supplyTokenAddr);
      const borrowMeta = tokenMeta.get(borrowTokenAddr);

      if (!supplyMeta || !borrowMeta) {
        continue; // Skip if we couldn't fetch token metadata
      }

      const configs = data.configs;
      const rates = data.exchangePricesAndRates;
      const totals = data.totalSupplyAndBorrow;

      // Collateral factor and liquidation threshold are uint16 values
      // where value / 10000 gives the 0-1 ratio (e.g., 8500 → 0.85)
      const collateralFactor = Number(configs.collateralFactor) / CF_PRECISION;
      const liquidationThreshold = Number(configs.liquidationThreshold) / CF_PRECISION;

      // Total supply and borrow are in raw token units (wei)
      const totalSupplyRaw = totals.totalSupplyVault;
      const totalBorrowRaw = totals.totalBorrowVault;
      const totalSupply = Number(ethers.formatUnits(totalSupplyRaw, supplyMeta.decimals));
      const totalBorrow = Number(ethers.formatUnits(totalBorrowRaw, borrowMeta.decimals));

      // Vault rates: supplyRateVault and borrowRateVault are in 1e2 precision
      // (i.e., value of 500 = 5.00%). Convert to 0-1 decimal.
      const supplyRate = Number(rates.supplyRateVault);
      const borrowRate = Number(rates.borrowRateVault);
      const supplyApr = supplyRate / RATE_PRECISION;
      const borrowApr = borrowRate / RATE_PRECISION;

      // We don't have oracle prices from the resolver in USD terms for supply
      // token directly (oraclePriceOperate is the collateral-to-debt price ratio).
      // Leave USD fields as null; downstream correlation can enrich with price feeds.
      const totalSupplyUsd = null;
      const totalBorrowUsd = null;

      // Utilization: borrow / supply in token-denominated terms
      // For a rough proxy, use the vault's own supply/borrow (both are in their
      // respective token units, so this only makes sense when the same token —
      // use the liquidity layer data instead).
      const totalSupplyLiq = Number(totals.totalSupplyLiquidityOrDex);
      const totalBorrowLiq = Number(totals.totalBorrowLiquidityOrDex);
      const utilization = totalSupplyLiq > 0 ? Math.min(totalBorrowLiq / totalSupplyLiq, 1) : 0;

      // Determine if vault is active: has positions and non-zero collateral factor
      const totalPositions = Number(data.vaultState.totalPositions);
      const isActive = collateralFactor > 0;

      const vaultId = Number(data.constantVariables.vaultId);

      markets.push({
        protocol: 'fluid',
        chain,
        marketId: `fluid-vault-${vaultId}`,
        collateral: {
          address: supplyTokenAddr,
          symbol: supplyMeta.symbol,
          decimals: supplyMeta.decimals,
        },
        loan: {
          address: borrowTokenAddr,
          symbol: borrowMeta.symbol,
          decimals: borrowMeta.decimals,
        },
        ltv: collateralFactor,
        liquidationThreshold,
        totalSupplyUsd,
        totalBorrowUsd,
        utilization,
        borrowApr,
        supplyApr,
        poolType: 'isolated',
        isActive,
        isFrozen: false, // Fluid vaults don't have a freeze flag in the resolver
        borrowingEnabled: isActive,
        raw: {
          vaultAddress: vaultAddr,
          vaultId,
          vaultType: Number(data.constantVariables.vaultType),
          isSmartCol: data.isSmartCol,
          isSmartDebt: data.isSmartDebt,
          totalSupply,
          totalBorrow,
          totalSupplyLiquidityOrDex: totalSupplyLiq,
          totalBorrowLiquidityOrDex: totalBorrowLiq,
          liquidationMaxLimit: Number(configs.liquidationMaxLimit) / CF_PRECISION,
          liquidationPenalty: Number(configs.liquidationPenalty) / CF_PRECISION,
          borrowFee: Number(configs.borrowFee) / CF_PRECISION,
          oraclePriceOperate: configs.oraclePriceOperate?.toString(),
          oraclePriceLiquidate: configs.oraclePriceLiquidate?.toString(),
          totalPositions,
          supplyRateMagnifier: Number(configs.supplyRateMagnifier),
          borrowRateMagnifier: Number(configs.borrowRateMagnifier),
        },
      });
    }

    console.log(`[${context}] Discovered ${markets.length} lending markets on ${chain}`);
    return markets;
  }

  /**
   * Fetch ERC20 symbol and decimals for a list of token addresses.
   * @param {string[]} tokenAddresses
   * @param {import('ethers').Provider} provider
   * @param {string} context
   * @returns {Promise<Map<string, {symbol: string, decimals: number}>>}
   */
  async _fetchTokenMetadata(tokenAddresses, provider, context) {
    const calls = [];
    for (const addr of tokenAddresses) {
      calls.push({
        name: `symbol_${addr}`,
        target: addr,
        abi: ERC20_ABI,
        method: 'symbol',
        args: [],
      });
      calls.push({
        name: `decimals_${addr}`,
        target: addr,
        abi: ERC20_ABI,
        method: 'decimals',
        args: [],
      });
    }

    const allValues = {};

    for (let i = 0; i < calls.length; i += MULTICALL_BATCH_SIZE) {
      const batch = calls.slice(i, i + MULTICALL_BATCH_SIZE);
      const { values } = await multicall(provider, batch, {
        context: `${context}:tokenMeta`,
        logErrors: false,
      });
      Object.assign(allValues, values);
    }

    const meta = new Map();
    for (const addr of tokenAddresses) {
      const symbol = allValues[`symbol_${addr}`];
      const decimals = allValues[`decimals_${addr}`];
      if (symbol != null && decimals != null) {
        meta.set(addr, { symbol, decimals: Number(decimals) });
      }
    }

    return meta;
  }
}
