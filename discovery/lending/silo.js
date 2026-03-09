/**
 * Silo Finance V1 lending adapter for pair discovery.
 *
 * Discovers all isolated two-asset lending pools ("Silos") on a chain by:
 *   1. Querying NewSilo events from SiloRepository to enumerate all silos
 *   2. Calling getAssets() on each silo to get the 2 assets (bridge + unique)
 *   3. Batch-reading market data via SiloLens (deposits, borrows, APYs, utilization)
 *   4. Batch-reading LTV / liquidation thresholds from SiloRepository
 *   5. Fetching ERC20 metadata (symbol, decimals) for each unique token
 *
 * Each Silo contains exactly 2 assets: a "bridge token" (e.g., ETH, USDC) and
 * a unique token. Borrowing is bidirectional within a Silo, so each Silo
 * produces 2 lending markets (A collateral / B debt and B collateral / A debt).
 *
 * poolType: 'isolated' (risk-isolated like Morpho, not shared like Aave)
 */

import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { ILendingAdapter } from './ILendingAdapter.js';

// ─── Contract Addresses ─────────────────────────────────────

const SILO_CONTRACTS = {
  mainnet: {
    // Current (non-legacy) deployment
    siloRepository: '0xbACBBefda6fD1FbF5a2d6A79916F4B6124eD2D49',
    siloLens: '0x331243a425F7EE2468f0FddCe5cD83f58733Cc1C',
    // Legacy deployment
    legacySiloRepository: '0xd998C35B7900b344bbBe6555cc11576942Cf309d',
    legacySiloLens: '0x0e466FC22386997daC23D1f89A43ecb2CB1e76E9',
    // Llama deployment
    llamaSiloRepository: '0xbcd67f35c7a2f212db0ad7f68fc773b5ac15377c',
    llamaSiloLens: '0x32a4Bcd8DEa5E18a12a50584682f8E4B77fFF2DF',
  },
  arbitrum: {
    siloRepository: '0x8658047e48CC09161f4152c79155Dac1d710Ff0a',
    siloLens: '0xBDb843c7a7e48Dc543424474d7Aa63b61B5D9536',
  },
  base: {
    siloRepository: '0xa42001D6d2237d2c74108FE360403C4b796B7170',
    siloLens: '0x196D312fd81412B6443620Ca81B41103b4E123FD',
  },
  optimism: {
    siloRepository: '0xD2767dAdED5910bbc205811FdbD2eEFd460AcBe9',
    siloLens: '0xd3De080436b9d38DC315944c16d89C050C414Fed',
  },
};

// ─── Minimal ABIs ───────────────────────────────────────────

const SILO_REPOSITORY_ABI = [
  'function getSilo(address _asset) view returns (address)',
  'function isSilo(address _silo) view returns (bool)',
  'function getMaximumLTV(address _silo, address _asset) view returns (uint256)',
  'function getLiquidationThreshold(address _silo, address _asset) view returns (uint256)',
  'event NewSilo(address indexed silo, address indexed asset, uint128 version)',
];

const SILO_ABI = [
  'function getAssets() view returns (address[])',
  'function siloAsset() view returns (address)',
];

const SILO_LENS_ABI = [
  'function totalDepositsWithInterest(address _silo, address _asset) view returns (uint256)',
  'function totalBorrowAmountWithInterest(address _silo, address _asset) view returns (uint256)',
  'function depositAPY(address _silo, address _asset) view returns (uint256)',
  'function borrowAPY(address _silo, address _asset) view returns (uint256)',
  'function liquidity(address _silo, address _asset) view returns (uint256)',
];

const ERC20_ABI = [
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
];

// Silo APY values are returned with 18 decimals (1e18 = 100%)
const APY_DECIMALS = 1e18;

// LTV / liquidation threshold are returned with 18 decimals (1e18 = 100%)
const LTV_DECIMALS = 1e18;

// Maximum silos to process per deployment (safety valve for huge deployments)
const MAX_SILOS = 500;

// Multicall batch size to avoid oversized RPC calls
const MULTICALL_BATCH_SIZE = 200;

// ─── Adapter ────────────────────────────────────────────────

export class SiloLendingAdapter extends ILendingAdapter {
  get name() { return 'silo'; }

  get supportedChains() {
    return Object.keys(SILO_CONTRACTS);
  }

