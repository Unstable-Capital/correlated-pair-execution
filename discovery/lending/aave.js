/**
 * Aave V3 lending adapter for pair discovery.
 *
 * Discovers all reserve tokens on an Aave V3 deployment, fetches their
 * configuration and market data, then generates all viable collateral/loan
 * pair combinations.
 *
 * The cross-join produces N*(N-1) pairs for N reserves. The correlation
 * step (downstream) filters this to only same-category pairs.
 */

import { ethers } from 'ethers';
import { address } from '../../config/addresses.js';
import { multicall } from '../../services/multicall.js';
import { ILendingAdapter } from './ILendingAdapter.js';

// ─── Minimal ABIs (inline to avoid importing heavy ABI files) ──

const POOL_ABI = [
  'function ADDRESSES_PROVIDER() view returns (address)',
  'function getConfiguration(address asset) view returns (uint256 data)',
  // V3.1 eMode interface
  'function getEModeCategoryCollateralConfig(uint8 id) view returns (uint16 ltv, uint16 liquidationThreshold, uint16 liquidationBonus)',
  'function getEModeCategoryLabel(uint8 id) view returns (string)',
  // V3.0 eMode fallback
  'function getEModeCategoryData(uint8 id) view returns (uint16 ltv, uint16 liquidationThreshold, uint16 liquidationBonus, address priceSource, string label)',
];

const ADDRESSES_PROVIDER_ABI = [
  'function getPoolDataProvider() view returns (address)',
  'function getPriceOracle() view returns (address)',
];

const DATA_PROVIDER_ABI = [
  'function getAllReservesTokens() view returns (tuple(string symbol, address tokenAddress)[])',
  'function getReserveConfigurationData(address asset) view returns (uint256 decimals, uint256 ltv, uint256 liquidationThreshold, uint256 liquidationBonus, uint256 reserveFactor, bool usageAsCollateralEnabled, bool borrowingEnabled, bool stableBorrowRateEnabled, bool isActive, bool isFrozen)',
  'function getReserveData(address asset) view returns (uint256 unbacked, uint256 accruedToTreasuryScaled, uint256 totalAToken, uint256 totalStableDebt, uint256 totalVariableDebt, uint256 liquidityRate, uint256 variableBorrowRate, uint256 stableBorrowRate, uint256 averageStableBorrowRate, uint256 liquidityIndex, uint256 variableBorrowIndex, uint40 lastUpdateTimestamp)',
];

const ORACLE_ABI = [
  'function getAssetPrice(address asset) view returns (uint256)',
];

const RAY = 1e27;

// Max eMode category ID to scan (10 covers all known deployments)
const MAX_EMODE_CATEGORY = 10;

// Extract eMode category from configuration bitmap (bits 168-175)
function extractEModeCategory(configBitmap) {
  return Number((BigInt(configBitmap) >> 168n) & 0xFFn);
}

// ─── Adapter ────────────────────────────────────────────────

export class AaveLendingAdapter extends ILendingAdapter {
  get name() { return 'aave'; }

  get supportedChains() {
    return Object.keys(address).filter((chain) => address[chain]?.aave?.poolProxy);
  }

  async discoverMarkets(chain, provider) {
    const poolProxy = address[chain]?.aave?.poolProxy;
    if (!poolProxy) {
      console.warn(`[AaveAdapter] No pool proxy configured for chain "${chain}"`);
      return [];
    }

    console.log(`[AaveAdapter] Scanning Aave V3 on ${chain} (pool: ${poolProxy})`);

    try {
      return await this._discover(chain, poolProxy, provider);
    } catch (err) {
      console.error(`[AaveAdapter] Failed on ${chain}: ${err.message}`);
      return [];
    }
  }

