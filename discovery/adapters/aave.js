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

    // Step 2: Enumerate all reserve tokens
    const reserveTokens = await dataProvider.getAllReservesTokens();
    console.log(`[AaveAdapter] Found ${reserveTokens.length} reserve tokens`);

    if (reserveTokens.length === 0) return [];

    // Step 3: Batch-fetch config, reserve data, and oracle prices via multicall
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
    }

    const { values, failedNames } = await multicall(provider, calls, {
      context: 'AaveDiscovery',
      logErrors: false,
    });

    if (failedNames.length > 0) {
      console.warn(`[AaveAdapter] ${failedNames.length} multicall failures (skipping affected tokens)`);
    }

    // Step 4: Parse reserve info
    const reserves = [];
    for (const [symbol, tokenAddress] of reserveTokens) {
      const addr = tokenAddress;
      const config = values[`config_${addr}`];
      const data = values[`data_${addr}`];
      const price = values[`price_${addr}`];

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
      });
    }

    console.log(`[AaveAdapter] Parsed ${reserves.length} reserves with valid data`);

    // Step 5: Cross-join to create all viable pairs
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

    console.log(`[AaveAdapter] Generated ${markets.length} pair combinations (${collateralCandidates.length} collateral × ${borrowCandidates.length} borrow candidates)`);
    return markets;
  }
}
