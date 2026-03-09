/**
 * Dolomite lending adapter — margin trading protocol with shared pool architecture.
 *
 * Dolomite uses a single DolomiteMargin contract per chain that holds all assets.
 * Markets are identified by ascending numeric IDs. Each market has a token,
 * oracle, interest setter, and risk parameters.
 *
 * Key architecture:
 *   - Markets enumerated via getNumMarkets() + getMarketTokenAddress(id)
 *   - Supply/borrow tracked as Par values, converted to Wei via index
 *   - Interest accrues per second (not per block)
 *   - Global liquidation ratio: 115% (marginRatio = 15%)
 *   - Per-market margin premium adjusts effective liquidation threshold
 *
 * DolomiteMargin addresses:
 *   Ethereum: 0x003Ca23Fd5F0ca87D01F6eC6CD14A8AE60c2b97D
 *   Arbitrum: 0x6bd780e7fdf01d77e4d475c821f1e7ae05409072
 */

import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { ILendingAdapter } from './ILendingAdapter.js';

const MARGIN_CONTRACTS = {
  mainnet: '0x003Ca23Fd5F0ca87D01F6eC6CD14A8AE60c2b97D',
  arbitrum: '0x6bd780e7fdf01d77e4d475c821f1e7ae05409072',
};

const MARGIN_ABI = [
  'function getNumMarkets() view returns (uint256)',
  'function getMarketTokenAddress(uint256 marketId) view returns (address)',
  'function getMarketTotalPar(uint256 marketId) view returns (tuple(uint128 borrow, uint128 supply))',
  'function getMarketCurrentIndex(uint256 marketId) view returns (tuple(uint96 borrow, uint96 supply, uint32 lastUpdate))',
  'function getMarketInterestRate(uint256 marketId) view returns (tuple(uint256 value))',
  'function getMarketPrice(uint256 marketId) view returns (tuple(uint256 value))',
  'function getMarketMarginPremium(uint256 marketId) view returns (tuple(uint256 value))',
  'function getMarketIsClosing(uint256 marketId) view returns (bool)',
  'function getMarginRatio() view returns (tuple(uint256 value))',
];

const ERC20_ABI = [
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
];

/** Dolomite Decimal base: 1e18 */
const BASE = 10n ** 18n;

/** Seconds per year for APR calculation */
const SECONDS_PER_YEAR = 365.25 * 24 * 3600;

export class DolomiteAdapter extends ILendingAdapter {
  get name() { return 'dolomite'; }
  get supportedChains() { return Object.keys(MARGIN_CONTRACTS); }

