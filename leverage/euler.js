/**
 * Euler V2 lending/earning provider factory.
 *
 * Discovers Euler V2 eVaults on Ethereum mainnet and creates
 * EulerLendingProvider / EulerEarningProvider instances for each
 * relevant (borrowVault, collateralVault) pair or supply vault.
 *
 * Euler V2 is mainnet-only currently.
 */

import { ethers } from "ethers";
import { multicall } from "../services/multicall.js";
import { calculateTargetLtv } from "./utils.js";
import { createProviderId } from "./providers/base.js";
import { EulerLendingProvider } from "./providers/eulerProvider.js";
import { EulerEarningProvider } from "./providers/eulerEarningProvider.js";
import { isBlacklisted, MIN_TVL_USD } from "../config/blacklist.js";
import { fetchTokenUsdPrices } from "./providers/chainlinkPriceHelper.js";

// ─── Contract Addresses (Ethereum Mainnet) ──────────────────

const EULER_CONTRACTS = {
  mainnet: {
    perspective: '0xC0121817FF224a018840e4D15a864747d36e6Eb2', // GovernedPerspective (governance-whitelisted vaults)
    utilsLens: '0x1B6E0b25Fef3131f5F461B000cC69d2611Af2D95',
  },
};

// ─── ABIs ────────────────────────────────────────────────────

const PERSPECTIVE_ABI = [
  'function verifiedArray() external view returns (address[])',
];

const EVAULT_ABI = [
  'function asset() external view returns (address)',
  'function totalAssets() external view returns (uint256)',
  'function totalBorrows() external view returns (uint256)',
  'function LTVList() external view returns (address[])',
  'function LTVFull(address collateral) external view returns (uint16 borrowLTV, uint16 liquidationLTV, uint16 initialLiquidationLTV, uint48 targetTimestamp, uint32 rampDuration)',
  'function oracle() external view returns (address)',
  'function unitOfAccount() external view returns (address)',
  'function decimals() external view returns (uint8)',
  'function configFlags() external view returns (uint32)',
];

const ERC20_ABI = [
  'function symbol() external view returns (string)',
  'function decimals() external view returns (uint8)',
];

// LTV values are uint16 scaled by 10000 (basis points)
const CONFIG_SCALE = 10000;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

// Maximum vaults to process (safety valve)
const MAX_VAULTS = 800;

// Multicall batch size to avoid oversized RPC calls
const MULTICALL_BATCH_SIZE = 150;

// ─── Factory Functions ───────────────────────────────────────

/**
 * Create Euler V2 lending providers for a token pair.
 *
 * Flow:
 * 1. Query perspective.verifiedArray() -> all verified eVault addresses
 * 2. Batch multicall: for each vault get asset(), LTVList(), totalAssets(), totalBorrows()
 * 3. Filter vaults where underlying matches token0 or token1
 * 4. For matched borrow vaults: check LTVList() for collateral vaults whose underlying matches the OTHER token
 * 5. For each valid (borrowVault, collateralVault) pair: query LTVFull(collateralVault) for LTV
 * 6. Calculate target/trading LTV with safety margin
 * 7. Create EulerLendingProvider instances
 *
 * @param {Object} params
 * @param {string} params.chain - Chain name (must be 'mainnet')
 * @param {Object} params.tokenService - Token service for addresses/decimals
 * @param {Object} [params.signingWallet] - Ethers signer (for future write operations)
 * @param {number} params.safetyMarginPercent - Safety margin for LTV (e.g., 5 means 5% below max)
 * @param {number} params.targetNumTrades - Number of leveraging trades for target LTV calculation
 * @returns {Promise<EulerLendingProvider[]>}
 */
