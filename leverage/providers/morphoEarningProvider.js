import { ethers } from "ethers";
import { chainId as chainIds } from "../../config/chains.js";
import { chainlinkAssetFeeds } from "../../config/addresses.js";
import { metaMorphoAbi } from "@morpho-org/blue-sdk-viem";
import { Position, MarketRole } from "../../services/constants.js";
import {
  loadMorphoVaults,
  morphoSupplyVault,
  morphoRedeemVault,
} from "../morpho.js";
import {
  BaseProvider,
  EarningBehavior,
  applyMixins,
  logProviderTokenPosition,
  createProviderId,
} from "./base.js";

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

// Minimal ABIs for multicall (ERC4626 vault)
const VAULT_ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function totalAssets() view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function maxWithdraw(address owner) view returns (uint256)',
];

// Chainlink ABI for price fetching
const CHAINLINK_ABI = [
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
  'function decimals() view returns (uint8)',
];

export class MorphoEarningProvider extends BaseProvider {
  /**
   * @param {Object} params
   * @param {string} params.id - Provider ID
   * @param {string} params.chain - Chain name
   * @param {number} params.chainNumericId - Chain ID
   * @param {Object} params.market - Market info { id, assetSymbol, assetAddress }
   * @param {string} params.assetSlot - 'token0' or 'token1'
   * @param {Object} params.signingVaultContract - Vault contract with signer
   * @param {Object} params.signingAssetContract - Asset contract with signer
   * @param {string} params.marketRole - Market role
   * @param {Object} [params.oracleFeeds] - Oracle feed config { feed1, feed2, decimals: { feed1, feed2 } }
   * @param {number} params.assetDecimals - Decimals for the asset token
   * @param {number} params.shareDecimals - Decimals for the vault share token (ERC4626)
   */
  constructor({
    id,
    chain,
    chainNumericId,
    market,
    assetSlot = null,
    signingVaultContract = null,
    signingAssetContract = null,
    marketRole,
    oracleFeeds = null,
    assetDecimals = 18,
    shareDecimals = 18,
  }) {
    super({
      id,
      protocol: "morpho",
      chain,
      marketType: "earning",
      marketRoles: marketRole ? [marketRole] : [],
    });
    this.chainNumericId = chainNumericId;
    this.marketUniqueKey = market.id;
    this.assetSymbol = market.assetSymbol;
    this.assetAddress = market.assetAddress?.toLowerCase();
    this.assetSlot = assetSlot;
    this.signingVaultContract = signingVaultContract;
    this.signingAssetContract = signingAssetContract;
    this.vaultAddress = signingVaultContract?.target || signingVaultContract?.address || null;
    // Oracle feeds for USD pricing: { feed1, feed2, decimals: { feed1, feed2 } }
    this.oracleFeeds = oracleFeeds;
    // Store asset decimals at construction (immutable)
    this.assetDecimals = assetDecimals;
    // Store share decimals at construction (immutable, ERC4626 vaults)
    this.shareDecimals = shareDecimals;
  }

  // ========== Multicall Support ==========

  /**
   * Get cache keys.
   * No userAddress needed since this is a single-user system (signing wallet only).
   * @private
   */
  _cacheKeys() {
    return {
      shares: `${this.id}:shares`,
      totalAssets: `${this.id}:totalAssets`,
      totalSupply: `${this.id}:totalSupply`,
      maxWithdraw: `${this.id}:maxWithdraw`,
      feed1Price: `${this.id}:feed1Price`,
      feed2Price: `${this.id}:feed2Price`,
    };
  }

