import { ethers } from "ethers";
import { Position } from "../../services/constants.js";
import {
  BaseProvider,
  LendingBehavior,
  applyMixins,
  createProviderId,
} from "./base.js";
import { getChainlinkPriceSpecs, computeUsdPrices } from "./chainlinkPriceHelper.js";

// ─── ABIs ────────────────────────────────────────────────────

// VaultResolver — vault-level data (totals, rates, configs)
const FLUID_VAULT_RESOLVER_ABI = [
  `function getVaultEntireData(address vault_) view returns (tuple(
    address vault,
    bool isSmartCol,
    bool isSmartDebt,
    tuple(
      address liquidity,
      address factory,
      address operateImplementation,
      address adminImplementation,
      address secondaryImplementation,
      address deployer,
      address supply,
      address borrow,
      tuple(address token0, address token1) supplyToken,
      tuple(address token0, address token1) borrowToken,
      uint256 vaultId,
      uint256 vaultType,
      bytes32 supplyExchangePriceSlot,
      bytes32 borrowExchangePriceSlot,
      bytes32 userSupplySlot,
      bytes32 userBorrowSlot
    ) constantVariables,
    tuple(
      uint16 supplyRateMagnifier,
      uint16 borrowRateMagnifier,
      uint16 collateralFactor,
      uint16 liquidationThreshold,
      uint16 liquidationMaxLimit,
      uint16 withdrawalGap,
      uint16 liquidationPenalty,
      uint16 borrowFee,
      address oracle,
      uint256 oraclePriceOperate,
      uint256 oraclePriceLiquidate,
      address rebalancer,
      uint256 lastUpdateTimestamp
    ) configs,
    tuple(
      uint256 lastStoredLiquiditySupplyExchangePrice,
      uint256 lastStoredLiquidityBorrowExchangePrice,
      uint256 lastStoredVaultSupplyExchangePrice,
      uint256 lastStoredVaultBorrowExchangePrice,
      uint256 liquiditySupplyExchangePrice,
      uint256 liquidityBorrowExchangePrice,
      uint256 vaultSupplyExchangePrice,
      uint256 vaultBorrowExchangePrice,
      uint256 supplyRateLiquidity,
      uint256 borrowRateLiquidity,
      int256 supplyRateVault,
      int256 borrowRateVault,
      int256 rewardsOrFeeRateSupply,
      int256 rewardsOrFeeRateBorrow
    ) exchangePricesAndRates,
    tuple(
      uint256 totalSupplyVault,
      uint256 totalBorrowVault,
      uint256 totalSupplyLiquidityOrDex,
      uint256 totalBorrowLiquidityOrDex,
      uint256 absorbedSupply,
      uint256 absorbedBorrow
    ) totalSupplyAndBorrow,
    tuple(
      uint256 withdrawLimit,
      uint256 withdrawableUntilLimit,
      uint256 withdrawable,
      uint256 borrowLimit,
      uint256 borrowableUntilLimit,
      uint256 borrowable,
      uint256 borrowLimitUtilization,
      uint256 minimumBorrowing
    ) limitsAndAvailability,
    tuple(
      uint256 totalPositions,
      int256 topTick,
      uint256 currentBranch,
      uint256 totalBranch,
      uint256 totalBorrow,
      uint256 totalSupply,
      tuple(
        uint256 id,
        uint256 data,
        uint256 ratio,
        uint256 debtFactor,
        int256 partials,
        uint256 debtLiquidity,
        int256 baseBranchTick,
        int256 baseBranchData
      ) currentBranchState
    ) vaultState,
    tuple(
      uint256 modeWithInterest,
      uint256 supply,
      uint256 withdrawalLimit,
      uint256 lastUpdateTimestamp,
      uint256 expandPercent,
      uint256 expandDuration,
      uint256 baseWithdrawalLimit,
      bool isSupplyInterestFree
    ) liquidityUserSupplyData,
    tuple(
      uint256 modeWithInterest,
      uint256 borrow,
      uint256 borrowLimit,
      uint256 lastUpdateTimestamp,
      uint256 expandPercent,
      uint256 expandDuration,
      uint256 baseBorrowLimit,
      uint256 maxBorrowLimit,
      bool isBorrowInterestFree
    ) liquidityUserBorrowData
  ))`,
];

