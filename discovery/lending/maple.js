/**
 * Maple Finance lending adapter for pair discovery.
 *
 * Maple Finance is an institutional lending protocol where pool delegates manage
 * lending pools. Each pool accepts a single loan asset (e.g., USDC, USDT) via
 * an ERC-4626 vault. Lenders deposit into pools to earn yield from institutional
 * borrowers.
 *
 * IMPORTANT: Maple's lending model does NOT follow the standard DeFi
 * "deposit collateral, borrow against it" pattern. Key differences:
 *
 *   1. Borrowers are institutional entities whitelisted by pool delegates.
 *   2. Collateral requirements are negotiated off-chain per borrower, not
 *      enforced by on-chain LTV parameters accessible to lenders.
 *   3. Some loans are under-collateralized (trust-based institutional lending).
 *   4. There are no on-chain collateral/debt pair mechanics — each pool has
 *      a single asset, and loans are managed through separate Loan contracts.
 *
 * Because of this, Maple pools cannot be mapped to the standard LendingMarket
 * collateral/loan pair model. Instead, this adapter reports each pool as a
 * single-asset lending market where:
 *   - collateral and loan both reference the pool's underlying asset
 *   - ltv and liquidationThreshold are null (not applicable on-chain)
 *   - borrowingEnabled is false (borrowing requires institutional whitelisting)
 *   - The pool functions as a supply-only yield venue for the underlying asset
 *
 * This gives downstream systems visibility into Maple's TVL, yield, and
 * utilization without misrepresenting the protocol's lending mechanics.
 *
 * Architecture:
 *   1. Uses a hardcoded registry of known pool/poolManager addresses (from
 *      maple-labs/address-registry on GitHub) since MapleGlobals does not
 *      expose a simple pool enumeration function.
 *   2. Reads pool state (totalAssets, totalSupply) from Pool (ERC-4626).
 *   3. Reads pool config (active, asset, liquidityCap, delegateManagementFeeRate)
 *      from PoolManager.
 *   4. Reads asset metadata (symbol, decimals) via standard ERC-20 calls.
 *   5. All reads are batched via multicall for efficiency.
 *
 * Supported chains: Ethereum mainnet only.
 * Retail product rebranded as "Syrup Finance" (syrup.fi) — pools are the same
 * on-chain contracts.
 */

import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { ILendingAdapter } from './ILendingAdapter.js';

// ─── Known Pool Registry ────────────────────────────────────
// Source: https://github.com/maple-labs/address-registry/blob/main/MapleAddressRegistryETH.md
// Active and inactive pools are included; the adapter filters by on-chain `active` flag.

