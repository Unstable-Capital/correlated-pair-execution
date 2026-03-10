/**
 * Euler V2 lending adapter for pair discovery.
 *
 * Discovers all verified Euler V2 vaults (EVaults) on Ethereum mainnet by:
 *   1. Querying the EulerUngovernedNzxPerspective for verified vault addresses
 *   2. Batch-reading vault config (asset, caps, LTV list) via multicall
 *   3. Reading per-collateral LTV parameters via LTVFull()
 *   4. Fetching APYs from the UtilsLens contract
 *   5. Reading ERC20 metadata for underlying tokens
 *
 * Each EVault is an ERC-4626 vault with one underlying (borrow) asset and
 * accepts specific collateral vaults. Each vault + collateral pair produces
 * one isolated lending market.
 *
 * poolType: 'isolated' (each vault has its own risk parameters)
 */

import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { ILendingAdapter } from './ILendingAdapter.js';

// ─── Contract Addresses (Ethereum Mainnet) ──────────────────

const EULER_CONTRACTS = {
  mainnet: {
    // evkFactoryPerspective — enumerates all EVK-deployed vaults
    perspective: '0xB30f23bc5F93F097B3A699f71B0b1718Fc82e182',
    // UtilsLens — off-chain APY computation
    utilsLens: '0x1B6E0b25Fef3131f5F461B000cC69d2611Af2D95',
    // VaultLens — off-chain vault info (used as fallback reference)
    vaultLens: '0xc3c45633E45041BF3BE841f89d2cb51E2F657403',
  },
};

// ─── Minimal ABIs (inline to avoid importing heavy ABI files) ─

const PERSPECTIVE_ABI = [
  'function verifiedArray() external view returns (address[])',
];

const EVAULT_ABI = [
  'function asset() external view returns (address)',
  'function name() external view returns (string)',
  'function symbol() external view returns (string)',
  'function decimals() external view returns (uint8)',
  'function totalBorrows() external view returns (uint256)',
  'function totalAssets() external view returns (uint256)',
  'function LTVList() external view returns (address[])',
  'function LTVFull(address collateral) external view returns (uint16 borrowLTV, uint16 liquidationLTV, uint16 initialLiquidationLTV, uint48 targetTimestamp, uint32 rampDuration)',
  'function caps() external view returns (uint16 supplyCap, uint16 borrowCap)',
  'function configFlags() external view returns (uint32)',
  'function interestRate() external view returns (uint256)',
  'function oracle() external view returns (address)',
  'function unitOfAccount() external view returns (address)',
  'function governorAdmin() external view returns (address)',
];

const UTILS_LENS_ABI = [
  'function getAPYs(address vault) external view returns (uint256 borrowAPY, uint256 supplyAPY)',
];

const ERC20_ABI = [
  'function symbol() external view returns (string)',
  'function decimals() external view returns (uint8)',
];

// LTV values are uint16 scaled by CONFIG_SCALE = 10000 (basis points)
const CONFIG_SCALE = 10000;

// APY values from UtilsLens are scaled by 1e27 (ray)
const RAY = 1e27;

// Maximum vaults to process (safety valve)
const MAX_VAULTS = 800;

// Multicall batch size to avoid oversized RPC calls
const MULTICALL_BATCH_SIZE = 150;

// ─── Adapter ────────────────────────────────────────────────

export class EulerLendingAdapter extends ILendingAdapter {
  get name() { return 'euler'; }

  get supportedChains() {
    return Object.keys(EULER_CONTRACTS);
  }

  async discoverMarkets(chain, provider) {
    const config = EULER_CONTRACTS[chain];
    if (!config) {
      console.warn(`[EulerAdapter] No contracts configured for chain "${chain}"`);
      return [];
    }

    console.log(`[EulerAdapter] Scanning Euler V2 on ${chain}`);

    try {
      return await this._discover(chain, config, provider);
    } catch (err) {
      console.error(`[EulerAdapter] Failed on ${chain}: ${err.message}`);
      return [];
    }
  }

