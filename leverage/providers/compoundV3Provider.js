import { ethers } from "ethers";
import { Position } from "../../services/constants.js";
import {
  BaseProvider,
  LendingBehavior,
  applyMixins,
} from "./base.js";

const COMET_ABI = [
  'function userCollateral(address account, address asset) view returns (uint128 balance, uint128 _reserved)',
  'function borrowBalanceOf(address account) view returns (uint256)',
  'function getPrice(address priceFeed) view returns (uint256)',
  'function baseToken() view returns (address)',
  'function baseTokenPriceFeed() view returns (address)',
  'function numAssets() view returns (uint8)',
  'function getAssetInfo(uint8 i) view returns (uint8 offset, address asset, address priceFeed, uint64 scale, uint64 borrowCollateralFactor, uint64 liquidateCollateralFactor, uint64 liquidationFactor, uint128 supplyCap)',
  'function totalSupply() view returns (uint256)',
  'function totalBorrow() view returns (uint256)',
  'function getSupplyRate(uint256 utilization) view returns (uint64)',
  'function getBorrowRate(uint256 utilization) view returns (uint64)',
  'function getUtilization() view returns (uint256)',
  'function supply(address asset, uint256 amount) external',
  'function withdraw(address asset, uint256 amount) external',
  'function isSupplyPaused() view returns (bool)',
  'function isWithdrawPaused() view returns (bool)',
  'function isBorrowPaused() view returns (bool)',
];

const PRICE_DECIMALS = 8;

export class CompoundV3Provider extends BaseProvider {
  constructor({
    id,
    chain,
    cometAddress,
    cometContract,
    baseToken,
    collateralToken,
    collateralSlot,
    tradingLtv,
    targetLtv,
    decimals,
    tokenService,
    tokenData,
  }) {
    super({
      id,
      protocol: "compoundV3",
      chain,
      marketType: "lending",
    });

    this.cometAddress = cometAddress;
    this.cometContract = cometContract;
    this.baseToken = baseToken;
    this.collateralToken = collateralToken;
    this.collateralSlot = collateralSlot;
    this.loanSlot = collateralSlot === "token0" ? "token1" : "token0";
    this.tradingLtv = tradingLtv;
    this.targetLtv = targetLtv;
    this.tokenService = tokenService;
    this.tokenData = tokenData;
    this.decimals = Object.freeze({
      token0: decimals?.token0 ?? 18,
      token1: decimals?.token1 ?? 18,
    });
  }

  _cacheKeys() {
    return {
      collateral: `${this.id}:collateral`,
      borrow: `${this.id}:borrow`,
      basePrice: `${this.id}:basePrice`,
      collPrice: `${this.id}:collPrice`,
      totalSupply: `${this.id}:totalSupply`,
      totalBorrow: `${this.id}:totalBorrow`,
    };
  }

  getMulticallSpecs({ userAddress }) {
    const specs = [];
    const keys = this._cacheKeys();

    if (!this.cache.isValid(keys.collateral)) {
      specs.push({
        name: keys.collateral,
        target: this.cometAddress,
        abi: COMET_ABI,
        method: 'userCollateral',
        args: [userAddress, this.collateralToken.address],
      });
    }

    if (!this.cache.isValid(keys.borrow)) {
      specs.push({
        name: keys.borrow,
        target: this.cometAddress,
        abi: COMET_ABI,
        method: 'borrowBalanceOf',
        args: [userAddress],
      });
    }

    if (!this.cache.isValid(keys.basePrice)) {
      specs.push({
        name: keys.basePrice,
        target: this.cometAddress,
        abi: COMET_ABI,
        method: 'getPrice',
        args: [this.baseToken.priceFeed],
      });
    }

    if (!this.cache.isValid(keys.collPrice)) {
      specs.push({
        name: keys.collPrice,
        target: this.cometAddress,
        abi: COMET_ABI,
        method: 'getPrice',
        args: [this.collateralToken.priceFeed],
      });
    }

    if (!this.cache.isValid(keys.totalSupply)) {
      specs.push({
        name: keys.totalSupply,
        target: this.cometAddress,
        abi: COMET_ABI,
        method: 'totalSupply',
        args: [],
      });
    }

    if (!this.cache.isValid(keys.totalBorrow)) {
      specs.push({
        name: keys.totalBorrow,
        target: this.cometAddress,
        abi: COMET_ABI,
        method: 'totalBorrow',
        args: [],
      });
    }

    return specs;
  }

  parseAndCacheResults(values, context) {
    const keys = this._cacheKeys();
    if (context?.userAddress) {
      this._lastUserAddress = context.userAddress;
    }

    for (const key of Object.values(keys)) {
      if (values[key] !== undefined) {
        this.cache.set(key, values[key]);
      }
    }
  }