// VaultPositionsResolver — all positions in a specific vault (NFT-based)
const FLUID_POSITIONS_RESOLVER_ABI = [
  'function getAllVaultPositions(address vault_) view returns (tuple(uint256 nftId, address owner, uint256 supply, uint256 borrow)[])',
];

const FLUID_VAULT_RESOLVER_ADDRESS = '0xA5C3E16523eeeDDcC34706b0E6bE88b4c6EA95cC';
const FLUID_POSITIONS_RESOLVER_ADDRESS = '0xaA21a86030EAa16546A759d2d10fd3bF9D053Bc7';

// Collateral factor precision: uint16 where value / 10000 = 0-1 ratio
const CF_PRECISION = 10000;

// ─── Provider ────────────────────────────────────────────────

export class FluidLendingProvider extends BaseProvider {
  /**
   * @param {Object} params
   * @param {string} params.id - Provider ID (fluid:<chain>:<vaultAddress>)
   * @param {string} params.chain - Chain name
   * @param {string} params.vaultAddress - Fluid vault address
   * @param {string} params.supplyToken - Supply (collateral) token address
   * @param {string} params.borrowToken - Borrow (debt) token address
   * @param {string} params.collateralSlot - 'token0' or 'token1'
   * @param {number} params.supplyDecimals - Decimals for the supply token
   * @param {number} params.borrowDecimals - Decimals for the borrow token
   * @param {number} params.tradingLtv - Trading LTV (0-1)
   * @param {number} params.targetLtv - Target LTV (0-1)
   * @param {Object} params.decimals - { token0: number, token1: number }
   * @param {Object} params.tokenService - TokenService instance
   */
  constructor({
    id,
    chain,
    vaultAddress,
    supplyToken,
    borrowToken,
    collateralSlot,
    supplyDecimals,
    borrowDecimals,
    tradingLtv,
    targetLtv,
    decimals,
    tokenService,
    tokenData,
  }) {
    super({
      id,
      protocol: "fluid",
      chain,
      marketType: "lending",
    });

    this.vaultAddress = vaultAddress;
    this.supplyToken = supplyToken;
    this.borrowToken = borrowToken;
    this.collateralSlot = collateralSlot;
    this.loanSlot = collateralSlot === "token0" ? "token1" : "token0";
    this.supplyDecimals = supplyDecimals;
    this.borrowDecimals = borrowDecimals;
    this.tradingLtv = tradingLtv;
    this.targetLtv = targetLtv;
    this.tokenService = tokenService;
    this.tokenData = tokenData ?? {};
    this.nftId = 0; // Set during parseAndCacheResults when position is found
    this.executorAddress = null; // Set via setExecutorAddress() after executor is known
    this.decimals = Object.freeze({
      token0: decimals?.token0 ?? 18,
      token1: decimals?.token1 ?? 18,
    });
  }

  // ========== Cache Support ==========

  /**
   * Set the executor address for querying executor-owned NFT positions.
   * Called after FlashLoanExecutor is initialized in pairInitializer.
   * @param {string} addr - Executor contract address
   */
  setExecutorAddress(addr) {
    this.executorAddress = addr;
    console.log(`[FluidLendingProvider ${this.id}] Executor address set: ${addr}`);
    const keys = this._cacheKeys();
    this.cache.invalidate(keys.allVaultPositions);
  }

  /** @private */
  _cacheKeys() {
    return {
      allVaultPositions: `${this.id}:allVaultPositions`,
      vaultData: `${this.id}:vaultData`,
    };
  }