  /**
   * Get multicall specs for Morpho Earning position data.
   * Returns specs only for data that isn't cached.
   * Uses parallel fetching: shares + totalAssets + totalSupply + oracle prices
   * Then computes assets = (shares * totalAssets) / totalSupply off-chain
   * @param {Object} context - { userAddress } for shares balanceOf query
   */
  getMulticallSpecs({ userAddress }) {
    const specs = [];
    const keys = this._cacheKeys();

    if (!this.vaultAddress) {
      console.warn(`[MorphoEarningProvider ${this.id}] vaultAddress not set, skipping multicall specs`);
      return specs;
    }

    if (!this.cache.isValid(keys.shares)) {
      specs.push({
        name: keys.shares,
        target: this.vaultAddress,
        abi: VAULT_ABI,
        method: 'balanceOf',
        args: [userAddress],
      });
    }

    if (!this.cache.isValid(keys.totalAssets)) {
      specs.push({
        name: keys.totalAssets,
        target: this.vaultAddress,
        abi: VAULT_ABI,
        method: 'totalAssets',
        args: [],
      });
    }

    if (!this.cache.isValid(keys.totalSupply)) {
      specs.push({
        name: keys.totalSupply,
        target: this.vaultAddress,
        abi: VAULT_ABI,
        method: 'totalSupply',
        args: [],
      });
    }

    if (!this.cache.isValid(keys.maxWithdraw)) {
      specs.push({
        name: keys.maxWithdraw,
        target: this.vaultAddress,
        abi: VAULT_ABI,
        method: 'maxWithdraw',
        args: [userAddress],
      });
    }

    // Add oracle price specs if configured
    if (this.oracleFeeds) {
      const { feed1, feed2 } = this.oracleFeeds;

      if (feed1 && feed1 !== ZERO_ADDRESS && !this.cache.isValid(keys.feed1Price)) {
        specs.push({
          name: keys.feed1Price,
          target: feed1,
          abi: CHAINLINK_ABI,
          method: 'latestRoundData',
          args: [],
        });
      }

      if (feed2 && feed2 !== ZERO_ADDRESS && !this.cache.isValid(keys.feed2Price)) {
        specs.push({
          name: keys.feed2Price,
          target: feed2,
          abi: CHAINLINK_ABI,
          method: 'latestRoundData',
          args: [],
        });
      }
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
    }
    if (values[keys.totalSupply] !== undefined) {
      this.cache.set(keys.totalSupply, values[keys.totalSupply]);
    }
    if (values[keys.maxWithdraw] !== undefined) {
      this.cache.set(keys.maxWithdraw, values[keys.maxWithdraw]);
    }
    // Cache oracle prices
    if (values[keys.feed1Price] !== undefined) {
      this.cache.set(keys.feed1Price, values[keys.feed1Price]);
    }
    if (values[keys.feed2Price] !== undefined) {
      this.cache.set(keys.feed2Price, values[keys.feed2Price]);
    }
  }

  /**
   * Build position object from cached data.
   * Uses oracle feeds for USD pricing if configured.
   * No parameters required - uses stored assetDecimals.
   */
  readPosition() {
    const keys = this._cacheKeys();

    const sharesEntry = this.cache.get(keys.shares);
    const totalAssetsEntry = this.cache.get(keys.totalAssets);
    const totalSupplyEntry = this.cache.get(keys.totalSupply);

    if (!sharesEntry.valid || !totalAssetsEntry.valid || !totalSupplyEntry.valid) {
      throw new Error(`[MorphoEarningProvider ${this.id}] Cannot build position: cache incomplete`);
    }

    // Compute USD price from oracle feeds if available
    let computedPrices = null;
    if (this.oracleFeeds) {
      const usdPrice = this._computeUsdPriceFromFeeds(keys);
      if (usdPrice !== null) {
        const slotKey = this.assetSlot === 'token0' ? 'token0Usd' : 'token1Usd';
        computedPrices = { [slotKey]: usdPrice.toString() };
      }
    }

    return this._buildPositionFromRawData(
      sharesEntry.value,
      totalAssetsEntry.value,
      totalSupplyEntry.value,
      computedPrices
    );
  }