export async function createEulerLendingProviders({
  chain,
  tokenService,
  signingWallet,
  safetyMarginPercent,
  targetNumTrades,
}) {
  const config = EULER_CONTRACTS[chain];
  if (!config) {
    console.log(`[Euler] No contracts configured for chain "${chain}", skipping Euler lending providers`);
    return [];
  }

  const provider = tokenService.getContract('token0').runner?.provider
    ?? tokenService.getContract('token0').runner;

  if (!provider) {
    throw new Error('[Euler] Cannot get provider from tokenService');
  }

  const token0Address = tokenService.getAddress('token0').toLowerCase();
  const token1Address = tokenService.getAddress('token1').toLowerCase();
  const token0Decimals = tokenService.getDecimals('token0');
  const token1Decimals = tokenService.getDecimals('token1');

  const decimals = {
    token0: token0Decimals,
    token1: token1Decimals,
  };

  try {
    // Step 1: Get verified vault addresses
    const vaultAddresses = await _fetchVerifiedVaults(config, provider);
    if (vaultAddresses.length === 0) return [];

    // Step 2: Batch-read vault info
    const vaultInfoMap = await _fetchVaultInfo(vaultAddresses, provider);

    // Step 3: Build a map from underlying asset -> vault addresses for quick lookup
    const assetToVaults = new Map();
    for (const [vaultAddr, info] of vaultInfoMap) {
      const assetLower = info.asset.toLowerCase();
      if (!assetToVaults.has(assetLower)) {
        assetToVaults.set(assetLower, []);
      }
      assetToVaults.get(assetLower).push(vaultAddr);
    }

    // Step 4: Find valid (borrowVault, collateralVault) pairs
    // A valid pair: borrowVault's underlying is one of our tokens,
    // and a collateral vault in its LTVList has underlying = the OTHER token
    const pairs = [];

    for (const [borrowVault, info] of vaultInfoMap) {
      const borrowAsset = info.asset.toLowerCase();

      // Determine which token slot this borrow vault's underlying matches
      let borrowTokenSlot = null;
      if (borrowAsset === token0Address) borrowTokenSlot = 'token0';
      else if (borrowAsset === token1Address) borrowTokenSlot = 'token1';
      else continue; // Not one of our tokens

      const collateralTokenSlot = borrowTokenSlot === 'token0' ? 'token1' : 'token0';
      const collateralAssetTarget = collateralTokenSlot === 'token0' ? token0Address : token1Address;

      // Check each collateral vault in LTVList
      for (const collateralVault of info.ltvList) {
        const collInfo = vaultInfoMap.get(collateralVault);
        if (!collInfo) continue; // Collateral vault not in verified set

        if (collInfo.asset.toLowerCase() !== collateralAssetTarget) continue;

        pairs.push({
          borrowVault,
          collateralVault,
          borrowAsset,
          collateralAsset: collInfo.asset,
          borrowTokenSlot,
          collateralTokenSlot,
          borrowInfo: info,
          collateralInfo: collInfo,
        });
      }
    }

    if (pairs.length === 0) {
      console.log(`[Euler] No matching borrow/collateral vault pairs found for ${token0Address}/${token1Address}`);
      return [];
    }

    // Fetch Chainlink USD prices for TVL filtering (shared across all vaults)
    const tokenUsdPrices = await fetchTokenUsdPrices('euler-init', chain, token0Address, token1Address, provider);

    // Step 5: Fetch LTV data for all pairs
    const ltvCalls = pairs.map((pair) => ({
      name: `ltv_${pair.borrowVault}_${pair.collateralVault}`,
      target: pair.borrowVault,
      abi: EVAULT_ABI,
      method: 'LTVFull',
      args: [pair.collateralVault],
    }));

    const ltvValues = {};
    for (let i = 0; i < ltvCalls.length; i += MULTICALL_BATCH_SIZE) {
      const batch = ltvCalls.slice(i, i + MULTICALL_BATCH_SIZE);
      const { values } = await multicall(provider, batch, {
        context: 'Euler:LTVFull',
        logErrors: false,
      });
      Object.assign(ltvValues, values);
    }

    // Fetch underlying token metadata for symbols
    const uniqueAssets = new Set();
    for (const pair of pairs) {
      uniqueAssets.add(pair.borrowAsset);
      uniqueAssets.add(pair.collateralAsset);
    }
    const tokenMeta = await _fetchTokenMetadata([...uniqueAssets], provider);

    // Step 6: Fetch oracle addresses for borrow vaults
    const oracleCalls = [];
    const borrowVaultsWithOracle = new Set();
    for (const pair of pairs) {
      if (!borrowVaultsWithOracle.has(pair.borrowVault)) {
        borrowVaultsWithOracle.add(pair.borrowVault);
        oracleCalls.push(
          {
            name: `oracle_${pair.borrowVault}`,
            target: pair.borrowVault,
            abi: EVAULT_ABI,
            method: 'oracle',
            args: [],
          },
          {
            name: `unitOfAccount_${pair.borrowVault}`,
            target: pair.borrowVault,
            abi: EVAULT_ABI,
            method: 'unitOfAccount',
            args: [],
          },
        );
      }
    }

    const oracleValues = {};
    for (let i = 0; i < oracleCalls.length; i += MULTICALL_BATCH_SIZE) {
      const batch = oracleCalls.slice(i, i + MULTICALL_BATCH_SIZE);
      const { values } = await multicall(provider, batch, {
        context: 'Euler:oracle',
        logErrors: false,
      });
      Object.assign(oracleValues, values);
    }

    // Step 7: Create provider instances
    const providers = [];

    for (const pair of pairs) {
      if (isBlacklisted('euler', pair.borrowVault)) {
        console.log(`[Euler] Skipping blacklisted vault ${pair.borrowVault}`);
        continue;
      }
      if (pair.borrowInfo.configFlags == null || pair.borrowInfo.configFlags !== 0) {
        if (pair.borrowInfo.configFlags != null) console.log(`[Euler] Skipping vault ${pair.borrowVault} — configFlags=${pair.borrowInfo.configFlags}`);
        continue;
      }
      if (pair.collateralInfo.configFlags == null || pair.collateralInfo.configFlags !== 0) {
        if (pair.collateralInfo.configFlags != null) console.log(`[Euler] Skipping collateral vault ${pair.collateralVault} — configFlags=${pair.collateralInfo.configFlags}`);
        continue;
      }
      const borrowTotalAssets = BigInt(pair.borrowInfo.totalAssets ?? 0);
      if (borrowTotalAssets === 0n) {
        continue;
      }

      const ltvKey = `ltv_${pair.borrowVault}_${pair.collateralVault}`;
      const ltvResult = ltvValues[ltvKey];
      if (!ltvResult) continue;

      const borrowLTV = Number(ltvResult[0]) / CONFIG_SCALE;
      if (borrowLTV <= 0) continue;

      const tradingLtv = borrowLTV * (1 - safetyMarginPercent / 100);
      const targetLtv = calculateTargetLtv(tradingLtv, targetNumTrades);

      if (!Number.isFinite(tradingLtv) || !Number.isFinite(targetLtv)) {
        console.warn(`[Euler] Invalid LTV calculation for pair ${pair.borrowVault}/${pair.collateralVault}: tradingLtv=${tradingLtv}, targetLtv=${targetLtv}`);
        continue;
      }

      const borrowMeta = tokenMeta.get(pair.borrowAsset.toLowerCase());
      const collMeta = tokenMeta.get(pair.collateralAsset.toLowerCase());
      const borrowDecimals = borrowMeta?.decimals ?? 18;

      const loanUsdPrice = tokenUsdPrices[pair.borrowAsset.toLowerCase()] ?? 0;
      if (loanUsdPrice > 0) {
        const totalAssetsUsd = Number(ethers.formatUnits(borrowTotalAssets, borrowDecimals)) * loanUsdPrice;
        if (totalAssetsUsd < MIN_TVL_USD) {
          continue;
        }
      }

      const collateralSlot = pair.collateralTokenSlot;
      const id = createProviderId("euler", [
        chain,
        pair.borrowVault,
        pair.collateralVault,
      ]);

      const borrowSymbol = borrowMeta?.symbol ?? 'UNKNOWN';
      const collateralSymbol = collMeta?.symbol ?? 'UNKNOWN';
      const collateralDecimals = collMeta?.decimals ?? 18;

      // Oracle address and unitOfAccount from borrow vault
      const oracleAddress = oracleValues[`oracle_${pair.borrowVault}`] ?? null;
      const unitOfAccount = oracleValues[`unitOfAccount_${pair.borrowVault}`] ?? null;
      const effectiveOracle = (oracleAddress && oracleAddress !== ZERO_ADDRESS) ? oracleAddress : null;

      const eulerProvider = new EulerLendingProvider({
        id,
        chain,
        borrowVaultAddress: pair.borrowVault,
        collateralVaultAddress: pair.collateralVault,
        borrowVaultContract: null, // No signer needed for read-only
        collateralSlot,
        collateralTokenAddress: pair.collateralAsset,
        borrowTokenAddress: pair.borrowAsset,
        borrowSymbol,
        collateralSymbol,
        borrowDecimals,
        collateralDecimals,
        tradingLtv,
        targetLtv,
        decimals,
        oracleAddress: effectiveOracle,
        unitOfAccount,
        tokenData: { lltv: borrowLTV },
        marketMetrics: {
          totalAssets: borrowTotalAssets,
          totalBorrows: BigInt(pair.borrowInfo.totalBorrows ?? 0),
          loanDecimals: borrowDecimals,
        },
      });

      providers.push(eulerProvider);
      console.log(
        `[Euler] Added lending provider: ${collateralSymbol} collateral -> borrow ${borrowSymbol} (LTV: ${(borrowLTV * 100).toFixed(1)}%, target: ${(targetLtv * 100).toFixed(1)}%)`
      );
    }

    console.log(`[Euler] Created ${providers.length} lending providers on ${chain}`);
    return providers;
  } catch (err) {
    console.error(`[Euler] Failed to create lending providers on ${chain}: ${err.message}`);
    throw err;
  }
}