  /**
   * Get multicall specs for Fluid lending position data.
   * Fetches user positions (via PositionsResolver) and vault-level data (via VaultResolver).
   * @param {Object} context - { userAddress }
   * @returns {Array<Object>} Multicall specs for uncached data
   */
  getMulticallSpecs({ userAddress }) {
    const specs = [];
    const keys = this._cacheKeys();

    if (!this.cache.isValid(keys.allVaultPositions)) {
      specs.push({
        name: keys.allVaultPositions,
        target: FLUID_POSITIONS_RESOLVER_ADDRESS,
        abi: FLUID_POSITIONS_RESOLVER_ABI,
        method: 'getAllVaultPositions',
        args: [this.vaultAddress],
      });
    }

    if (!this.cache.isValid(keys.vaultData)) {
      specs.push({
        name: keys.vaultData,
        target: FLUID_VAULT_RESOLVER_ADDRESS,
        abi: FLUID_VAULT_RESOLVER_ABI,
        method: 'getVaultEntireData',
        args: [this.vaultAddress],
      });
    }

    // Chainlink USD price feeds for real USD pricing
    const { specs: chainlinkSpecs } = getChainlinkPriceSpecs(
      this.id, this.chain, this.supplyToken, this.borrowToken, this.cache
    );
    specs.push(...chainlinkSpecs);

    return specs;
  }

  /**
   * Parse multicall results and populate cache.
   * @param {Object} values - Map of spec name -> decoded value from multicall
   * @param {Object} [context] - { userAddress }
   */
  parseAndCacheResults(values, context) {
    const keys = this._cacheKeys();
    if (context?.userAddress) {
      this._lastUserAddress = context.userAddress;
    }

    if (values[keys.allVaultPositions] !== undefined) {
      this.cache.set(keys.allVaultPositions, values[keys.allVaultPositions]);
    }
    if (values[keys.vaultData] !== undefined) {
      this.cache.set(keys.vaultData, values[keys.vaultData]);
    }

    // Cache Chainlink feed results
    const { keys: clKeys } = getChainlinkPriceSpecs(this.id, this.chain, this.supplyToken, this.borrowToken, this.cache);
    for (const key of Object.values(clKeys)) {
      if (values[key] !== undefined) this.cache.set(key, values[key]);
    }
  }