  /**
   * Compute USD price from cached oracle feed data.
   * Price = feed1 * feed2 (or just feed1 if no feed2)
   * @private
   */
  _computeUsdPriceFromFeeds(keys) {
    if (!this.oracleFeeds) return null;

    const { feed1, feed2, decimals } = this.oracleFeeds;

    // Get feed1 price
    let feed1Price = 1;
    if (feed1 && feed1 !== ZERO_ADDRESS) {
      const feed1Entry = this.cache.get(keys.feed1Price);
      if (!feed1Entry.valid) {
        console.warn(`[MorphoEarningProvider ${this.id}] feed1 price not cached`);
        return null;
      }
      const answer = BigInt(feed1Entry.value.answer ?? feed1Entry.value[1] ?? 0);
      const feedDecimals = decimals?.feed1 ?? 8;
      feed1Price = Number(answer) / Math.pow(10, feedDecimals);
    }

    // Get feed2 price (optional)
    let feed2Price = 1;
    if (feed2 && feed2 !== ZERO_ADDRESS) {
      const feed2Entry = this.cache.get(keys.feed2Price);
      if (!feed2Entry.valid) {
        console.warn(`[MorphoEarningProvider ${this.id}] feed2 price not cached`);
        return null;
      }
      const answer = BigInt(feed2Entry.value.answer ?? feed2Entry.value[1] ?? 0);
      const feedDecimals = decimals?.feed2 ?? 8;
      feed2Price = Number(answer) / Math.pow(10, feedDecimals);
    }

    return feed1Price * feed2Price;
  }

  /**
   * Check if provider has valid cached data (including oracle prices if configured).
   * @param {Object} [context] - Context (userAddress no longer needed for cache keys)
   */
  hasCachedPosition(context) {
    const keys = this._cacheKeys();
    const baseValid = this.cache.isValid(keys.shares) &&
           this.cache.isValid(keys.totalAssets) &&
           this.cache.isValid(keys.totalSupply) &&
           this.cache.isValid(keys.maxWithdraw);

    if (!baseValid) return false;

    // Also check oracle feed cache if configured
    if (this.oracleFeeds) {
      const { feed1, feed2 } = this.oracleFeeds;
      if (feed1 && feed1 !== ZERO_ADDRESS && !this.cache.isValid(keys.feed1Price)) {
        return false;
      }
      if (feed2 && feed2 !== ZERO_ADDRESS && !this.cache.isValid(keys.feed2Price)) {
        return false;
      }
    }

    return true;
  }

  /**
   * Build position from raw contract data.
   * Uses MetaMorpho's exact formula with virtual offsets for inflation protection:
   *   assets = shares * (totalAssets + 1) / (totalSupply + 10^decimalsOffset)
   * where decimalsOffset = 18 - asset.decimals
   * Uses stored assetDecimals (no tokenService needed).
   * @private
   * @param {BigInt|string} shares - User's vault shares
   * @param {BigInt|string} totalAssets - Vault total assets
   * @param {BigInt|string} totalSupply - Vault total supply
   * @param {Object} [prices] - USD prices { token0Usd, token1Usd } from oracle feeds
   */
  _buildPositionFromRawData(shares, totalAssets, totalSupply, prices) {
    const sharesBI = BigInt(shares);
    const totalAssetsBI = BigInt(totalAssets);
    const totalSupplyBI = BigInt(totalSupply);

    // Get decimals from vault metadata or stored assetDecimals
    const decimals = this.vault?.asset?.decimals ?? this.assetDecimals;
    const decimalsOffset = 18n - BigInt(decimals);
    const virtualOffset = 10n ** decimalsOffset;

    // Use on-chain maxWithdraw for assetWei (contract call, no JS rounding error).
    // maxWithdraw accounts for fee accrual and liquidity constraints — it's the actual
    // amount the vault will deliver on redeem, and always ≤ the true asset value.
    // Falls back to JS formula only if maxWithdraw is not cached.
    const maxWithdrawEntry = this.cache.get(this._cacheKeys().maxWithdraw);
    let assetsWei;
    if (maxWithdrawEntry.valid) {
      assetsWei = BigInt(maxWithdrawEntry.value);
    } else {
      // Fallback: JS formula (may overestimate vs Solidity's mulDivDown)
      assetsWei = 0n;
      if (totalSupplyBI > 0n && sharesBI > 0n) {
        assetsWei = (sharesBI * (totalAssetsBI + 1n)) / (totalSupplyBI + virtualOffset);
      }
      console.warn(`[MorphoEarning ${this.id}] maxWithdraw not cached, using JS formula fallback`);
    }

    const asset = ethers.formatUnits(assetsWei, decimals);

    // Use provided USD price from Chainlink, or default to "0"
    const slotPriceKey = this.assetSlot === 'token0' ? 'token0Usd' : 'token1Usd';
    const usdPrice = prices?.[slotPriceKey] ?? "0";
    const assetNum = Number(asset);
    const usdNet = (assetNum * Number(usdPrice)).toString();

    return {
      [this.assetSlot]: {
        usdPrice,
        collateral: "0",
        debt: "0",
        asset,
        net: asset,
        usdNet,
        // Raw wei for contract calls (no precision loss)
        collateralWei: "0",
        debtWei: "0",
        assetWei: assetsWei.toString(),
      },
    };
  }