  async discoverMarkets(chain, provider) {
    const config = SILO_CONTRACTS[chain];
    if (!config) {
      console.warn(`[SiloAdapter] No contracts configured for chain "${chain}"`);
      return [];
    }

    console.log(`[SiloAdapter] Scanning Silo V1 on ${chain}`);

    // Mainnet has multiple deployments (current, legacy, llama). Discover from all.
    const deployments = this._getDeployments(config);
    const allMarkets = [];

    for (const deployment of deployments) {
      try {
        const markets = await this._discoverDeployment(chain, deployment, provider);
        allMarkets.push(...markets);
      } catch (err) {
        console.error(`[SiloAdapter] Failed on ${chain} deployment ${deployment.label}: ${err.message}`);
      }
    }

    console.log(`[SiloAdapter] Total: ${allMarkets.length} markets across ${deployments.length} deployment(s) on ${chain}`);
    return allMarkets;
  }

  /**
   * Extract deployment configs (mainnet has legacy + current + llama).
   * @param {Object} config - Chain contract config
   * @returns {Array<{label: string, siloRepository: string, siloLens: string}>}
   */
  _getDeployments(config) {
    const deployments = [];

    if (config.siloRepository && config.siloLens) {
      deployments.push({
        label: 'current',
        siloRepository: config.siloRepository,
        siloLens: config.siloLens,
      });
    }

    if (config.legacySiloRepository && config.legacySiloLens) {
      deployments.push({
        label: 'legacy',
        siloRepository: config.legacySiloRepository,
        siloLens: config.legacySiloLens,
      });
    }

    if (config.llamaSiloRepository && config.llamaSiloLens) {
      deployments.push({
        label: 'llama',
        siloRepository: config.llamaSiloRepository,
        siloLens: config.llamaSiloLens,
      });
    }

    return deployments;
  }

  /**
   * Discover markets from a single SiloRepository + SiloLens deployment.
   */
  async _discoverDeployment(chain, deployment, provider) {
    const { label, siloRepository: repoAddr, siloLens: lensAddr } = deployment;
    const context = `SiloAdapter:${label}`;

    console.log(`[${context}] Repository: ${repoAddr}, Lens: ${lensAddr}`);

    // Step 1: Enumerate all silos via NewSilo events from SiloRepository
    const siloAddresses = await this._enumerateSilos(repoAddr, provider, context);
    if (siloAddresses.length === 0) {
      console.log(`[${context}] No silos found`);
      return [];
    }

    console.log(`[${context}] Found ${siloAddresses.length} silos`);

    // Step 2: Get assets for each silo via multicall
    const siloAssets = await this._fetchSiloAssets(siloAddresses, provider, context);
    const validSilos = siloAssets.filter((s) => s.assets.length >= 2);
    console.log(`[${context}] ${validSilos.length} silos with 2+ assets`);

    if (validSilos.length === 0) return [];

    // Step 3: Collect unique token addresses and fetch ERC20 metadata
    const uniqueTokens = new Set();
    for (const silo of validSilos) {
      for (const asset of silo.assets) {
        uniqueTokens.add(asset);
      }
    }
    const tokenMeta = await this._fetchTokenMetadata([...uniqueTokens], provider, context);

    // Step 4: Batch-fetch market data from SiloLens and SiloRepository
    const markets = await this._fetchMarketData(
      chain, validSilos, tokenMeta, repoAddr, lensAddr, provider, context, label
    );

    return markets;
  }

  /**
   * Enumerate all silo addresses by querying NewSilo events from the repository.
   */
  async _enumerateSilos(repoAddr, provider, context) {
    const repo = new ethers.Contract(repoAddr, SILO_REPOSITORY_ABI, provider);

    try {
      // Query all NewSilo events from contract deployment to latest block
      const filter = repo.filters.NewSilo();
      const events = await repo.queryFilter(filter, 0, 'latest');

      const siloAddresses = [...new Set(events.map((e) => e.args.silo))];

      if (siloAddresses.length > MAX_SILOS) {
        console.warn(`[${context}] Capping silos from ${siloAddresses.length} to ${MAX_SILOS}`);
        return siloAddresses.slice(0, MAX_SILOS);
      }

      return siloAddresses;
    } catch (err) {
      // Fallback: some RPC providers limit log range. Try last 500k blocks.
      console.warn(`[${context}] Full event scan failed (${err.message}), trying last 500k blocks`);
      try {
        const currentBlock = await provider.getBlockNumber();
        const fromBlock = Math.max(0, currentBlock - 500_000);
        const filter = repo.filters.NewSilo();
        const events = await repo.queryFilter(filter, fromBlock, 'latest');
        const siloAddresses = [...new Set(events.map((e) => e.args.silo))];
        console.warn(`[${context}] Partial scan found ${siloAddresses.length} silos (may be incomplete)`);
        return siloAddresses.slice(0, MAX_SILOS);
      } catch (fallbackErr) {
        console.error(`[${context}] Event enumeration failed: ${fallbackErr.message}`);
        return [];
      }
    }
  }