  /**
   * Build position object from cached data.
   * Finds the user's position in this vault from the positions array.
   * A user can have multiple NFT positions in the same vault — we aggregate them.
   */
  readPosition() {
    const keys = this._cacheKeys();

    const vaultDataEntry = this.cache.get(keys.vaultData);

    if (!vaultDataEntry.valid) {
      throw new Error(`[FluidLendingProvider ${this.id}] Cannot build position: vault data cache incomplete`);
    }

    const vaultData = vaultDataEntry.value;

    // Reset nftId before re-reading so it always reflects current on-chain state.
    // Without this, a stale nftId from a closed position would persist and cause
    // operate() to target a non-existent NFT on the next leverage.
    this.nftId = 0;

    const allPosEntry = this.cache.get(keys.allVaultPositions);
    const allPositions = allPosEntry.valid ? allPosEntry.value : [];

    // Filter positions owned by user wallet or executor contract
    const userLower = this._lastUserAddress?.toLowerCase?.();
    const execLower = this.executorAddress?.toLowerCase?.();

    let totalSupplyWei = 0n;
    let totalBorrowWei = 0n;

    if (Array.isArray(allPositions)) {
      for (const pos of allPositions) {
        const ownerLower = (pos.owner ?? pos[1])?.toLowerCase?.();
        if (ownerLower !== userLower && ownerLower !== execLower) continue;

        const posSupply = BigInt(pos.supply ?? pos[2] ?? 0);
        const posBorrow = BigInt(pos.borrow ?? pos[3] ?? 0);
        totalSupplyWei += posSupply;
        totalBorrowWei += posBorrow;
        const posNftId = Number(pos.nftId ?? pos[0] ?? 0);
        // Only reuse NFT if it has an active position (non-zero supply or borrow).
        // Empty/closed NFTs may have corrupted state that causes operate() to revert.
        if (posNftId > 0 && (posSupply > 0n || posBorrow > 0n)) {
          this.nftId = posNftId;
        }
      }
    }

    // Format amounts using the correct decimals for supply/borrow tokens
    const collateralDecimals = this.decimals[this.collateralSlot];
    const loanDecimals = this.decimals[this.loanSlot];

    const collateralAmount = ethers.formatUnits(totalSupplyWei, collateralDecimals);
    const debtAmount = ethers.formatUnits(totalBorrowWei, loanDecimals);

    // Extract oracle price from vault data for USD estimation
    // oraclePriceOperate is collateral-to-debt price ratio from the vault's oracle
    const oraclePriceOperate = vaultData.configs?.oraclePriceOperate ?? vaultData[3]?.oraclePriceOperate ?? 0;

    const token0IsCollateral = this.collateralSlot === "token0";

    const token0Collateral = token0IsCollateral ? collateralAmount : "0";
    const token0Debt = token0IsCollateral ? "0" : debtAmount;
    const token1Collateral = token0IsCollateral ? "0" : collateralAmount;
    const token1Debt = token0IsCollateral ? debtAmount : "0";

    const token0CollateralWei = token0IsCollateral ? totalSupplyWei.toString() : "0";
    const token0DebtWei = token0IsCollateral ? "0" : totalBorrowWei.toString();
    const token1CollateralWei = token0IsCollateral ? "0" : totalSupplyWei.toString();
    const token1DebtWei = token0IsCollateral ? totalBorrowWei.toString() : "0";

    // USD prices from Chainlink feeds (real USD, not relative).
    // For tokens without Chainlink feeds, derive from counterparty + oracle ratio.
    const oracleNum = Number(oraclePriceOperate);
    const oracleRatio = (Number.isFinite(oracleNum) && oracleNum > 0)
      ? oracleNum / (10 ** (27 + this.borrowDecimals - this.supplyDecimals))
      : 0;

    const { keys: clKeys } = getChainlinkPriceSpecs(this.id, this.chain, this.supplyToken, this.borrowToken, this.cache);
    const { collateralUsdPrice, loanUsdPrice } = computeUsdPrices(this.cache, clKeys, oracleRatio, this.chain, this.supplyToken, this.borrowToken);

    const token0UsdPrice = token0IsCollateral ? collateralUsdPrice.toString() : loanUsdPrice.toString();
    const token1UsdPrice = token0IsCollateral ? loanUsdPrice.toString() : collateralUsdPrice.toString();

    const token0Net = Number(token0Collateral) - Number(token0Debt);
    const token1Net = Number(token1Collateral) - Number(token1Debt);

    return {
      token0: {
        usdPrice: token0UsdPrice,
        collateral: token0Collateral,
        debt: token0Debt,
        asset: "0",
        net: token0Net.toString(),
        usdNet: "0",
        collateralWei: token0CollateralWei,
        debtWei: token0DebtWei,
        assetWei: "0",
      },
      token1: {
        usdPrice: token1UsdPrice,
        collateral: token1Collateral,
        debt: token1Debt,
        asset: "0",
        net: token1Net.toString(),
        usdNet: "0",
        collateralWei: token1CollateralWei,
        debtWei: token1DebtWei,
        assetWei: "0",
      },
      collateralSlot: this.collateralSlot,
      loanSlot: this.loanSlot,
      // Vault oracle price for ratio-based calculations (collateral in debt token terms)
      fluidOracle: {
        oraclePriceOperate: oraclePriceOperate.toString(),
        collateralSlot: this.collateralSlot,
        loanSlot: this.loanSlot,
      },
      relativeOraclePrice: {
        price: (BigInt(oraclePriceOperate) * (10n ** BigInt(9 + this.supplyDecimals - this.borrowDecimals))).toString(),
        collateralSlot: this.collateralSlot,
        loanSlot: this.loanSlot,
      },
    };
  }

  /**
   * Check if provider has valid cached data.
   * @returns {boolean}
   */
  hasCachedPosition() {
    const keys = this._cacheKeys();
    // Only require vault data — readPosition() handles missing position arrays
    // gracefully (returns zeros). Vault data provides oracle prices even before
    // position data arrives.
    return this.cache.isValid(keys.vaultData);
  }