const MAPLE_POOLS = {
  mainnet: {
    globals: '0x804a6F5F667170F545Bf14e5DDB48C70B788390C',
    pools: [
      // ── Active pools ──
      { label: 'syrupUSDC',                     pool: '0x80ac24aA929eaF5013f6436cdA2a7ba190f5Cc0b', poolManager: '0x7aD5fFa5fdF509E30186F4609c2f6269f4B6158F' },
      { label: 'syrupUSDT',                     pool: '0x356B8d89c1e1239Cbbb9dE4815c39A1474d5BA7D', poolManager: '0x0cdA32E08B48bFDDbc7eE96B44b09cf286F9E21a' },
      { label: 'Secured Lending',               pool: '0xC39a5A616F0ad1Ff45077FA2dE3f79ab8eb8b8B9', poolManager: '0x9ceF7d1D390A4811bBa1BC40A53B40a506C33B19' },
      // ── Inactive / legacy pools (may or may not respond) ──
      { label: 'Lend+Long USDC1',               pool: '0x37154b07d58cD736a09ED93CED06613A06F93081', poolManager: '0x9Aeb8e5EA0e4035fc681cBe1f03A351BBEc253df' },
      { label: 'Lend+Long USDC2',               pool: '0xC9c9BAB51B02b4E60a828a09803305772Ae1D2eB', poolManager: '0x036F141111E370cB9c4Fcc734BBd89D44478cb79' },
      { label: 'AQRU',                          pool: '0xe9d33286f0E37f517B1204aA6dA085564414996d', poolManager: '0xA9c908Ee077eE26B52137FfF714150C7Eb69E160' },
      { label: 'Blue Chip Secured USDC',        pool: '0xc1dD3F011290F212227170F0D02F511EBF57E433', poolManager: '0x5eE9587Bf5f4ccceEEd87B0216a31EBb513fAC25' },
      { label: 'High Yield Corporate USDC',     pool: '0x6174A27160f4D7885Db4FFeD1C0b5fbD66c87F3a', poolManager: '0x81525e55ccfec06f11f1Fdeaf446652c4eC2064F' },
      { label: 'High Yield Corporate WETH',     pool: '0xCCBc525ED9d85Ad8325b7b6C4C6A79f5566dEa3B', poolManager: '0xed8b578A01f3CD65488fC19D37E2285eF934e54A' },
      { label: 'Cash Management USDC',          pool: '0xfe119e9C24ab79F1bDd5dd884B86Ceea2eE75D92', poolManager: '0x219654A61a0BC394055652986BE403fa14405Bb8' },
      { label: 'Cash Management USDT',          pool: '0xf05681A33a9ADF14076990789A89ab3dA3F6B536', poolManager: '0xE76b219f83E887E2503E14c343Bb7E0B62A7Af5d' },
      { label: 'Cicada',                        pool: '0xf025edFA685c9Ea873ea4B22DA85E7e1Fba24381', poolManager: '0xba5936d5D8E5b050159ff8Ccb2589309e3071c2a' },
      { label: 'Icebreaker',                    pool: '0x137F2EA5cfB0fE59408BAb2779E33EE868F1810E', poolManager: '0xC0323b64eF95E5698B30fEbD6A54BFD66ca2210E' },
      { label: 'Laser',                         pool: '0xd020c197497DB6Db12CFF97a8575451c6FAa54B3', poolManager: '0xe7C2Ab602A23F09faAdaB822bb64278fFf171427' },
      { label: 'Maven11 Permissioned',          pool: '0x00e0C1ea2085e30E5233E98CFA940ca8cbB1b0b7', poolManager: '0x24617612DeC91855e126e6330580425F6A262ee9' },
      { label: 'Maven11 USDC-3',                pool: '0xD2b01f8327eECa47829EFC731F1A89C6d07E6B92', poolManager: '0x83376E49c7Bf776495313C89F9Bf226c8b8971B6' },
      { label: 'Maven11 USDC',                  pool: '0xd3cd37a7299B963bbc69592e5Ba933388f70dc88', poolManager: '0x00d950A41a0d277ed91bF9fD366a5523FEF0371e' },
      { label: 'Maven11 WETH',                  pool: '0xFfF9A1CAf78b2e5b0A49355a8637EA78b43fB6c3', poolManager: '0x833A5c9Fc016a87419D21B10B64e24082Bd1e49d' },
      { label: 'Orthogonal USDC',               pool: '0x79400A2c9a5E2431419CaC98Bf46893c86E8bDd7', poolManager: '0xE10A065D15A6eCA69bb8A0063Fe57eDdb66999DF' },
    ],
  },
};

// ─── Minimal ABIs ───────────────────────────────────────────

// MaplePool (ERC-4626 vault)
const POOL_ABI = [
  'function totalAssets() view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function asset() view returns (address)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function name() view returns (string)',
  'function convertToAssets(uint256 shares) view returns (uint256)',
];

// MaplePoolManager
const POOL_MANAGER_ABI = [
  'function active() view returns (bool)',
  'function asset() view returns (address)',
  'function pool() view returns (address)',
  'function poolDelegate() view returns (address)',
  'function liquidityCap() view returns (uint256)',
  'function delegateManagementFeeRate() view returns (uint256)',
  'function totalAssets() view returns (uint256)',
  'function hasSufficientCover() view returns (bool)',
  'function configured() view returns (bool)',
  'function unrealizedLosses() view returns (uint256)',
];

// Standard ERC-20 metadata
const ERC20_ABI = [
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
];

// Multicall batch size
const MULTICALL_BATCH_SIZE = 200;

// Delegate management fee rate uses 1e6 precision (1e6 = 100%)
const FEE_RATE_PRECISION = 1e6;

// ─── Adapter ────────────────────────────────────────────────

export class MapleLendingAdapter extends ILendingAdapter {
  get name() { return 'maple'; }

  get supportedChains() { return ['mainnet']; }