/**
 * Create Euler V2 earning providers for a token pair.
 *
 * Discovers eVaults whose underlying matches token0 or token1
 * and creates EulerEarningProvider instances for supply.
 *
 * @param {Object} params
 * @param {string} params.chain - Chain name (must be 'mainnet')
 * @param {Object} params.tokenService - Token service for addresses/decimals
 * @returns {Promise<EulerEarningProvider[]>}
 */
export async function createEulerEarningProviders({ chain, tokenService }) {
  const config = EULER_CONTRACTS[chain];
  if (!config) {
    console.log(`[Euler] No contracts configured for chain "${chain}", skipping Euler earning providers`);
    return [];
  }

  const provider = tokenService.getContract('token0').runner?.provider
    ?? tokenService.getContract('token0').runner;

  if (!provider) {
    throw new Error('[Euler] Cannot get provider from tokenService');
  }

  const token0Address = tokenService.getAddress('token0').toLowerCase();
  const token1Address = tokenService.getAddress('token1').toLowerCase();
  const token0Decimals = tokenService.getDecimals('token0');
  const token1Decimals = tokenService.getDecimals('token1');

  try {
    // Step 1: Get verified vault addresses
    const vaultAddresses = await _fetchVerifiedVaults(config, provider);
    if (vaultAddresses.length === 0) return [];

    // Step 2: Batch-read vault info
    const vaultInfoMap = await _fetchVaultInfo(vaultAddresses, provider);

    // Step 3: Filter to vaults where underlying matches token0 or token1
    const providers = [];

    // Fetch vault share decimals for matched vaults
    const matchedVaults = [];
    for (const [vaultAddr, info] of vaultInfoMap) {
      const assetLower = info.asset.toLowerCase();
      if (assetLower === token0Address || assetLower === token1Address) {
        matchedVaults.push({ vaultAddr, info, assetLower });
      }
    }

    if (matchedVaults.length === 0) {
      console.log(`[Euler] No earning vaults found for ${token0Address}/${token1Address}`);
      return [];
    }

    const tokenUsdPrices = await fetchTokenUsdPrices('euler-init', chain, token0Address, token1Address, provider);

    // Fetch share decimals for matched vaults
    const decimalsCalls = matchedVaults.map(({ vaultAddr }) => ({
      name: `decimals_${vaultAddr}`,
      target: vaultAddr,
      abi: EVAULT_ABI,
      method: 'decimals',
      args: [],
    }));

    const decimalsValues = {};
    for (let i = 0; i < decimalsCalls.length; i += MULTICALL_BATCH_SIZE) {
      const batch = decimalsCalls.slice(i, i + MULTICALL_BATCH_SIZE);
      const { values } = await multicall(provider, batch, {
        context: 'Euler:vaultDecimals',
        logErrors: false,
      });
      Object.assign(decimalsValues, values);
    }

    // Fetch token metadata for symbols
    const uniqueAssets = new Set(matchedVaults.map(v => v.assetLower));
    const tokenMeta = await _fetchTokenMetadata([...uniqueAssets], provider);

    for (const { vaultAddr, info, assetLower } of matchedVaults) {
      if (isBlacklisted('euler', vaultAddr)) {
        console.log(`[Euler] Skipping blacklisted earning vault ${vaultAddr}`);
        continue;
      }
      if (info.configFlags == null || info.configFlags !== 0) {
        if (info.configFlags != null) console.log(`[Euler] Skipping earning vault ${vaultAddr} — configFlags=${info.configFlags}`);
        continue;
      }
      const totalAssets = BigInt(info.totalAssets ?? 0);
      if (totalAssets === 0n) {
        continue;
      }

      const assetSlot = assetLower === token0Address ? 'token0' : 'token1';
      const assetDecimals = assetSlot === 'token0' ? token0Decimals : token1Decimals;

      const assetUsdPrice = tokenUsdPrices[assetLower] ?? 0;
      if (assetUsdPrice > 0) {
        const totalAssetsUsd = Number(ethers.formatUnits(totalAssets, assetDecimals)) * assetUsdPrice;
        if (totalAssetsUsd < MIN_TVL_USD) {
          continue;
        }
      }

      const shareDecimals = decimalsValues[`decimals_${vaultAddr}`] != null
        ? Number(decimalsValues[`decimals_${vaultAddr}`])
        : 18;

      const meta = tokenMeta.get(assetLower);
      const assetSymbol = meta?.symbol ?? 'UNKNOWN';

      const id = createProviderId("euler", [chain, "vault", vaultAddr]);

      const earningProvider = new EulerEarningProvider({
        id,
        chain,
        vaultAddress: vaultAddr,
        vaultContract: null, // No signer needed for read-only
        assetSlot,
        assetDecimals,
        shareDecimals,
        assetSymbol,
      });

      providers.push(earningProvider);
      console.log(`[Euler] Added earning provider: ${assetSymbol} vault ${vaultAddr.slice(0, 10)}...`);
    }

    console.log(`[Euler] Created ${providers.length} earning providers on ${chain}`);
    return providers;
  } catch (err) {
    console.error(`[Euler] Failed to create earning providers on ${chain}: ${err.message}`);
    throw err;
  }
}

