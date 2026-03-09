/**
 * Fira (UZR) lending adapter — fixed-rate maturity-based lending.
 *
 * Fira's UZR Lending Market is deployed on Morpho Blue's singleton contract.
 * It uses a single market: bUSD0 collateral → USD0 loan.
 * The market is not in Morpho's whitelisted API, so we query on-chain directly.
 *
 * Architecture:
 *   - Morpho Blue singleton at 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb
 *   - Market ID: 0xa597b5a36f6cc0ede718ba58b2e23f5c747da810bf8e299022d88123ab03340e
 *   - bUSD0 (collateral): 0x35D8949372D46B7a3D5A56006AE77B215fc69bC0
 *   - USD0 (loan): from idToMarketParams
 *   - Fixed Rate IRM: 0xdfCF197B0B65066183b04B88d50ACDC0C4b01385
 *   - Oracle: 0x30Da78355FcEA04D1fa34AF3c318BE203C6F2145
 */

import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { ILendingAdapter } from './ILendingAdapter.js';

// Fira deploys its own Morpho Blue instance (not the canonical one)
const FIRA_MORPHO = '0xa428723eE8ffD87088C36121d72100B43F11fb6A';

const FIRA_MARKET_ID = '0xa597b5a36f6cc0ede718ba58b2e23f5c747da810bf8e299022d88123ab03340e';

const MORPHO_ABI = [
  'function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)',
  'function idToMarketParams(bytes32 id) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)',
];

const ERC20_ABI = [
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
];

const ORACLE_ABI = [
  'function price() view returns (uint256)',
];

export class FiraAdapter extends ILendingAdapter {
  get name() { return 'fira'; }
  get supportedChains() { return ['mainnet']; }

  async discoverMarkets(chain, provider) {
    if (chain !== 'mainnet') return [];

    console.log(`[FiraAdapter] Querying Fira UZR market on ${chain}`);

    // Step 1: Fetch market params and state
    const calls = [
      { name: 'params', target: FIRA_MORPHO, abi: MORPHO_ABI, method: 'idToMarketParams', args: [FIRA_MARKET_ID] },
      { name: 'state', target: FIRA_MORPHO, abi: MORPHO_ABI, method: 'market', args: [FIRA_MARKET_ID] },
    ];

    const { values } = await multicall(provider, calls, {
      allowFailure: false,
      context: 'Fira-Market',
    });

    const params = values.params;
    const state = values.state;

    if (!params || !state) {
      console.warn('[FiraAdapter] Failed to fetch market data');
      return [];
    }

    const loanToken = params.loanToken;
    const collateralToken = params.collateralToken;
    const oracle = params.oracle;
    const lltv = Number(params.lltv) / 1e18;

    console.log(`[FiraAdapter] LLTV: ${(lltv * 100).toFixed(1)}%, oracle: ${oracle}`);

    // Step 2: Fetch token metadata and oracle price
    const metaCalls = [
      { name: 'loanSym', target: loanToken, abi: ERC20_ABI, method: 'symbol', args: [] },
      { name: 'loanDec', target: loanToken, abi: ERC20_ABI, method: 'decimals', args: [] },
      { name: 'collSym', target: collateralToken, abi: ERC20_ABI, method: 'symbol', args: [] },
      { name: 'collDec', target: collateralToken, abi: ERC20_ABI, method: 'decimals', args: [] },
      { name: 'oraclePrice', target: oracle, abi: ORACLE_ABI, method: 'price', args: [] },
    ];

    const { values: meta } = await multicall(provider, metaCalls, {
      allowFailure: true,
      context: 'Fira-Meta',
    });

    const loanSymbol = meta.loanSym ?? 'USD0';
    const loanDecimals = meta.loanDec != null ? Number(meta.loanDec) : 18;
    const collSymbol = meta.collSym ?? 'bUSD0';
    const collDecimals = meta.collDec != null ? Number(meta.collDec) : 18;

    // Morpho oracle price: scaled by 10^(36 + loanDecimals - collDecimals)
    // For same-decimal stablecoins this is 10^36
    const pricePrecision = 36 + loanDecimals - collDecimals;
    const oraclePrice = meta.oraclePrice ? Number(meta.oraclePrice) / (10 ** pricePrecision) : 1;

    // Both are USD stablecoins, assume ~$1
    const loanPriceUsd = 1;
    const collPriceUsd = oraclePrice * loanPriceUsd;

    const totalSupplyAssets = BigInt(state.totalSupplyAssets);
    const totalBorrowAssets = BigInt(state.totalBorrowAssets);

    const supplyUsd = Number(ethers.formatUnits(totalSupplyAssets, loanDecimals)) * loanPriceUsd;
    const borrowUsd = Number(ethers.formatUnits(totalBorrowAssets, loanDecimals)) * loanPriceUsd;
    const utilization = supplyUsd > 0 ? borrowUsd / supplyUsd : 0;

    console.log(`[FiraAdapter] Supply: $${supplyUsd.toFixed(0)}, Borrow: $${borrowUsd.toFixed(0)}, Util: ${(utilization * 100).toFixed(1)}%`);

    const market = {
      protocol: 'fira',
      chain,
      marketId: FIRA_MARKET_ID,
      collateral: {
        address: collateralToken,
        symbol: collSymbol,
        decimals: collDecimals,
      },
      loan: {
        address: loanToken,
        symbol: loanSymbol,
        decimals: loanDecimals,
      },
      ltv: lltv,
      liquidationThreshold: lltv,
      totalSupplyUsd: supplyUsd,
      totalBorrowUsd: borrowUsd,
      utilization,
      borrowApr: 0, // Fixed rate — 0% (UZR = Usual Zero Rate)
      supplyApr: 0,
      poolType: 'isolated',
      isActive: true,
      isFrozen: false,
      borrowingEnabled: true,
      raw: {
        morphoBlue: FIRA_MORPHO,
        oracleAddress: oracle,
        irmAddress: params.irm,
        oraclePrice,
        totalSupplyAssets: totalSupplyAssets.toString(),
        totalBorrowAssets: totalBorrowAssets.toString(),
        totalSupplyShares: state.totalSupplyShares.toString(),
        totalBorrowShares: state.totalBorrowShares.toString(),
        fee: state.fee.toString(),
        lastUpdate: state.lastUpdate.toString(),
      },
    };

    console.log(`[FiraAdapter] Discovered 1 market: ${collSymbol}/${loanSymbol} (LTV: ${(lltv * 100).toFixed(1)}%)`);

    return [market];
  }
}