  // Common interface: tokenContract not used (vault has internal asset contract)
  async supply({ tokenContract, amount, assetDecimals, priceUsd, tokenSymbol, receiver = null, approve = true, gasFetchPromise, estimateGas = false }) {
    if (!this.signingVaultContract || !this.signingAssetContract) {
      throw new Error("[Morpho Earning] Vault or asset contract missing on provider");
    }

    return morphoSupplyVault({
      signingVaultContract: this.signingVaultContract,
      signingAssetContract: this.signingAssetContract,
      amount,
      assetDecimals,
      tokenSymbol,
      priceUsd,
      receiver,
      approve,
      gasFetchPromise,
      estimateGas,
    });
  }

  // Common interface: tokenContract not used, amount maps to sharesAmount for vault redemption
  async withdraw({ tokenContract, amount = "max", assetDecimals, priceUsd, tokenSymbol, receiver = null, gasFetchPromise, estimateGas = false }) {
    if (!this.signingVaultContract) {
      throw new Error("[Morpho Earning] Vault contract missing on provider");
    }

    // Use cached shares for "max" to avoid redundant balanceOf RPC call
    let resolvedSharesAmount = amount;
    if (amount === "max") {
      const keys = this._cacheKeys();
      const sharesEntry = this.cache.get(keys.shares);
      if (sharesEntry.valid) {
        resolvedSharesAmount = sharesEntry.value;
      }
      // If cache miss, morphoRedeemVault will fall back to balanceOf
    }

    return morphoRedeemVault({
      signingVaultContract: this.signingVaultContract,
      receiver,
      owner: receiver, // For vault redemption, owner is typically the receiver
      sharesAmount: resolvedSharesAmount,
      assetDecimals,
      tokenSymbol,
      priceUsd,
      shareDecimals: this.shareDecimals,
      gasFetchPromise,
      estimateGas,
    });
  }