// ─── Internal Helpers ────────────────────────────────────────

/**
 * Fetch verified vault addresses from the Perspective contract.
 * @param {Object} config - EULER_CONTRACTS entry
 * @param {Object} provider - Ethers provider
 * @returns {Promise<string[]>}
 */
async function _fetchVerifiedVaults(config, provider) {
  const perspective = new ethers.Contract(config.perspective, PERSPECTIVE_ABI, provider);

  let vaultAddresses;
  try {
    vaultAddresses = await perspective.verifiedArray();
  } catch (err) {
    console.error(`[Euler] Failed to call verifiedArray(): ${err.message}`);
    return [];
  }

  if (!vaultAddresses || vaultAddresses.length === 0) {
    console.log('[Euler] No verified vaults found');
    return [];
  }

  if (vaultAddresses.length > MAX_VAULTS) {
    console.warn(`[Euler] Capping vaults from ${vaultAddresses.length} to ${MAX_VAULTS}`);
    vaultAddresses = vaultAddresses.slice(0, MAX_VAULTS);
  }

  console.log(`[Euler] Found ${vaultAddresses.length} verified vaults`);
  return [...vaultAddresses]; // Clone to avoid mutation
}

/**
 * Batch-read vault configuration data for all vaults.
 * @param {string[]} vaultAddresses - Vault addresses
 * @param {Object} provider - Ethers provider
 * @returns {Promise<Map<string, Object>>} vault address -> vault info
 */
