import { ethers } from "ethers";
import { Position, MarketRole } from "../../services/constants.js";
import {
  BaseProvider,
  EarningBehavior,
  applyMixins,
  logProviderTokenPosition,
  createProviderId,
} from "./base.js";

// Minimal ABIs for multicall (ERC4626 eVault)
const EVAULT_ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function totalAssets() view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function convertToAssets(uint256 shares) view returns (uint256)',
  'function maxWithdraw(address owner) view returns (uint256)',
];

export class EulerEarningProvider extends BaseProvider {
  /**
   * @param {Object} params
   * @param {string} params.id - Provider ID
   * @param {string} params.chain - Chain name
   * @param {string} params.vaultAddress - eVault address
   * @param {Object} [params.vaultContract] - Vault contract with signer (for future operations)
   * @param {string} params.assetSlot - 'token0' or 'token1'
   * @param {number} params.assetDecimals - Decimals for the underlying asset
   * @param {number} params.shareDecimals - Decimals for the vault share token (ERC4626)
   * @param {string} [params.assetSymbol] - Symbol of the underlying asset
   */
  constructor({
    id,
    chain,
    vaultAddress,
    vaultContract,
    assetSlot,
    assetDecimals,
    shareDecimals,
    assetSymbol,
  }) {
    super({
      id,
      protocol: "euler",
      chain,
      marketType: "earning",
    });

    this.vaultAddress = vaultAddress;
    this.vaultContract = vaultContract ?? null;
    this.assetSlot = assetSlot;
    this.assetDecimals = assetDecimals ?? 18;
    this.shareDecimals = shareDecimals ?? 18;
    this.assetSymbol = assetSymbol ?? null;
    this.totalAssets = null; // Populated by parseAndCacheResults
    this.supplyApy = 0;     // TODO: fetch from Euler UtilsLens
  }

  // ========== Multicall Support ==========

  /**
   * Get cache keys.
   * @private
   */
  _cacheKeys() {
    return {
      shares: `${this.id}:shares`,
      totalAssets: `${this.id}:totalAssets`,
      totalSupply: `${this.id}:totalSupply`,
      maxWithdraw: `${this.id}:maxWithdraw`,
    };
  }

  /**
   * Get multicall specs for Euler earning position data.
   * Returns specs only for data that isn't cached.
   * @param {Object} context - { userAddress }
   */
  getMulticallSpecs({ userAddress }) {
    const specs = [];
    const keys = this._cacheKeys();

    if (!this.vaultAddress) {
      console.warn(`[EulerEarningProvider ${this.id}] vaultAddress not set, skipping multicall specs`);
      return specs;
    }

    if (!this.cache.isValid(keys.shares)) {
      specs.push({
        name: keys.shares,
        target: this.vaultAddress,
        abi: EVAULT_ABI,
        method: 'balanceOf',
        args: [userAddress],
      });
    }

    if (!this.cache.isValid(keys.totalAssets)) {
      specs.push({
        name: keys.totalAssets,
        target: this.vaultAddress,
        abi: EVAULT_ABI,
        method: 'totalAssets',
        args: [],
      });
    }

    if (!this.cache.isValid(keys.totalSupply)) {
      specs.push({
        name: keys.totalSupply,
        target: this.vaultAddress,
        abi: EVAULT_ABI,
        method: 'totalSupply',
        args: [],
      });
    }

    if (!this.cache.isValid(keys.maxWithdraw)) {
      specs.push({
        name: keys.maxWithdraw,
        target: this.vaultAddress,
        abi: EVAULT_ABI,
        method: 'maxWithdraw',
        args: [userAddress],
      });
    }

    return specs;
  }

  /**
   * Parse multicall results and populate cache.
   * @param {Object} values - Map of spec name -> decoded value from multicall
   * @param {Object} [context] - Context (userAddress stored for reference)
   */
  parseAndCacheResults(values, context) {
    const keys = this._cacheKeys();
    if (context?.userAddress) {
      this._lastUserAddress = context.userAddress;
    }

    if (values[keys.shares] !== undefined) {
      this.cache.set(keys.shares, values[keys.shares]);
    }
    if (values[keys.totalAssets] !== undefined) {
      this.cache.set(keys.totalAssets, values[keys.totalAssets]);
      this.totalAssets = values[keys.totalAssets].toString();
    }
    if (values[keys.totalSupply] !== undefined) {
      this.cache.set(keys.totalSupply, values[keys.totalSupply]);
    }
    if (values[keys.maxWithdraw] !== undefined) {
      this.cache.set(keys.maxWithdraw, values[keys.maxWithdraw]);
    }
  }