  async discoverMarkets(chain, provider) {
    const config = MAPLE_POOLS[chain];
    if (!config) {
      console.warn(`[MapleAdapter] No pool registry for chain "${chain}"`);
      return [];
    }

    const { pools } = config;
    console.log(`[MapleAdapter] Scanning ${pools.length} known Maple pools on ${chain}`);

    // Step 1: Batch-read pool and poolManager state via multicall
    const poolData = await this._fetchPoolData(pools, provider);

    // Step 2: Collect unique asset addresses and fetch ERC-20 metadata
    const assetAddresses = new Set();
    for (const pd of poolData) {
      if (pd.assetAddress) assetAddresses.add(pd.assetAddress);
    }
    const tokenMeta = await this._fetchTokenMetadata([...assetAddresses], provider);

    // Step 3: Build LendingMarket objects
    const markets = [];
    for (const pd of poolData) {
      if (!pd.assetAddress) continue;

      const meta = tokenMeta.get(pd.assetAddress);
      if (!meta) {
        console.warn(`[MapleAdapter] Missing metadata for asset ${pd.assetAddress}, skipping pool ${pd.label}`);
        continue;
      }

      const decimals = meta.decimals;
      const totalAssets = pd.totalAssets != null
        ? Number(ethers.formatUnits(pd.totalAssets, decimals))
        : null;
      const totalSupply = pd.totalSupply != null
        ? Number(ethers.formatUnits(pd.totalSupply, decimals))
        : null;

      // Maple pools are single-asset vaults — totalAssets represents deposits,
      // and the difference between liquidityCap and totalAssets approximates
      // available capacity. There is no direct "totalBorrow" figure exposed
      // on-chain at the pool level (loans are tracked by LoanManagers).
      // We use unrealizedLosses as a rough proxy for capital at risk.
      const unrealizedLosses = pd.unrealizedLosses != null
        ? Number(ethers.formatUnits(pd.unrealizedLosses, decimals))
        : 0;

      const liquidityCap = pd.liquidityCap != null
        ? Number(ethers.formatUnits(pd.liquidityCap, decimals))
        : null;

      // Utilization: fraction of the liquidity cap currently deployed.
      // If no cap is set, utilization is unknown.
      const utilization = (liquidityCap != null && liquidityCap > 0 && totalAssets != null)
        ? Math.min(totalAssets / liquidityCap, 1)
        : null;

      // Delegate management fee rate as an annual percentage (approximate supply APR).
      // The actual supply APR depends on loan interest minus fees, which is not
      // directly available from pool-level on-chain state. The fee rate indicates
      // the portion taken by the pool delegate.
      const feeRate = pd.delegateManagementFeeRate != null
        ? Number(pd.delegateManagementFeeRate) / FEE_RATE_PRECISION
        : null;

      const isActive = pd.active === true;

      const marketId = `maple-${pd.label.replace(/\s+/g, '-').toLowerCase()}-${pd.poolAddress.slice(0, 10)}`;

      markets.push({
        protocol: 'maple',
        chain,
        marketId,
        // Maple pools are single-asset — no collateral/debt pair on-chain.
        // Both collateral and loan point to the pool's underlying asset.
        collateral: {
          address: pd.assetAddress,
          symbol: meta.symbol,
          decimals,
        },
        loan: {
          address: pd.assetAddress,
          symbol: meta.symbol,
          decimals,
        },
        // LTV and liquidation threshold are not applicable — Maple's collateral
        // requirements are per-borrower and negotiated off-chain by pool delegates.
        ltv: null,
        liquidationThreshold: null,
        // totalAssets from the ERC-4626 vault represents total deposits.
        // Without a price oracle call, we report the raw token amount as a proxy.
        // For stablecoin pools (USDC, USDT), this approximates USD value.
        totalSupplyUsd: totalAssets,
        totalBorrowUsd: null, // Not available at pool level
        utilization: utilization != null ? Math.min(utilization, 1) : null,
        // Borrow and supply APRs require off-chain data (Maple's API or subgraph).
        // On-chain, only the delegate fee rate is available, not the net lender yield.
        borrowApr: null,
        supplyApr: null,
        poolType: 'isolated',
        isActive,
        isFrozen: !isActive,
        // Borrowing is restricted to whitelisted institutional borrowers —
        // not available to arbitrary on-chain users.
        borrowingEnabled: false,
        raw: {
          poolAddress: pd.poolAddress,
          poolManagerAddress: pd.poolManagerAddress,
          poolLabel: pd.label,
          assetAddress: pd.assetAddress,
          totalAssets: pd.totalAssets != null ? pd.totalAssets.toString() : null,
          totalSupply: pd.totalSupply != null ? pd.totalSupply.toString() : null,
          liquidityCap: pd.liquidityCap != null ? pd.liquidityCap.toString() : null,
          delegateManagementFeeRate: feeRate,
          unrealizedLosses: pd.unrealizedLosses != null ? pd.unrealizedLosses.toString() : null,
          hasSufficientCover: pd.hasSufficientCover,
          configured: pd.configured,
          poolDelegate: pd.poolDelegate,
        },
      });
    }

    const activeCount = markets.filter((m) => m.isActive).length;
    console.log(`[MapleAdapter] Found ${markets.length} pools (${activeCount} active) on ${chain}`);
    return markets;
  }