  async _discover(chain, config, provider) {
    const context = 'EulerAdapter';

    // Step 1: Enumerate verified vaults from Perspective contract
    const perspective = new ethers.Contract(config.perspective, PERSPECTIVE_ABI, provider);
    let vaultAddresses;
    try {
      vaultAddresses = await perspective.verifiedArray();
    } catch (err) {
      console.error(`[${context}] Failed to call verifiedArray(): ${err.message}`);
      return [];
    }

    if (!vaultAddresses || vaultAddresses.length === 0) {
      console.log(`[${context}] No verified vaults found`);
      return [];
    }

    if (vaultAddresses.length > MAX_VAULTS) {
      console.warn(`[${context}] Capping vaults from ${vaultAddresses.length} to ${MAX_VAULTS}`);
      vaultAddresses = vaultAddresses.slice(0, MAX_VAULTS);
    }

    console.log(`[${context}] Found ${vaultAddresses.length} verified vaults`);

    // Step 2: Batch-read basic vault info via multicall
    const vaultInfoMap = await this._fetchVaultInfo(vaultAddresses, config, provider, context);

    // Step 3: Collect unique underlying asset addresses and fetch ERC20 metadata
    const underlyingAddresses = new Set();
    for (const info of vaultInfoMap.values()) {
      if (info.asset) underlyingAddresses.add(info.asset);
    }
    const tokenMeta = await this._fetchTokenMetadata([...underlyingAddresses], provider, context);

    // Step 4: For each vault, fetch LTV info for each collateral vault, then build markets
    const markets = await this._buildMarkets(chain, vaultInfoMap, tokenMeta, provider, context);

    console.log(`[${context}] Discovered ${markets.length} markets on ${chain}`);
    return markets;
  }

  /**
   * Batch-read vault configuration data for all vaults.
   * @returns {Map<string, Object>} vault address -> vault info
   */
  async _fetchVaultInfo(vaultAddresses, config, provider, context) {
    const calls = [];

    for (const vault of vaultAddresses) {
      calls.push(
        { name: `asset_${vault}`, target: vault, abi: EVAULT_ABI, method: 'asset', args: [] },
        { name: `name_${vault}`, target: vault, abi: EVAULT_ABI, method: 'name', args: [] },
        { name: `symbol_${vault}`, target: vault, abi: EVAULT_ABI, method: 'symbol', args: [] },
        { name: `decimals_${vault}`, target: vault, abi: EVAULT_ABI, method: 'decimals', args: [] },
        { name: `totalBorrows_${vault}`, target: vault, abi: EVAULT_ABI, method: 'totalBorrows', args: [] },
        { name: `totalAssets_${vault}`, target: vault, abi: EVAULT_ABI, method: 'totalAssets', args: [] },
        { name: `LTVList_${vault}`, target: vault, abi: EVAULT_ABI, method: 'LTVList', args: [] },
        { name: `caps_${vault}`, target: vault, abi: EVAULT_ABI, method: 'caps', args: [] },
        { name: `configFlags_${vault}`, target: vault, abi: EVAULT_ABI, method: 'configFlags', args: [] },
        { name: `apys_${vault}`, target: config.utilsLens, abi: UTILS_LENS_ABI, method: 'getAPYs', args: [vault] },
      );
    }

    // Execute in batches
    const allValues = {};
    for (let i = 0; i < calls.length; i += MULTICALL_BATCH_SIZE) {
      const batch = calls.slice(i, i + MULTICALL_BATCH_SIZE);
      const { values, failedNames } = await multicall(provider, batch, {
        context: `${context}:vaultInfo`,
        logErrors: false,
      });
      Object.assign(allValues, values);
      if (failedNames.length > 0) {
        console.warn(`[${context}] ${failedNames.length} vault info calls failed in batch`);
      }
    }

    // Parse into a map
    const vaultInfoMap = new Map();
    for (const vault of vaultAddresses) {
      const asset = allValues[`asset_${vault}`];
      if (!asset) continue; // Skip vaults where asset() failed

      const ltvList = allValues[`LTVList_${vault}`];
      const capsResult = allValues[`caps_${vault}`];
      const apysResult = allValues[`apys_${vault}`];

      vaultInfoMap.set(vault, {
        asset,
        vaultName: allValues[`name_${vault}`] ?? null,
        vaultSymbol: allValues[`symbol_${vault}`] ?? null,
        vaultDecimals: allValues[`decimals_${vault}`] != null ? Number(allValues[`decimals_${vault}`]) : 18,
        totalBorrows: allValues[`totalBorrows_${vault}`] ?? null,
        totalAssets: allValues[`totalAssets_${vault}`] ?? null,
        ltvList: ltvList ? [...ltvList] : [],
        supplyCap: capsResult ? Number(capsResult[0]) : 0,
        borrowCap: capsResult ? Number(capsResult[1]) : 0,
        configFlags: allValues[`configFlags_${vault}`] != null ? Number(allValues[`configFlags_${vault}`]) : 0,
        borrowAPY: apysResult ? apysResult[0] : null,
        supplyAPY: apysResult ? apysResult[1] : null,
      });
    }

    console.log(`[${context}] Parsed info for ${vaultInfoMap.size} vaults`);
    return vaultInfoMap;
  }