  async discoverMarkets(chain, provider) {
    const marginAddr = MARGIN_CONTRACTS[chain];
    if (!marginAddr) return [];

    console.log(`[DolomiteAdapter] Scanning Dolomite on ${chain} (margin: ${marginAddr})`);

    // Step 1: Get number of markets and global margin ratio
    const metaCalls = [
      { name: 'numMarkets', target: marginAddr, abi: MARGIN_ABI, method: 'getNumMarkets', args: [] },
      { name: 'marginRatio', target: marginAddr, abi: MARGIN_ABI, method: 'getMarginRatio', args: [] },
    ];

    const { values: meta } = await multicall(provider, metaCalls, {
      allowFailure: false,
      context: 'Dolomite-Meta',
    });

    const numMarkets = Number(meta.numMarkets);
    const globalMarginRatio = Number(meta.marginRatio.value) / 1e18; // e.g., 0.15 = 115% collateral
    const globalLiqThreshold = 1 / (1 + globalMarginRatio); // e.g., 1/1.15 ≈ 0.8696

    console.log(`[DolomiteAdapter] ${numMarkets} markets, global margin ratio: ${(globalMarginRatio * 100).toFixed(1)}%`);

    if (numMarkets === 0) return [];

    // Step 2: Batch fetch per-market data
    const marketCalls = [];
    for (let i = 0; i < numMarkets; i++) {
      marketCalls.push(
        { name: `token_${i}`, target: marginAddr, abi: MARGIN_ABI, method: 'getMarketTokenAddress', args: [i] },
        { name: `par_${i}`, target: marginAddr, abi: MARGIN_ABI, method: 'getMarketTotalPar', args: [i] },
        { name: `index_${i}`, target: marginAddr, abi: MARGIN_ABI, method: 'getMarketCurrentIndex', args: [i] },
        { name: `rate_${i}`, target: marginAddr, abi: MARGIN_ABI, method: 'getMarketInterestRate', args: [i] },
        { name: `price_${i}`, target: marginAddr, abi: MARGIN_ABI, method: 'getMarketPrice', args: [i] },
        { name: `premium_${i}`, target: marginAddr, abi: MARGIN_ABI, method: 'getMarketMarginPremium', args: [i] },
        { name: `closing_${i}`, target: marginAddr, abi: MARGIN_ABI, method: 'getMarketIsClosing', args: [i] },
      );
    }

    const { values: marketData } = await multicall(provider, marketCalls, {
      allowFailure: true,
      context: 'Dolomite-Markets',
    });

    // Step 3: Get token metadata (symbol, decimals) for all unique tokens
    const tokenAddresses = new Map(); // marketId → address
    for (let i = 0; i < numMarkets; i++) {
      const addr = marketData[`token_${i}`];
      if (addr && addr !== ethers.ZeroAddress) {
        tokenAddresses.set(i, addr);
      }
    }

    const uniqueTokens = [...new Set(tokenAddresses.values())];
    const tokenMetaCalls = [];
    for (const addr of uniqueTokens) {
      tokenMetaCalls.push(
        { name: `sym_${addr}`, target: addr, abi: ERC20_ABI, method: 'symbol', args: [] },
        { name: `dec_${addr}`, target: addr, abi: ERC20_ABI, method: 'decimals', args: [] },
      );
    }

    const { values: tokenMeta } = await multicall(provider, tokenMetaCalls, {
      allowFailure: true,
      context: 'Dolomite-TokenMeta',
    });

    const tokenInfo = new Map(); // address → { symbol, decimals }
    for (const addr of uniqueTokens) {
      const symbol = tokenMeta[`sym_${addr}`] ?? 'UNKNOWN';
      const decimals = tokenMeta[`dec_${addr}`] != null ? Number(tokenMeta[`dec_${addr}`]) : 18;
      tokenInfo.set(addr.toLowerCase(), { address: addr, symbol, decimals });
    }

    // Step 4: Build market objects with supply/borrow in USD
    const markets = [];
    for (let i = 0; i < numMarkets; i++) {
      const tokenAddr = tokenAddresses.get(i);
      if (!tokenAddr) continue;

      const par = marketData[`par_${i}`];
      const index = marketData[`index_${i}`];
      const rate = marketData[`rate_${i}`];
      const price = marketData[`price_${i}`];
      const premium = marketData[`premium_${i}`];
      const isClosing = marketData[`closing_${i}`] ?? false;

      if (!par || !index || !price) continue;

      const info = tokenInfo.get(tokenAddr.toLowerCase());
      if (!info) continue;

      // Convert Par to Wei: Wei = Par * Index / 1e18
      const supplyPar = BigInt(par.supply);
      const borrowPar = BigInt(par.borrow);
      const supplyIndex = BigInt(index.supply);
      const borrowIndex = BigInt(index.borrow);

      const supplyWei = supplyPar * supplyIndex / BASE;
      const borrowWei = borrowPar * borrowIndex / BASE;

      // Price is in USD with 36 - tokenDecimals precision
      // priceUsd = price.value / 10^(36 - decimals)
      const pricePrecision = 36 - info.decimals;
      const priceUsd = Number(price.value) / (10 ** pricePrecision);

      const supplyUsd = Number(ethers.formatUnits(supplyWei, info.decimals)) * priceUsd;
      const borrowUsd = Number(ethers.formatUnits(borrowWei, info.decimals)) * priceUsd;

      // Interest rate: per-second rate * SECONDS_PER_YEAR
      const ratePerSecond = rate ? Number(rate.value) / 1e18 : 0;
      const borrowApr = ratePerSecond * SECONDS_PER_YEAR;

      // Supply APR: borrowAPR * utilization (simplified)
      const utilization = supplyUsd > 0 ? borrowUsd / supplyUsd : 0;
      const supplyApr = borrowApr * utilization;

      // Per-market margin premium adjusts liquidation threshold
      const marginPremium = premium ? Number(premium.value) / 1e18 : 0;
      const effectiveLiqThreshold = 1 / (1 + globalMarginRatio + marginPremium);
      // LTV is slightly below liquidation threshold
      const ltv = effectiveLiqThreshold * 0.98;

      markets.push({
        marketId: i,
        token: info,
        supplyUsd,
        borrowUsd,
        utilization,
        borrowApr,
        supplyApr,
        priceUsd,
        ltv,
        liquidationThreshold: effectiveLiqThreshold,
        isClosing,
        marginPremium,
      });
    }

    console.log(`[DolomiteAdapter] Parsed ${markets.length} markets with token data`);

    // Step 5: Generate pair combinations (all non-closing markets as collateral, all as borrow)
    const activeMarkets = markets.filter((m) => !m.isClosing && m.supplyUsd > 0);
    const borrowableMarkets = markets.filter((m) => !m.isClosing && m.borrowUsd > 0);

    const pairs = [];
    for (const collateral of activeMarkets) {
      for (const loan of borrowableMarkets) {
        if (collateral.marketId === loan.marketId) continue;

        pairs.push({
          protocol: 'dolomite',
          chain,
          marketId: `${collateral.marketId}-${loan.marketId}`,
          collateral: {
            address: collateral.token.address,
            symbol: collateral.token.symbol,
            decimals: collateral.token.decimals,
          },
          loan: {
            address: loan.token.address,
            symbol: loan.token.symbol,
            decimals: loan.token.decimals,
          },
          ltv: collateral.ltv,
          liquidationThreshold: collateral.liquidationThreshold,
          totalSupplyUsd: collateral.supplyUsd,
          totalBorrowUsd: loan.borrowUsd,
          utilization: loan.utilization,
          borrowApr: loan.borrowApr,
          supplyApr: collateral.supplyApr,
          poolType: 'shared',
          isActive: true,
          isFrozen: false,
          borrowingEnabled: true,
          raw: {
            collateralMarketId: collateral.marketId,
            loanMarketId: loan.marketId,
            collateralPriceUsd: collateral.priceUsd,
            loanPriceUsd: loan.priceUsd,
            marginPremium: collateral.marginPremium,
          },
        });
      }
    }

    console.log(`[DolomiteAdapter] Generated ${pairs.length} pair combinations (${activeMarkets.length} collateral × ${borrowableMarkets.length} borrow)`);

    return pairs;
  }
}