  /**
   * Batch-read pool and poolManager state for all known pools.
   * @param {Array<{label: string, pool: string, poolManager: string}>} pools
   * @param {import('ethers').Provider} provider
   * @returns {Promise<Array<Object>>}
   */
  async _fetchPoolData(pools, provider) {
    const calls = [];

    for (const { label, pool, poolManager } of pools) {
      const prefix = pool.slice(0, 10);

      // Pool (ERC-4626) reads
      calls.push({ name: `totalAssets_${prefix}`,  target: pool, abi: POOL_ABI, method: 'totalAssets',  args: [] });
      calls.push({ name: `totalSupply_${prefix}`,  target: pool, abi: POOL_ABI, method: 'totalSupply',  args: [] });

      // PoolManager reads
      calls.push({ name: `active_${prefix}`,       target: poolManager, abi: POOL_MANAGER_ABI, method: 'active',       args: [] });
      calls.push({ name: `asset_${prefix}`,        target: poolManager, abi: POOL_MANAGER_ABI, method: 'asset',        args: [] });
      calls.push({ name: `liquidityCap_${prefix}`, target: poolManager, abi: POOL_MANAGER_ABI, method: 'liquidityCap', args: [] });
      calls.push({ name: `feeRate_${prefix}`,      target: poolManager, abi: POOL_MANAGER_ABI, method: 'delegateManagementFeeRate', args: [] });
      calls.push({ name: `cover_${prefix}`,        target: poolManager, abi: POOL_MANAGER_ABI, method: 'hasSufficientCover', args: [] });
      calls.push({ name: `configured_${prefix}`,   target: poolManager, abi: POOL_MANAGER_ABI, method: 'configured',   args: [] });
      calls.push({ name: `losses_${prefix}`,       target: poolManager, abi: POOL_MANAGER_ABI, method: 'unrealizedLosses', args: [] });
      calls.push({ name: `delegate_${prefix}`,     target: poolManager, abi: POOL_MANAGER_ABI, method: 'poolDelegate', args: [] });
    }

    // Execute in batches
    const allValues = {};
    for (let i = 0; i < calls.length; i += MULTICALL_BATCH_SIZE) {
      const batch = calls.slice(i, i + MULTICALL_BATCH_SIZE);
      const { values, failedNames } = await multicall(provider, batch, {
        context: 'MapleAdapter:poolData',
        logErrors: false,
      });
      Object.assign(allValues, values);

      if (failedNames.length > 0) {
        console.warn(`[MapleAdapter] ${failedNames.length} pool data calls failed in batch`);
      }
    }

    // Assemble per-pool data
    return pools.map(({ label, pool, poolManager }) => {
      const prefix = pool.slice(0, 10);
      return {
        label,
        poolAddress: pool,
        poolManagerAddress: poolManager,
        totalAssets: allValues[`totalAssets_${prefix}`] ?? null,
        totalSupply: allValues[`totalSupply_${prefix}`] ?? null,
        active: allValues[`active_${prefix}`] ?? null,
        assetAddress: allValues[`asset_${prefix}`] ?? null,
        liquidityCap: allValues[`liquidityCap_${prefix}`] ?? null,
        delegateManagementFeeRate: allValues[`feeRate_${prefix}`] ?? null,
        hasSufficientCover: allValues[`cover_${prefix}`] ?? null,
        configured: allValues[`configured_${prefix}`] ?? null,
        unrealizedLosses: allValues[`losses_${prefix}`] ?? null,
        poolDelegate: allValues[`delegate_${prefix}`] ?? null,
      };
    });
  }

  /**
   * Fetch ERC-20 symbol and decimals for a list of token addresses.
   * @param {string[]} tokenAddresses
   * @param {import('ethers').Provider} provider
   * @returns {Promise<Map<string, {symbol: string, decimals: number}>>}
   */
  async _fetchTokenMetadata(tokenAddresses, provider) {
    const calls = [];
    for (const addr of tokenAddresses) {
      calls.push({ name: `symbol_${addr}`, target: addr, abi: ERC20_ABI, method: 'symbol', args: [] });
      calls.push({ name: `decimals_${addr}`, target: addr, abi: ERC20_ABI, method: 'decimals', args: [] });
    }

    const allValues = {};

    for (let i = 0; i < calls.length; i += MULTICALL_BATCH_SIZE) {
      const batch = calls.slice(i, i + MULTICALL_BATCH_SIZE);
      const { values } = await multicall(provider, batch, {
        context: 'MapleAdapter:tokenMeta',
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