  /**
   * Determine position state for this Morpho earning provider.
   * Morpho earning can only be TOKEN[01]_SUPPLY or NEUTRAL.
   * LTV parameters are unused but kept for consistent interface across providers.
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

// Apply mixin to MorphoEarningProvider
applyMixins(MorphoEarningProvider, [EarningBehavior]);

/**
 * Fetch feed decimals from Chainlink contract.
 * Called once at startup and cached - not per-trade.
 * @param {string} feedAddress - Chainlink feed address
 * @param {Object} provider - Ethers provider
 * @returns {Promise<number>} Decimals (8 for USD feeds, 18 for ratio feeds)
 */
async function fetchFeedDecimals(feedAddress, provider) {
  const contract = new ethers.Contract(feedAddress, CHAINLINK_ABI, provider);
  return Number(await contract.decimals());
}

/**
 * Get feed config with decimals.
 * Fetches decimals via RPC once at startup and caches them in the returned config.
 * @param {Object} feedConfig - { feed1, feed2 } feed addresses
 * @param {Object} provider - Ethers provider for RPC calls
 * @returns {Promise<Object|null>} { feed1, feed2, decimals: { feed1, feed2 } }
 */
async function getFeedConfigWithDecimals(feedConfig, provider) {
  if (!feedConfig) return null;

  const { feed1, feed2 } = feedConfig;

  // Fetch decimals in parallel
  const [feed1Decimals, feed2Decimals] = await Promise.all([
    feed1 ? fetchFeedDecimals(feed1, provider) : Promise.resolve(0),
    feed2 ? fetchFeedDecimals(feed2, provider) : Promise.resolve(0),
  ]);

  return { feed1, feed2, decimals: { feed1: feed1Decimals, feed2: feed2Decimals } };
}

/**
 * Look up Chainlink feed config for an asset address.
 * @param {string} chain - Chain name
 * @param {string} assetAddress - Asset address (will be lowercased)
 * @returns {Object|null} { feed1, feed2 } or null if not found
 */
function lookupAssetFeeds(chain, assetAddress) {
  const chainFeeds = chainlinkAssetFeeds[chain];
  if (!chainFeeds) return null;

  const normalizedAddress = assetAddress.toLowerCase();
  return chainFeeds[normalizedAddress] || null;
}

export function createMorphoEarningProvider({ chain, chainNumericId, vault, assetSlot, assetContract, marketRole, oracleFeeds = null, assetDecimals = 18, shareDecimals = 18 }) {
  const id = createProviderId("morpho", [chain, "vault", vault.address]);
  const signer = assetContract.runner;
  if (!signer) {
    throw new Error("[Earning] Asset contract missing signer/runner");
  }
  const signingVaultContract = new ethers.Contract(vault.address, metaMorphoAbi, signer);
  const signingAssetContract = assetContract || null;
  return new MorphoEarningProvider({
    id,
    chain,
    chainNumericId,
    market: {
      id: vault.address,
      assetSymbol: vault.asset?.symbol,
      assetAddress: vault.asset?.address,
    },
    assetSlot,
    signingVaultContract,
    signingAssetContract,
    marketRole,
    oracleFeeds,
    assetDecimals,
    shareDecimals,
  });
}

export async function createMorphoEarningProviders({ chain, tokenService }) {
  const result = [];
  const chainNumericId = chainIds[chain];

  const assets = [
    { slot: "token0", address: tokenService.getAddress('token0'), contract: tokenService.getContract('token0') },
    { slot: "token1", address: tokenService.getAddress('token1'), contract: tokenService.getContract('token1') },
  ];

  // Look up oracle feeds for each asset and fetch decimals once at startup
  const assetOracleFeeds = {};
  // Get provider from first asset contract for RPC calls
  const provider = assets[0]?.contract?.runner;
  for (const { address } of assets) {
    const feedConfig = lookupAssetFeeds(chain, address);
    if (feedConfig && provider) {
      assetOracleFeeds[address.toLowerCase()] = await getFeedConfigWithDecimals(feedConfig, provider);
      console.log(`[Earning] Loaded oracle feeds for asset ${address} (decimals fetched)`);
    }
  }

  for (const { slot, address: assetAddress, contract: assetContract } of assets) {
    try {
      const vaults = await loadMorphoVaults(assetAddress, chain);
      if (!vaults.length) {
        console.log(`[Earning] No Morpho vaults for asset ${assetAddress} on ${chain}`);
        continue;
      }

      // Get oracle feeds for this asset (already read decimals at startup)
      const oracleFeeds = assetOracleFeeds[assetAddress.toLowerCase()] || null;

      // Get asset decimals from tokenService (immutable)
      const assetDecimals = tokenService.getDecimals(slot);

      for (const vault of vaults) {
        // Fetch share decimals at startup (ERC4626 vaults, immutable)
        const vaultContract = new ethers.Contract(vault.address, ['function decimals() view returns (uint8)'], provider);
        const shareDecimals = Number(await vaultContract.decimals());

        const earningProvider = createMorphoEarningProvider({
          chain,
          chainNumericId,
          vault,
          assetSlot: slot,
          assetContract,
          oracleFeeds,
          assetDecimals,
          shareDecimals,
        });
        earningProvider.state = vault.state;
        earningProvider.vault = vault;
        result.push(earningProvider);
        console.log(`[Earning] Added Morpho vault provider ${vault.symbol || vault.address}${oracleFeeds ? ' (with oracle feeds)' : ''}`);
      }
    } catch (err) {
      console.log(`[Earning] Failed to load Morpho vaults for asset ${assetAddress} on ${chain}`);
      throw err;
    }
  }

  return result;
}