  /**
   * Determine position state for this Fluid lending provider.
   * @returns {string} Position enum value
   */
  determinePosition() {
    let pos;
    try {
      pos = this.readPosition();
    } catch {
      return Position.NEUTRAL;
    }
    if (!pos) return Position.NEUTRAL;

    const collateral = Number(pos[this.collateralSlot]?.collateral ?? 0);
    const debt = Number(pos[this.loanSlot]?.debt ?? 0);

    if (collateral === 0) return Position.NEUTRAL;

    return this.collateralSlot === "token0"
      ? Position.TOKEN0
      : Position.TOKEN1;
  }

  /**
   * Calculate total available liquidity in USD for the borrow token.
   * @param {string} tokenKey - 'token0' or 'token1' (the borrow token)
   * @param {string|number} tokenUsdPrice - USD price of the borrow token
   * @returns {number|null}
   */
  calculateTotalLiquidity(tokenKey, tokenUsdPrice) {
    if (this.loanSlot !== tokenKey) return null;

    const keys = this._cacheKeys();
    const vaultDataEntry = this.cache.get(keys.vaultData);
    if (!vaultDataEntry.valid) return null;

    const vaultData = vaultDataEntry.value;
    const totals = vaultData.totalSupplyAndBorrow ?? vaultData[5];
    if (!totals) return null;

    // totalSupplyVault and totalBorrowVault are in raw wei
    const totalSupplyWei = BigInt(totals.totalSupplyVault ?? totals[0] ?? 0);
    const totalBorrowWei = BigInt(totals.totalBorrowVault ?? totals[1] ?? 0);

    // Supply is in collateral decimals, borrow is in loan decimals
    // For available liquidity (what can be borrowed), we need both in loan-token terms
    // The vault's available borrow is totalSupply (in collateral) * oracle price - totalBorrow
    // But a simpler approach: use limitsAndAvailability.borrowable from the resolver
    const limits = vaultData.limitsAndAvailability ?? vaultData[6];
    if (limits) {
      const borrowable = BigInt(limits.borrowable ?? limits[5] ?? 0);
      const available = Number(ethers.formatUnits(borrowable, this.borrowDecimals));
      const price = Number(tokenUsdPrice);
      return available * price;
    }

    // Fallback: estimate from borrow side only (supply and borrow are in different token units)
    const totalBorrow = Number(ethers.formatUnits(totalBorrowWei, this.borrowDecimals));
    const available = Math.max(totalBorrow * 0.1, 0); // Conservative: assume 10% of borrow is available
    const price = Number(tokenUsdPrice);
    return available * price;
  }

  getTargetLtv(tokenKey) {
    if (this.collateralSlot !== tokenKey) {
      throw new Error("Fluid target LTV requested for unsupported collateral direction");
    }
    return Number(this.targetLtv);
  }

  getTradingLtv(tokenKey) {
    if (this.collateralSlot !== tokenKey) {
      throw new Error("Fluid trading LTV requested for unsupported collateral direction");
    }
    return Number(this.tradingLtv);
  }

  // ========== Lending Operations ==========
  // Fluid lending operations are handled on-chain by the FlashLoanExecutor
  // Solidity contract via the Fluid vault interface. These provider-level
  // stubs are for non-flash-loan operations which are not used in the current flow.

  async supplyCollateral() {
    throw new Error('Fluid direct supplyCollateral not implemented — use FlashLoanExecutor');
  }

  async withdrawCollateral() {
    throw new Error('Fluid direct withdrawCollateral not implemented — use FlashLoanExecutor');
  }

  async borrow() {
    throw new Error('Fluid direct borrow not implemented — use FlashLoanExecutor');
  }

  async repay() {
    throw new Error('Fluid direct repay not implemented — use FlashLoanExecutor');
  }
}

applyMixins(FluidLendingProvider, [LendingBehavior]);

export { FLUID_VAULT_RESOLVER_ADDRESS, FLUID_POSITIONS_RESOLVER_ADDRESS, CF_PRECISION };