  async _discover(chain, poolProxy, provider) {
    // Step 1: Resolve infrastructure addresses
    const pool = new ethers.Contract(poolProxy, POOL_ABI, provider);
    const addressesProviderAddr = await pool.ADDRESSES_PROVIDER();
    const addressesProvider = new ethers.Contract(addressesProviderAddr, ADDRESSES_PROVIDER_ABI, provider);

    const [dataProviderAddr, oracleAddr] = await Promise.all([
      addressesProvider.getPoolDataProvider(),
      addressesProvider.getPriceOracle(),
    ]);

    const dataProvider = new ethers.Contract(dataProviderAddr, DATA_PROVIDER_ABI, provider);

    // Step 2: Fetch eMode categories
    const eModeCategories = await this._fetchEModeCategories(pool);
    console.log(`[AaveAdapter] Found ${eModeCategories.size} eMode categories on ${chain}`);

    // Step 3: Enumerate all reserve tokens
    const reserveTokens = await dataProvider.getAllReservesTokens();
    console.log(`[AaveAdapter] Found ${reserveTokens.length} reserve tokens`);

    if (reserveTokens.length === 0) return [];

    // Step 4: Batch-fetch config, reserve data, oracle prices, and config bitmap via multicall
    const calls = [];
    for (const [symbol, tokenAddress] of reserveTokens) {
      const addr = tokenAddress;
      calls.push({
        name: `config_${addr}`,
        target: dataProviderAddr,
        abi: DATA_PROVIDER_ABI,
        method: 'getReserveConfigurationData',
        args: [addr],
      });
      calls.push({
        name: `data_${addr}`,
        target: dataProviderAddr,
        abi: DATA_PROVIDER_ABI,
        method: 'getReserveData',
        args: [addr],
      });
      calls.push({
        name: `price_${addr}`,
        target: oracleAddr,
        abi: ORACLE_ABI,
        method: 'getAssetPrice',
        args: [addr],
      });
      calls.push({
        name: `bitmap_${addr}`,
        target: poolProxy,
        abi: POOL_ABI,
        method: 'getConfiguration',
        args: [addr],
      });
    }

    const { values, failedNames } = await multicall(provider, calls, {
      context: 'AaveDiscovery',
      logErrors: false,
    });

    if (failedNames.length > 0) {
      console.warn(`[AaveAdapter] ${failedNames.length} multicall failures (skipping affected tokens)`);
    }

    // Step 5: Parse reserve info
    const reserves = [];
    for (const [symbol, tokenAddress] of reserveTokens) {
      const addr = tokenAddress;
      const config = values[`config_${addr}`];
      const data = values[`data_${addr}`];
      const price = values[`price_${addr}`];
      const bitmap = values[`bitmap_${addr}`];

      if (!config || !data || price == null) continue;

      // config is a tuple: [decimals, ltv, liquidationThreshold, liquidationBonus,
      //   reserveFactor, usageAsCollateralEnabled, borrowingEnabled,
      //   stableBorrowRateEnabled, isActive, isFrozen]
      const decimals = Number(config[0]);
      const ltv = Number(config[1]) / 10000;
      const liquidationThreshold = Number(config[2]) / 10000;
      const usageAsCollateralEnabled = config[5];
      const borrowingEnabled = config[6];
      const isActive = config[8];
      const isFrozen = config[9];

      // data tuple: [unbacked, accruedToTreasuryScaled, totalAToken, totalStableDebt,
      //   totalVariableDebt, liquidityRate, variableBorrowRate, ...]
      const totalSupply = Number(ethers.formatUnits(data[2], decimals)); // totalAToken
      const totalVariableDebt = Number(ethers.formatUnits(data[4], decimals));
      const supplyApr = Number(data[5]) / RAY; // liquidityRate
      const borrowApr = Number(data[6]) / RAY; // variableBorrowRate

      // Oracle price has 8 decimals (Aave V3 convention)
      const priceUsd = Number(price) / 1e8;
      const totalSupplyUsd = totalSupply * priceUsd;
      const totalBorrowUsd = totalVariableDebt * priceUsd;

      // Extract eMode category from configuration bitmap
      const eModeCategory = bitmap != null ? extractEModeCategory(bitmap[0] ?? bitmap) : 0;

      reserves.push({
        symbol,
        address: addr,
        decimals,
        ltv,
        liquidationThreshold,
        usageAsCollateralEnabled,
        borrowingEnabled,
        isActive,
        isFrozen,
        totalSupply,
        totalSupplyUsd,
        totalBorrowUsd,
        supplyApr,
        borrowApr,
        priceUsd,
        eModeCategory,
      });
    }

    console.log(`[AaveAdapter] Parsed ${reserves.length} reserves with valid data`);

    // Step 6: Cross-join to create all viable pairs
    // A can be collateral if: usageAsCollateralEnabled && ltv > 0 && isActive && !isFrozen
    // B can be borrowed if: borrowingEnabled && isActive && !isFrozen
    const markets = [];

    const collateralCandidates = reserves.filter(
      (r) => r.usageAsCollateralEnabled && r.ltv > 0 && r.isActive && !r.isFrozen
    );
    const borrowCandidates = reserves.filter(
      (r) => r.borrowingEnabled && r.isActive && !r.isFrozen
    );

    for (const collateral of collateralCandidates) {
      for (const loan of borrowCandidates) {
        if (collateral.address === loan.address) continue;

        // Check for eMode: if both assets share a category, use eMode LTV
        let eModeLtv = null;
        let eModeLiquidationThreshold = null;
        let eModeLabel = null;
        let eModeCategoryId = null;

        if (collateral.eModeCategory > 0 && collateral.eModeCategory === loan.eModeCategory) {
          const cat = eModeCategories.get(collateral.eModeCategory);
          if (cat) {
            eModeLtv = Number(cat.ltv) / 10000;
            eModeLiquidationThreshold = Number(cat.liqThreshold) / 10000;
            eModeLabel = cat.label;
            eModeCategoryId = collateral.eModeCategory;
          }
        }

        markets.push({
          protocol: 'aave',
          chain,
          marketId: `aave-v3-${chain}`,
          collateral: {
            address: collateral.address,
            symbol: collateral.symbol,
            decimals: collateral.decimals,
          },
          loan: {
            address: loan.address,
            symbol: loan.symbol,
            decimals: loan.decimals,
          },
          ltv: collateral.ltv,
          liquidationThreshold: collateral.liquidationThreshold,
          eModeLtv,
          eModeLiquidationThreshold,
          eModeLabel,
          eModeCategoryId,
          totalSupplyUsd: collateral.totalSupplyUsd,
          totalBorrowUsd: loan.totalBorrowUsd,
          utilization: loan.totalSupplyUsd > 0 ? loan.totalBorrowUsd / loan.totalSupplyUsd : 0,
          borrowApr: loan.borrowApr,
          supplyApr: collateral.supplyApr,
          poolType: 'shared',
          isActive: true,
          isFrozen: false,
          borrowingEnabled: true,
          raw: {
            collateralPriceUsd: collateral.priceUsd,
            loanPriceUsd: loan.priceUsd,
            collateralTotalSupply: collateral.totalSupply,
            loanTotalBorrow: loan.priceUsd > 0 ? loan.totalBorrowUsd / loan.priceUsd : null,
            loanAvailableLiquidity: loan.priceUsd > 0 ? (loan.totalSupplyUsd - loan.totalBorrowUsd) / loan.priceUsd : null,
          },
        });
      }
    }

    const eModeCount = markets.filter((m) => m.eModeLtv != null).length;
    console.log(`[AaveAdapter] Generated ${markets.length} pair combinations (${collateralCandidates.length} collateral × ${borrowCandidates.length} borrow), ${eModeCount} with eMode`);
    return markets;
  }

  /**
   * Fetch eMode categories from the Pool contract.
   * Tries V3.1 interface first (separate label + config), falls back to V3.0.
   * @param {ethers.Contract} pool - Pool contract instance
   * @returns {Promise<Map<number, {ltv: number, liqThreshold: number, liqBonus: number, label: string}>>}
   */
  async _fetchEModeCategories(pool) {
    const categories = new Map();
    for (let id = 1; id <= MAX_EMODE_CATEGORY; id++) {
      try {
        // V3.1 interface
        const [ltv, liqThreshold, liqBonus] = await pool.getEModeCategoryCollateralConfig(id);
        if (ltv === 0 && liqThreshold === 0) continue;
        let label = '';
        try { label = await pool.getEModeCategoryLabel(id); } catch { /* optional */ }
        categories.set(id, { ltv, liqThreshold, liqBonus, label });
      } catch {
        // V3.0 fallback
        try {
          const [ltv, liqThreshold, liqBonus, , label] = await pool.getEModeCategoryData(id);
          if (ltv === 0 && liqThreshold === 0) continue;
          categories.set(id, { ltv, liqThreshold, liqBonus, label });
        } catch {
          // Category doesn't exist
        }
      }
    }
    return categories;
  }
}
