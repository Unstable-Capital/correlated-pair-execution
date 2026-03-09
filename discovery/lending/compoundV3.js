/**
 * Compound V3 (Comet) lending adapter for pair discovery.
 *
 * Discovers all collateral/base-token lending markets across known Comet
 * deployments. Compound V3 uses isolated markets — each Comet contract has
 * ONE borrowable base asset and multiple collateral assets.
 *
 * For each Comet, we enumerate collateral assets via getAssetInfo(i) and
 * produce one LendingMarket per collateral × base pair.
 */

import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { ILendingAdapter } from './ILendingAdapter.js';

// ─── Known Comet Deployments ─────────────────────────────────

const COMET_ADDRESSES = {
  mainnet: [
    { label: 'USDC', address: '0xc3d688B66703497DAA19211EEdff47f25384cdc3' },
    { label: 'USDT', address: '0x3Afdc9BCA9213A35503b077a6072F3D0d5AB0840' },
    { label: 'WETH', address: '0xA17581A9E3356d9A858b789D68B4d866e593aE94' },
    { label: 'wstETH', address: '0x3D0bb1ccaB520A66e607822fC55BC921738fAFE3' },
  ],
  base: [
    { label: 'USDC', address: '0xb125E6687d4313864e53df431d5425969c15Eb2F' },
    { label: 'USDbC', address: '0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf' },
    { label: 'WETH', address: '0x46e6b214b524310239732D51387075E0e70970bf' },
    { label: 'AERO', address: '0x784efeB622244d2348d4F2522f8860B96fbEcE89' },
  ],
  arbitrum: [
    { label: 'USDC', address: '0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf' },
    { label: 'USDC.e', address: '0xA5EDBDD9646f8dFF606d7448e414884C7d905dCA' },
    { label: 'USDT', address: '0xd98Be00b5D27fc98112BdE293e487f8D4cA57d07' },
    { label: 'WETH', address: '0x6f7D514bbD4aFf3BcD1140B7344b32f063dEe486' },
  ],
};

// ─── Minimal ABIs ────────────────────────────────────────────

const COMET_ABI = [
  'function baseToken() view returns (address)',
  'function baseTokenPriceFeed() view returns (address)',
  'function numAssets() view returns (uint8)',
  'function getAssetInfo(uint8 i) view returns (tuple(uint8 offset, address asset, address priceFeed, uint64 scale, uint64 borrowCollateralFactor, uint64 liquidateCollateralFactor, uint64 liquidationFactor, uint128 supplyCap))',
  'function getPrice(address priceFeed) view returns (uint256)',
  'function getUtilization() view returns (uint256)',
  'function getSupplyRate(uint256 utilization) view returns (uint64)',
  'function getBorrowRate(uint256 utilization) view returns (uint64)',
  'function totalSupply() view returns (uint256)',
  'function totalBorrow() view returns (uint256)',
];

const ERC20_ABI = [
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
];

// Compound V3 rate factor: rates are per-second, scaled by 1e18.
// APR = ratePerSecond * SECONDS_PER_YEAR
const SECONDS_PER_YEAR = 60 * 60 * 24 * 365;

// Chainlink-style price decimals used by Comet.getPrice()
const PRICE_DECIMALS = 8;

// ─── Adapter ─────────────────────────────────────────────────

export class CompoundV3LendingAdapter extends ILendingAdapter {
  get name() { return 'compound-v3'; }

  get supportedChains() { return ['mainnet', 'base', 'arbitrum']; }

  async discoverMarkets(chain, provider) {
    const comets = COMET_ADDRESSES[chain];
    if (!comets || comets.length === 0) {
      console.warn(`[CompoundV3Adapter] No Comet deployments configured for chain "${chain}"`);
      return [];
    }

    console.log(`[CompoundV3Adapter] Scanning ${comets.length} Comet markets on ${chain}`);

    try {
      return await this._discover(chain, comets, provider);
    } catch (err) {
      console.error(`[CompoundV3Adapter] Failed on ${chain}: ${err.message}`);
      return [];
    }
  }