  /**
   * Build position object from cached data.
   * ERC4626: asset = shares * (totalAssets / totalSupply)
   * Uses maxWithdraw for the actual withdrawable amount (preferred).
   */
  readPosition() {
    const keys = this._cacheKeys();

    const sharesEntry = this.cache.get(keys.shares);
    const totalAssetsEntry = this.cache.get(keys.totalAssets);
    const totalSupplyEntry = this.cache.get(keys.totalSupply);

    if (!sharesEntry.valid || !totalAssetsEntry.valid || !totalSupplyEntry.valid) {
      throw new Error(`[EulerEarningProvider ${this.id}] Cannot build position: cache incomplete`);
    }

    return this._buildPositionFromRawData(
      sharesEntry.value,
      totalAssetsEntry.value,
      totalSupplyEntry.value
    );
  }

  /**
   * Build position from raw contract data.
   * Uses ERC4626 standard: assets = shares * totalAssets / totalSupply
   * Falls back to maxWithdraw if available (accounts for liquidity constraints).
   * @private
   * @param {BigInt|string} shares - User's vault shares
   * @param {BigInt|string} totalAssets - Vault total assets
   * @param {BigInt|string} totalSupply - Vault total supply
   */
  _buildPositionFromRawData(shares, totalAssets, totalSupply) {
    const sharesBI = BigInt(shares);
    const totalAssetsBI = BigInt(totalAssets);
    const totalSupplyBI = BigInt(totalSupply);

    // Use on-chain maxWithdraw for assetWei if available (preferred).
    // Falls back to JS formula if maxWithdraw is not cached.
    const maxWithdrawEntry = this.cache.get(this._cacheKeys().maxWithdraw);
    let assetsWei;
    if (maxWithdrawEntry.valid) {
      assetsWei = BigInt(maxWithdrawEntry.value);
    } else {
      // Fallback: JS formula
      assetsWei = 0n;
      if (totalSupplyBI > 0n && sharesBI > 0n) {
        assetsWei = (sharesBI * totalAssetsBI) / totalSupplyBI;
      }
      console.warn(`[EulerEarning ${this.id}] maxWithdraw not cached, using JS formula fallback`);
    }

    const asset = ethers.formatUnits(assetsWei, this.assetDecimals);

    return {
      [this.assetSlot]: {
        usdPrice: "0",
        collateral: "0",
        debt: "0",
        asset,
        net: asset,
        usdNet: "0",
        collateralWei: "0",
        debtWei: "0",
        assetWei: assetsWei.toString(),
      },
    };
  }

  /**
   * Check if provider has valid cached data.
   * @param {Object} [context] - Context
   */
  hasCachedPosition(context) {
    const keys = this._cacheKeys();
    return this.cache.isValid(keys.shares) &&
           this.cache.isValid(keys.totalAssets) &&
           this.cache.isValid(keys.totalSupply) &&
           this.cache.isValid(keys.maxWithdraw);
  }

  // ========== Earning Operations (stubs) ==========

  async supply() {
    throw new Error('Flash loan not yet supported for Euler V2');
  }

  async withdraw() {
    throw new Error('Flash loan not yet supported for Euler V2');
  }

  /**
   * Determine position state for this Euler earning provider.
   * Euler earning can only be TOKEN[01]_SUPPLY or NEUTRAL.
   * @param {number} token0TargetLTV - Unused (earning has no leverage)
   * @param {number} token1TargetLTV - Unused (earning has no leverage)
   * @returns {string} Position enum value
   */
  determinePosition(token0TargetLTV = 0, token1TargetLTV = 0) {
    let pos;
    try {
      pos = this.readPosition();
    } catch {
      return Position.NEUTRAL;
    }
    if (!pos) return Position.NEUTRAL;

    // Check for TOKEN0_SUPPLY
    if (this.hasRole(MarketRole.TOKEN0_EARNING)) {
      const asset = Number(pos.token0?.asset ?? 0);
      return asset > 0 ? Position.TOKEN0_SUPPLY : Position.NEUTRAL;
    }

    // Check for TOKEN1_SUPPLY
    if (this.hasRole(MarketRole.TOKEN1_EARNING)) {
      const asset = Number(pos.token1?.asset ?? 0);
      return asset > 0 ? Position.TOKEN1_SUPPLY : Position.NEUTRAL;
    }

    return Position.NEUTRAL;
  }
}

// Apply mixin to EulerEarningProvider
applyMixins(EulerEarningProvider, [EarningBehavior]);