  /**
   * Fetch the asset list for each silo via multicall.
   * @returns {Array<{siloAddress: string, assets: string[]}>}
   */
  async _fetchSiloAssets(siloAddresses, provider, context) {
    const calls = siloAddresses.map((addr) => ({
      name: `assets_${addr}`,
      target: addr,
      abi: SILO_ABI,
      method: 'getAssets',
      args: [],
    }));

    const results = [];

    // Batch multicalls to avoid oversized RPC calls
    for (let i = 0; i < calls.length; i += MULTICALL_BATCH_SIZE) {
      const batch = calls.slice(i, i + MULTICALL_BATCH_SIZE);
      const { values, failedNames } = await multicall(provider, batch, {
        context: `${context}:getAssets`,
        logErrors: false,
      });

      if (failedNames.length > 0) {
        console.warn(`[${context}] ${failedNames.length} getAssets() calls failed in batch`);
      }

      for (const addr of siloAddresses.slice(i, i + MULTICALL_BATCH_SIZE)) {
        const assets = values[`assets_${addr}`];
        results.push({
          siloAddress: addr,
          assets: assets ? [...assets] : [],
        });
      }
    }

    return results;
  }

  /**
   * Fetch ERC20 symbol and decimals for a list of token addresses.
   * @returns {Map<string, {symbol: string, decimals: number}>}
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

  /**
   * Fetch lending market data for all silo/asset pairs and build LendingMarket objects.
   */
  async _fetchMarketData(chain, silos, tokenMeta, repoAddr, lensAddr, provider, context, label) {
    // Build multicall list for SiloLens + SiloRepository reads
    const calls = [];

    for (const { siloAddress, assets } of silos) {
      for (const asset of assets) {
        const prefix = `${siloAddress}_${asset}`;

        // SiloLens calls
        calls.push({
          name: `deposits_${prefix}`,
          target: lensAddr,
          abi: SILO_LENS_ABI,
          method: 'totalDepositsWithInterest',
          args: [siloAddress, asset],
        });
        calls.push({
          name: `borrows_${prefix}`,
          target: lensAddr,
          abi: SILO_LENS_ABI,
          method: 'totalBorrowAmountWithInterest',
          args: [siloAddress, asset],
        });
        calls.push({
          name: `depositAPY_${prefix}`,
          target: lensAddr,
          abi: SILO_LENS_ABI,
          method: 'depositAPY',
          args: [siloAddress, asset],
        });
        calls.push({
          name: `borrowAPY_${prefix}`,
          target: lensAddr,
          abi: SILO_LENS_ABI,
          method: 'borrowAPY',
          args: [siloAddress, asset],
        });

        // SiloRepository calls for LTV and liquidation threshold
        calls.push({
          name: `ltv_${prefix}`,
          target: repoAddr,
          abi: SILO_REPOSITORY_ABI,
          method: 'getMaximumLTV',
          args: [siloAddress, asset],
        });
        calls.push({
          name: `liqThreshold_${prefix}`,
          target: repoAddr,
          abi: SILO_REPOSITORY_ABI,
          method: 'getLiquidationThreshold',
          args: [siloAddress, asset],
        });
      }
    }

    // Execute in batches
    const allValues = {};
    const totalFailed = [];

    for (let i = 0; i < calls.length; i += MULTICALL_BATCH_SIZE) {
      const batch = calls.slice(i, i + MULTICALL_BATCH_SIZE);
      const { values, failedNames } = await multicall(provider, batch, {
        context: `${context}:marketData`,
        logErrors: false,
      });
      Object.assign(allValues, values);
      totalFailed.push(...failedNames);
    }

    if (totalFailed.length > 0) {
      console.warn(`[${context}] ${totalFailed.length} market data calls failed`);
    }

    // Build LendingMarket objects — each silo produces 2 markets (A→B and B→A)
    const markets = [];

    for (const { siloAddress, assets } of silos) {
      if (assets.length < 2) continue;

      // Parse per-asset data
      const assetData = [];
      for (const asset of assets) {
        const meta = tokenMeta.get(asset);
        if (!meta) continue; // Skip tokens with missing metadata

        const prefix = `${siloAddress}_${asset}`;
        const deposits = allValues[`deposits_${prefix}`];
        const borrows = allValues[`borrows_${prefix}`];
        const depositApy = allValues[`depositAPY_${prefix}`];
        const borrowApy = allValues[`borrowAPY_${prefix}`];
        const ltv = allValues[`ltv_${prefix}`];
        const liqThreshold = allValues[`liqThreshold_${prefix}`];

        if (deposits == null && borrows == null) continue; // No data at all

        const decimals = meta.decimals;
        const totalDeposits = deposits != null
          ? Number(ethers.formatUnits(deposits, decimals))
          : 0;
        const totalBorrows = borrows != null
          ? Number(ethers.formatUnits(borrows, decimals))
          : 0;

        assetData.push({
          address: asset,
          symbol: meta.symbol,
          decimals,
          totalDeposits,
          totalBorrows,
          supplyApr: depositApy != null ? Number(depositApy) / APY_DECIMALS : null,
          borrowApr: borrowApy != null ? Number(borrowApy) / APY_DECIMALS : null,
          ltv: ltv != null ? Number(ltv) / LTV_DECIMALS : null,
          liquidationThreshold: liqThreshold != null ? Number(liqThreshold) / LTV_DECIMALS : null,
        });
      }

      if (assetData.length < 2) continue;

      // Generate bidirectional pairs: for each pair of assets in the silo,
      // create collateral(A)/debt(B) and collateral(B)/debt(A) markets
      for (let i = 0; i < assetData.length; i++) {
        for (let j = 0; j < assetData.length; j++) {
          if (i === j) continue;

          const collateral = assetData[i];
          const loan = assetData[j];

          // Use collateral's LTV (how much you can borrow against it)
          const ltv = collateral.ltv;
          const liquidationThreshold = collateral.liquidationThreshold;

          // Skip if collateral has zero LTV (can't be used as collateral)
          if (ltv != null && ltv <= 0) continue;

          // Utilization is based on the loan side
          const utilization = loan.totalDeposits > 0
            ? loan.totalBorrows / loan.totalDeposits
            : 0;

          const marketId = `silo-v1-${label}-${siloAddress.slice(0, 10)}`;

          markets.push({
            protocol: 'silo',
            chain,
            marketId,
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
            ltv: ltv ?? null,
            liquidationThreshold: liquidationThreshold ?? null,
            // TODO: totalSupplyUsd and totalBorrowUsd require a price oracle.
            // Silo V1 uses its own price provider infrastructure; for now we report
            // token-denominated values in raw and leave USD fields as null.
            // Downstream correlation/ranking can use DeFiLlama or Chainlink for prices.
            totalSupplyUsd: null,
            totalBorrowUsd: null,
            utilization: Math.min(utilization, 1),
            borrowApr: loan.borrowApr,
            supplyApr: collateral.supplyApr,
            poolType: 'isolated',
            isActive: true,  // If the silo exists and returns data, it's active
            isFrozen: false, // Silo V1 doesn't have a per-silo freeze flag exposed via Lens
            borrowingEnabled: true,
            raw: {
              siloAddress,
              deploymentLabel: label,
              collateralTotalDeposits: collateral.totalDeposits,
              collateralTotalBorrows: collateral.totalBorrows,
              loanTotalDeposits: loan.totalDeposits,
              loanTotalBorrows: loan.totalBorrows,
              loanAvailableLiquidity: loan.totalDeposits - loan.totalBorrows,
            },
          });
        }
      }
    }

    console.log(`[${context}] Generated ${markets.length} pair combinations from ${silos.length} silos`);
    return markets;
  }
}