  async _discover(chain, comets, provider) {
    // Step 1: Batch-fetch baseToken + numAssets for all Comets
    const initCalls = [];
    for (const comet of comets) {
      initCalls.push({
        name: `baseToken_${comet.address}`,
        target: comet.address,
        abi: COMET_ABI,
        method: 'baseToken',
      });
      initCalls.push({
        name: `numAssets_${comet.address}`,
        target: comet.address,
        abi: COMET_ABI,
        method: 'numAssets',
      });
    }

    const { values: initValues, failedNames: initFailed } = await multicall(provider, initCalls, {
      context: 'CompoundV3Init',
      logErrors: false,
    });

    if (initFailed.length > 0) {
      console.warn(`[CompoundV3Adapter] ${initFailed.length} init multicall failures`);
    }

    // Step 2: For each Comet, build detailed calls for asset info, rates, prices, and ERC20 metadata
    const detailCalls = [];
    const cometMeta = []; // Track which comets are valid

    for (const comet of comets) {
      const baseToken = initValues[`baseToken_${comet.address}`];
      const numAssets = initValues[`numAssets_${comet.address}`];

      if (!baseToken || numAssets == null) {
        console.warn(`[CompoundV3Adapter] Skipping ${comet.label} Comet (${comet.address}) — init call failed`);
        continue;
      }

      const numAssetsNum = Number(numAssets);
      cometMeta.push({ ...comet, baseToken, numAssets: numAssetsNum });

      // Base token ERC20 metadata
      detailCalls.push({
        name: `baseSymbol_${comet.address}`,
        target: baseToken,
        abi: ERC20_ABI,
        method: 'symbol',
      });
      detailCalls.push({
        name: `baseDecimals_${comet.address}`,
        target: baseToken,
        abi: ERC20_ABI,
        method: 'decimals',
      });

      // Base token price feed address + utilization + rates + totals
      detailCalls.push({
        name: `basePriceFeed_${comet.address}`,
        target: comet.address,
        abi: COMET_ABI,
        method: 'baseTokenPriceFeed',
      });
      detailCalls.push({
        name: `utilization_${comet.address}`,
        target: comet.address,
        abi: COMET_ABI,
        method: 'getUtilization',
      });
      detailCalls.push({
        name: `totalSupply_${comet.address}`,
        target: comet.address,
        abi: COMET_ABI,
        method: 'totalSupply',
      });
      detailCalls.push({
        name: `totalBorrow_${comet.address}`,
        target: comet.address,
        abi: COMET_ABI,
        method: 'totalBorrow',
      });

      // Asset info for each collateral
      for (let i = 0; i < numAssetsNum; i++) {
        detailCalls.push({
          name: `assetInfo_${comet.address}_${i}`,
          target: comet.address,
          abi: COMET_ABI,
          method: 'getAssetInfo',
          args: [i],
        });
      }
    }

    if (detailCalls.length === 0) return [];

    const { values: detailValues, failedNames: detailFailed } = await multicall(provider, detailCalls, {
      context: 'CompoundV3Detail',
      logErrors: false,
    });

    if (detailFailed.length > 0) {
      console.warn(`[CompoundV3Adapter] ${detailFailed.length} detail multicall failures`);
    }

    // Step 3: Collect all price feed addresses and collateral token addresses for batch price + ERC20 calls
    const priceCalls = [];
    const collateralTokens = new Set(); // unique collateral addresses needing ERC20 metadata

    for (const comet of cometMeta) {
      // Base token price
      const basePriceFeed = detailValues[`basePriceFeed_${comet.address}`];
      if (basePriceFeed) {
        priceCalls.push({
          name: `basePrice_${comet.address}`,
          target: comet.address,
          abi: COMET_ABI,
          method: 'getPrice',
          args: [basePriceFeed],
        });
      }

      // Utilization-dependent rates
      const utilization = detailValues[`utilization_${comet.address}`];
      if (utilization != null) {
        priceCalls.push({
          name: `supplyRate_${comet.address}`,
          target: comet.address,
          abi: COMET_ABI,
          method: 'getSupplyRate',
          args: [utilization],
        });
        priceCalls.push({
          name: `borrowRate_${comet.address}`,
          target: comet.address,
          abi: COMET_ABI,
          method: 'getBorrowRate',
          args: [utilization],
        });
      }

      // Collateral prices + ERC20 metadata
      for (let i = 0; i < comet.numAssets; i++) {
        const assetInfo = detailValues[`assetInfo_${comet.address}_${i}`];
        if (!assetInfo) continue;

        const collateralAddr = assetInfo.asset ?? assetInfo[1];
        const priceFeed = assetInfo.priceFeed ?? assetInfo[2];

        priceCalls.push({
          name: `collPrice_${comet.address}_${i}`,
          target: comet.address,
          abi: COMET_ABI,
          method: 'getPrice',
          args: [priceFeed],
        });

        if (!collateralTokens.has(collateralAddr.toLowerCase())) {
          collateralTokens.add(collateralAddr.toLowerCase());
          priceCalls.push({
            name: `collSymbol_${collateralAddr}`,
            target: collateralAddr,
            abi: ERC20_ABI,
            method: 'symbol',
          });
          priceCalls.push({
            name: `collDecimals_${collateralAddr}`,
            target: collateralAddr,
            abi: ERC20_ABI,
            method: 'decimals',
          });
        }
      }
    }

    const { values: priceValues, failedNames: priceFailed } = await multicall(provider, priceCalls, {
      context: 'CompoundV3Prices',
      logErrors: false,
    });

    if (priceFailed.length > 0) {
      console.warn(`[CompoundV3Adapter] ${priceFailed.length} price/rate multicall failures`);
    }

    // Step 4: Build LendingMarket objects
    const markets = [];

    for (const comet of cometMeta) {
      const baseSymbol = detailValues[`baseSymbol_${comet.address}`];
      const baseDecimals = detailValues[`baseDecimals_${comet.address}`];
      const basePrice = priceValues[`basePrice_${comet.address}`];
      const utilization = detailValues[`utilization_${comet.address}`];
      const totalSupplyRaw = detailValues[`totalSupply_${comet.address}`];
      const totalBorrowRaw = detailValues[`totalBorrow_${comet.address}`];
      const supplyRateRaw = priceValues[`supplyRate_${comet.address}`];
      const borrowRateRaw = priceValues[`borrowRate_${comet.address}`];

      if (!baseSymbol || baseDecimals == null || basePrice == null) {
        console.warn(`[CompoundV3Adapter] Skipping ${comet.label} Comet — missing base token data`);
        continue;
      }

      const baseDecimalsNum = Number(baseDecimals);
      const basePriceUsd = Number(basePrice) / 10 ** PRICE_DECIMALS;

      const totalSupply = totalSupplyRaw != null
        ? Number(ethers.formatUnits(totalSupplyRaw, baseDecimalsNum))
        : 0;
      const totalBorrow = totalBorrowRaw != null
        ? Number(ethers.formatUnits(totalBorrowRaw, baseDecimalsNum))
        : 0;
      const totalSupplyUsd = totalSupply * basePriceUsd;
      const totalBorrowUsd = totalBorrow * basePriceUsd;

      const utilizationRatio = utilization != null
        ? Number(utilization) / 1e18
        : (totalSupplyUsd > 0 ? totalBorrowUsd / totalSupplyUsd : 0);

      // Rates are per-second, scaled by 1e18
      const supplyApr = supplyRateRaw != null
        ? (Number(supplyRateRaw) / 1e18) * SECONDS_PER_YEAR
        : 0;
      const borrowApr = borrowRateRaw != null
        ? (Number(borrowRateRaw) / 1e18) * SECONDS_PER_YEAR
        : 0;

      // Generate one market per collateral asset
      for (let i = 0; i < comet.numAssets; i++) {
        const assetInfo = detailValues[`assetInfo_${comet.address}_${i}`];
        if (!assetInfo) continue;

        const collateralAddr = assetInfo.asset ?? assetInfo[1];
        const borrowCollateralFactor = assetInfo.borrowCollateralFactor ?? assetInfo[4];
        const liquidateCollateralFactor = assetInfo.liquidateCollateralFactor ?? assetInfo[5];

        const collSymbol = priceValues[`collSymbol_${collateralAddr}`];
        const collDecimals = priceValues[`collDecimals_${collateralAddr}`];
        const collPrice = priceValues[`collPrice_${comet.address}_${i}`];

        if (!collSymbol || collDecimals == null) continue;

        const collDecimalsNum = Number(collDecimals);
        const collPriceUsd = collPrice != null ? Number(collPrice) / 10 ** PRICE_DECIMALS : 0;

        // borrowCollateralFactor and liquidateCollateralFactor are scaled by 1e18
        const ltv = Number(borrowCollateralFactor) / 1e18;
        const liquidationThreshold = Number(liquidateCollateralFactor) / 1e18;

        markets.push({
          protocol: 'compound-v3',
          chain,
          marketId: `compound-v3-${comet.address.toLowerCase()}`,
          collateral: {
            address: collateralAddr,
            symbol: collSymbol,
            decimals: collDecimalsNum,
          },
          loan: {
            address: comet.baseToken,
            symbol: baseSymbol,
            decimals: baseDecimalsNum,
          },
          ltv,
          liquidationThreshold,
          totalSupplyUsd,
          totalBorrowUsd,
          utilization: utilizationRatio,
          borrowApr,
          supplyApr,
          poolType: 'isolated',
          isActive: true,
          isFrozen: false,
          borrowingEnabled: true,
          raw: {
            collateralPriceUsd: collPriceUsd,
            loanPriceUsd: basePriceUsd,
            cometAddress: comet.address,
            cometLabel: comet.label,
          },
        });
      }
    }

    console.log(`[CompoundV3Adapter] Generated ${markets.length} collateral/base markets across ${cometMeta.length} Comet deployments`);
    return markets;
  }
}