  /**
   * Fetch ERC20 symbol and decimals for underlying token addresses.
   * @returns {Map<string, {symbol: string, decimals: number}>}
   */
  async _fetchTokenMetadata(tokenAddresses, provider, context) {
    const calls = [];
    for (const addr of tokenAddresses) {
      calls.push(
        { name: `symbol_${addr}`, target: addr, abi: ERC20_ABI, method: 'symbol', args: [] },
        { name: `decimals_${addr}`, target: addr, abi: ERC20_ABI, method: 'decimals', args: [] },
      );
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
   * For each vault, fetch LTV parameters for each collateral vault and build
   * LendingMarket objects. Each (collateral vault, borrow vault) pair is one market.
   */
  async _buildMarkets(chain, vaultInfoMap, tokenMeta, provider, context) {
    // Step 1: Collect all (borrow vault, collateral vault) pairs needing LTVFull calls
    const ltvCalls = [];
    const pairKeys = []; // Parallel array to track which pair each call belongs to

    for (const [borrowVault, info] of vaultInfoMap) {
      for (const collateralVault of info.ltvList) {
        const key = `${borrowVault}_${collateralVault}`;
        ltvCalls.push({
          name: `ltv_${key}`,
          target: borrowVault,
          abi: EVAULT_ABI,
          method: 'LTVFull',
          args: [collateralVault],
        });
        pairKeys.push(key);
      }
    }

    console.log(`[${context}] Fetching LTV data for ${ltvCalls.length} collateral pairs`);

    // Execute LTV calls in batches
    const ltvValues = {};
    for (let i = 0; i < ltvCalls.length; i += MULTICALL_BATCH_SIZE) {
      const batch = ltvCalls.slice(i, i + MULTICALL_BATCH_SIZE);
      const { values, failedNames } = await multicall(provider, batch, {
        context: `${context}:LTVFull`,
        logErrors: false,
      });
      Object.assign(ltvValues, values);
      if (failedNames.length > 0) {
        console.warn(`[${context}] ${failedNames.length} LTVFull calls failed in batch`);
      }
    }

    // Step 2: Build market objects
    const markets = [];

    for (const [borrowVault, info] of vaultInfoMap) {
      const loanMeta = tokenMeta.get(info.asset);
      if (!loanMeta) continue; // Skip if we can't resolve the loan token

      const loanDecimals = loanMeta.decimals;

      // Compute total supply / borrow in token terms (no USD oracle available on-chain
      // without additional infrastructure; leave USD as null like Silo adapter)
      const totalAssetsRaw = info.totalAssets;
      const totalBorrowsRaw = info.totalBorrows;

      const totalSupplyTokens = totalAssetsRaw != null
        ? Number(ethers.formatUnits(totalAssetsRaw, loanDecimals))
        : null;
      const totalBorrowTokens = totalBorrowsRaw != null
        ? Number(ethers.formatUnits(totalBorrowsRaw, loanDecimals))
        : null;

      // APY from UtilsLens is in ray (1e27) units
      const borrowApr = info.borrowAPY != null
        ? Number(info.borrowAPY) / RAY
        : null;
      const supplyApr = info.supplyAPY != null
        ? Number(info.supplyAPY) / RAY
        : null;

      // Utilization
      const utilization = (totalSupplyTokens != null && totalSupplyTokens > 0 && totalBorrowTokens != null)
        ? Math.min(totalBorrowTokens / totalSupplyTokens, 1)
        : 0;

      // A vault with borrowCap == 0 means no cap is set (unlimited).
      // A vault with supplyCap == 0 means no cap is set (unlimited).
      // configFlags == 0 is the normal operating state.
      const isActive = true; // Verified vaults returned by Perspective are active
      const isFrozen = false; // Euler V2 doesn't have a global freeze; individual caps control this

      for (const collateralVault of info.ltvList) {
        const key = `${borrowVault}_${collateralVault}`;
        const ltvResult = ltvValues[`ltv_${key}`];

        if (!ltvResult) continue;

        const borrowLTV = Number(ltvResult[0]) / CONFIG_SCALE;  // borrowLTV as 0-1
        const liquidationLTV = Number(ltvResult[1]) / CONFIG_SCALE;

        // Skip collaterals with zero borrow LTV (disabled)
        if (borrowLTV <= 0) continue;

        // Resolve the collateral vault's underlying asset
        const collateralInfo = vaultInfoMap.get(collateralVault);
        let collateralAsset, collateralMeta;

        if (collateralInfo) {
          // Collateral vault is also a verified vault — use its underlying asset
          collateralAsset = collateralInfo.asset;
          collateralMeta = tokenMeta.get(collateralAsset);
        }

        if (!collateralMeta) {
          // Collateral vault not in our verified set or token metadata missing.
          // Try to fetch the collateral vault's asset() directly from the vault.
          // This is a non-verified vault acting as collateral — skip for now
          // since we can't reliably get its metadata without extra RPC calls.
          continue;
        }

        // Skip self-referencing markets (same underlying for collateral and loan)
        if (collateralAsset.toLowerCase() === info.asset.toLowerCase()) continue;

        const marketId = `euler-v2-${borrowVault.slice(0, 10)}-${collateralVault.slice(0, 10)}`;

        markets.push({
          protocol: 'euler',
          chain,
          marketId,
          collateral: {
            address: collateralAsset,
            symbol: collateralMeta.symbol,
            decimals: collateralMeta.decimals,
          },
          loan: {
            address: info.asset,
            symbol: loanMeta.symbol,
            decimals: loanDecimals,
          },
          ltv: borrowLTV,
          liquidationThreshold: liquidationLTV,
          // USD values require an external price feed — left null like Silo adapter.
          // Downstream correlation/ranking can use DeFiLlama or Chainlink for prices.
          totalSupplyUsd: null,
          totalBorrowUsd: null,
          utilization,
          borrowApr,
          supplyApr,
          poolType: 'isolated',
          isActive,
          isFrozen,
          borrowingEnabled: borrowLTV > 0,
          raw: {
            borrowVault,
            collateralVault,
            vaultName: info.vaultName,
            vaultSymbol: info.vaultSymbol,
            totalSupplyTokens,
            totalBorrowTokens,
            availableLiquidity: (totalSupplyTokens != null && totalBorrowTokens != null)
              ? totalSupplyTokens - totalBorrowTokens
              : null,
            borrowLTV,
            liquidationLTV,
            supplyCap: info.supplyCap,
            borrowCap: info.borrowCap,
          },
        });
      }
    }

    return markets;
  }
}