async function _fetchVaultInfo(vaultAddresses, provider) {
  const calls = [];

  for (const vault of vaultAddresses) {
    calls.push(
      { name: `asset_${vault}`, target: vault, abi: EVAULT_ABI, method: 'asset', args: [] },
      { name: `totalAssets_${vault}`, target: vault, abi: EVAULT_ABI, method: 'totalAssets', args: [] },
      { name: `totalBorrows_${vault}`, target: vault, abi: EVAULT_ABI, method: 'totalBorrows', args: [] },
      { name: `LTVList_${vault}`, target: vault, abi: EVAULT_ABI, method: 'LTVList', args: [] },
      { name: `configFlags_${vault}`, target: vault, abi: EVAULT_ABI, method: 'configFlags', args: [] },
    );
  }

  const allValues = {};
  for (let i = 0; i < calls.length; i += MULTICALL_BATCH_SIZE) {
    const batch = calls.slice(i, i + MULTICALL_BATCH_SIZE);
    const { values, failedNames } = await multicall(provider, batch, {
      context: 'Euler:vaultInfo',
      logErrors: false,
    });
    Object.assign(allValues, values);
    if (failedNames.length > 0) {
      console.warn(`[Euler] ${failedNames.length} vault info calls failed in batch`);
    }
  }

  const vaultInfoMap = new Map();
  for (const vault of vaultAddresses) {
    const asset = allValues[`asset_${vault}`];
    if (!asset) continue; // Skip vaults where asset() failed

    const ltvList = allValues[`LTVList_${vault}`];

    vaultInfoMap.set(vault, {
      asset,
      totalAssets: allValues[`totalAssets_${vault}`] ?? null,
      totalBorrows: allValues[`totalBorrows_${vault}`] ?? null,
      ltvList: ltvList ? [...ltvList] : [],
      configFlags: allValues[`configFlags_${vault}`] != null ? Number(allValues[`configFlags_${vault}`]) : null,
    });
  }

  console.log(`[Euler] Parsed info for ${vaultInfoMap.size} vaults`);
  return vaultInfoMap;
}

/**
 * Fetch ERC20 symbol and decimals for token addresses.
 * @param {string[]} tokenAddresses - Token addresses
 * @param {Object} provider - Ethers provider
 * @returns {Promise<Map<string, {symbol: string, decimals: number}>>}
 */
async function _fetchTokenMetadata(tokenAddresses, provider) {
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
      context: 'Euler:tokenMeta',
      logErrors: false,
    });
    Object.assign(allValues, values);
  }

  const meta = new Map();
  for (const addr of tokenAddresses) {
    const symbol = allValues[`symbol_${addr}`];
    const dec = allValues[`decimals_${addr}`];
    if (symbol != null && dec != null) {
      meta.set(addr.toLowerCase(), { symbol, decimals: Number(dec) });
    }
  }

  return meta;
}

export { EulerLendingProvider } from "./providers/eulerProvider.js";
export { EulerEarningProvider } from "./providers/eulerEarningProvider.js";
export { EULER_CONTRACTS };