  readPosition() {
    const keys = this._cacheKeys();

    const collEntry = this.cache.get(keys.collateral);
    const borrowEntry = this.cache.get(keys.borrow);
    const basePriceEntry = this.cache.get(keys.basePrice);
    const collPriceEntry = this.cache.get(keys.collPrice);

    if (!collEntry.valid || !borrowEntry.valid || !basePriceEntry.valid || !collPriceEntry.valid) {
      throw new Error(`[CompoundV3Provider ${this.id}] Cannot build position: cache incomplete`);
    }

    const collateralWei = BigInt(collEntry.value.balance ?? collEntry.value[0] ?? 0);
    const borrowWei = BigInt(borrowEntry.value);

    // Compound's getPrice() returns prices relative to the base asset.
    // basePriceFeed gives base/USD; collateral feeds give collateral/base.
    // Multiply to get collateral/USD.
    const basePriceUsd = Number(basePriceEntry.value) / 10 ** PRICE_DECIMALS;
    const collPriceInBase = Number(collPriceEntry.value) / 10 ** PRICE_DECIMALS;
    const collPriceUsd = collPriceInBase * basePriceUsd;

    const collateralDecimals = this.decimals[this.collateralSlot];
    const loanDecimals = this.decimals[this.loanSlot];

    const collateralAmount = ethers.formatUnits(collateralWei, collateralDecimals);
    const debtAmount = ethers.formatUnits(borrowWei, loanDecimals);

    const token0IsCollateral = this.collateralSlot === "token0";

    const token0Collateral = token0IsCollateral ? collateralAmount : "0";
    const token0Debt = token0IsCollateral ? "0" : debtAmount;
    const token0Usd = token0IsCollateral ? collPriceUsd.toString() : basePriceUsd.toString();
    const token1Collateral = token0IsCollateral ? "0" : collateralAmount;
    const token1Debt = token0IsCollateral ? debtAmount : "0";
    const token1Usd = token0IsCollateral ? basePriceUsd.toString() : collPriceUsd.toString();

    const token0Net = Number(token0Collateral) - Number(token0Debt);
    const token1Net = Number(token1Collateral) - Number(token1Debt);
    const token0UsdNet = token0Net * Number(token0Usd);
    const token1UsdNet = token1Net * Number(token1Usd);

    const token0CollateralWei = token0IsCollateral ? collateralWei.toString() : "0";
    const token0DebtWei = token0IsCollateral ? "0" : borrowWei.toString();
    const token1CollateralWei = token0IsCollateral ? "0" : collateralWei.toString();
    const token1DebtWei = token0IsCollateral ? borrowWei.toString() : "0";

    return {
      token0: {
        usdPrice: token0Usd,
        collateral: token0Collateral,
        debt: token0Debt,
        asset: "0",
        net: token0Net.toString(),
        usdNet: token0UsdNet.toString(),
        collateralWei: token0CollateralWei,
        debtWei: token0DebtWei,
        assetWei: "0",
      },
      token1: {
        usdPrice: token1Usd,
        collateral: token1Collateral,
        debt: token1Debt,
        asset: "0",
        net: token1Net.toString(),
        usdNet: token1UsdNet.toString(),
        collateralWei: token1CollateralWei,
        debtWei: token1DebtWei,
        assetWei: "0",
      },
      collateralSlot: this.collateralSlot,
      loanSlot: this.loanSlot,
      relativeOraclePrice: {
        price: (BigInt(collPriceEntry.value) * (10n ** 28n)).toString(),
        collateralSlot: this.collateralSlot,
        loanSlot: this.loanSlot,
      },
    };
  }

  hasCachedPosition() {
    const keys = this._cacheKeys();
    return this.cache.isValid(keys.collateral) &&
           this.cache.isValid(keys.borrow) &&
           this.cache.isValid(keys.basePrice) &&
           this.cache.isValid(keys.collPrice);
  }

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

  calculateTotalLiquidity(tokenKey, tokenUsdPrice) {
    if (this.loanSlot !== tokenKey) return null;

    const keys = this._cacheKeys();
    const totalSupplyEntry = this.cache.get(keys.totalSupply);
    const totalBorrowEntry = this.cache.get(keys.totalBorrow);

    if (!totalSupplyEntry.valid || !totalBorrowEntry.valid) return null;

    const loanDecimals = this.decimals[this.loanSlot];
    const supply = Number(ethers.formatUnits(totalSupplyEntry.value, loanDecimals));
    const borrow = Number(ethers.formatUnits(totalBorrowEntry.value, loanDecimals));
    const available = supply - borrow;
    const price = Number(tokenUsdPrice);
    return available * price;
  }

  getTargetLtv(tokenKey) {
    if (this.collateralSlot !== tokenKey) {
      throw new Error("CompoundV3 target LTV requested for unsupported collateral direction");
    }
    return Number(this.targetLtv);
  }

  getTradingLtv(tokenKey) {
    if (this.collateralSlot !== tokenKey) {
      throw new Error("CompoundV3 trading LTV requested for unsupported collateral direction");
    }
    return Number(this.tradingLtv);
  }

  /**
   * Supply collateral to the Comet contract.
   * @param {Object} params
   * @param {BigInt|string} params.amount - Amount to supply (wei)
   * @returns {Promise<Object>} Transaction receipt
   */
  async supplyCollateral({ amount }) {
    const tx = await this.cometContract.supply(this.collateralToken.address, amount);
    return tx.wait();
  }

  /**
   * Withdraw collateral from the Comet contract.
   * @param {Object} params
   * @param {BigInt|string} params.amount - Amount to withdraw (wei)
   * @returns {Promise<Object>} Transaction receipt
   */
  async withdrawCollateral({ amount }) {
    const tx = await this.cometContract.withdraw(this.collateralToken.address, amount);
    return tx.wait();
  }

  /**
   * Borrow base token from the Comet contract (borrowing = withdrawing base).
   * @param {Object} params
   * @param {BigInt|string} params.amount - Amount to borrow (wei)
   * @returns {Promise<Object>} Transaction receipt
   */
  async borrow({ amount }) {
    const tx = await this.cometContract.withdraw(this.baseToken.address, amount);
    return tx.wait();
  }

  /**
   * Repay borrowed base token to the Comet contract (repaying = supplying base).
   * @param {Object} params
   * @param {BigInt|string} params.amount - Amount to repay (wei)
   * @returns {Promise<Object>} Transaction receipt
   */
  async repay({ amount }) {
    const tx = await this.cometContract.supply(this.baseToken.address, amount);
    return tx.wait();
  }
}

applyMixins(CompoundV3Provider, [LendingBehavior]);

export { COMET_ABI };
