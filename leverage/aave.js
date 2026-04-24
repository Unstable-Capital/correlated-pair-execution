import { ethers } from "ethers";
import { address } from "../config/addresses.js";
import { chainId } from "../config/chains.js";
import { aavePoolProxyImplAbi, erc20Abi, aaveAddressesProviderAbi, aavePoolDataProviderAbi, aavePriceOracleAbi, aaveReserveInterestRateStrategyAbi, getGasLimit } from "../config/index.js";
import { executeSwap } from "../aggregator/swapUtils.js";
import { TradeDirection } from "../services/swap/swapConstants.js";
import { retry } from "../services/retry.js";
import { logTrade, logStructured } from "../services/logger.js";
import { buildGasFeeOverrides } from "../services/utils.js";

const RAY = 1e27;

// Gas buffer percentage for Aave pool operations (as BigInt for precision)
// Aave uses proxy/delegate call patterns that can cause gas estimation to be inaccurate
// Only used when gas estimation is enabled
// 130n = 130% = 1.3x buffer
const AAVE_GAS_BUFFER_PERCENT = 130n;

/**
 * Initialize Aave contracts for a given pool proxy address
 * @param {string} poolProxyAddress - Aave pool proxy address
 * @param {Object} provider - Ethers provider instance
 * @param {string|null} token0Address - token0 address to fetch reserve LTVs
 * @param {string|null} token1Address - token1 address to fetch reserve LTVs
 * @returns {Promise<Object>} Object containing all Aave contract instances and token LTVs
 */
export async function initializeAaveContracts(poolProxyAddress, provider, token0Address, token1Address) {
  try {
    // Get Aave pool contract
    const aavePool = new ethers.Contract(poolProxyAddress, aavePoolProxyImplAbi, provider);

    // Get addresses provider from pool contract
    const addressesProviderAddress = await retry(() => aavePool.ADDRESSES_PROVIDER(), {
      label: '[Aave Init] ADDRESSES_PROVIDER'
    });
    const addressesProvider = new ethers.Contract(addressesProviderAddress, aaveAddressesProviderAbi, provider);

    // Get interest rate strategy contract
    const reserveInterestRateStrategyAddress = await retry(() => aavePool.RESERVE_INTEREST_RATE_STRATEGY(), {
      label: '[Aave Init] RESERVE_INTEREST_RATE_STRATEGY'
    });
    const reserveInterestRateStrategy = new ethers.Contract(reserveInterestRateStrategyAddress, aaveReserveInterestRateStrategyAbi, provider);

    // Get oracle and data provider addresses
    const oracleAddress = await retry(() => addressesProvider.getPriceOracle(), {
      label: '[Aave Init] getPriceOracle'
    });
    const dataProviderAddress = await retry(() => addressesProvider.getPoolDataProvider(), {
      label: '[Aave Init] getPoolDataProvider'
    });

    // Create oracle and data provider contracts
    const oracle = new ethers.Contract(oracleAddress, aavePriceOracleAbi, provider);
    const dataProvider = new ethers.Contract(dataProviderAddress, aavePoolDataProviderAbi, provider);

    // Fetch LTVs, usage ratios, and reserve totals for provided token addresses
    const token0Res = await retry(() => dataProvider.getReserveConfigurationData(token0Address), {
      label: '[Aave Init] getReserveConfigurationData(token0)'
    });
    const token1Res = await retry(() => dataProvider.getReserveConfigurationData(token1Address), {
      label: '[Aave Init] getReserveConfigurationData(token1)'
    });
    const token0OptimalUsage = await retry(() => reserveInterestRateStrategy.getOptimalUsageRatio(token0Address), {
      label: '[Aave Init] getOptimalUsageRatio(token0)'
    });
    const token1OptimalUsage = await retry(() => reserveInterestRateStrategy.getOptimalUsageRatio(token1Address), {
      label: '[Aave Init] getOptimalUsageRatio(token1)'
    });
    const token0ReserveTotals = await retry(() => dataProvider.getReserveData(token0Address), {
      label: '[Aave Init] getReserveData(token0)'
    });
    const token1ReserveTotals = await retry(() => dataProvider.getReserveData(token1Address), {
      label: '[Aave Init] getReserveData(token1)'
    });

    const token0Supply = Number(
      ethers.formatUnits(token0ReserveTotals.totalAToken, token0Res.decimals)
    );
    const token0Borrow = Number(
      ethers.formatUnits(
        token0ReserveTotals.totalVariableDebt,
        token0Res.decimals
      )
    );
    const token1Supply = Number(
      ethers.formatUnits(token1ReserveTotals.totalAToken, token1Res.decimals)
    );
    const token1Borrow = Number(
      ethers.formatUnits(
        token1ReserveTotals.totalVariableDebt,
        token1Res.decimals
      )
    );

    const token0SupplyApy = Number(token0ReserveTotals.liquidityRate) / RAY;
    const token1SupplyApy = Number(token1ReserveTotals.liquidityRate) / RAY;
    const token0BorrowApy = Number(token0ReserveTotals.variableBorrowRate) / RAY;
    const token1BorrowApy = Number(token1ReserveTotals.variableBorrowRate) / RAY;

    const tokenData = {
      token0: {
        address: token0Address,
        borrowLtv: Number(token0Res.ltv),
        liquidationLtv: Number(token0Res.liquidationThreshold),
        borrowingEnabled: Boolean(token0Res.borrowingEnabled),
        isActive: Boolean(token0Res.isActive),
        isFrozen: Boolean(token0Res.isFrozen),
        // optimalUsageRatio is returned as a ray (1e27)
        optimalUsageRatio: Number(token0OptimalUsage) / 1e27,
        decimals: Number(token0Res.decimals),
        totalSupply: token0Supply,
        totalBorrow: token0Borrow,
        supplyApy: token0SupplyApy,
        borrowApy: token0BorrowApy,
      },
      token1: {
        address: token1Address,
        borrowLtv: Number(token1Res.ltv),
        liquidationLtv: Number(token1Res.liquidationThreshold),
        borrowingEnabled: Boolean(token1Res.borrowingEnabled),
        isActive: Boolean(token1Res.isActive),
        isFrozen: Boolean(token1Res.isFrozen),
        // optimalUsageRatio is returned as a ray (1e27)
        optimalUsageRatio: Number(token1OptimalUsage) / 1e27,
        decimals: Number(token1Res.decimals),
        totalSupply: token1Supply,
        totalBorrow: token1Borrow,
        supplyApy: token1SupplyApy,
        borrowApy: token1BorrowApy,
      }
    };

    return {
      contracts: {
        pool: aavePool,
        addressesProvider: addressesProvider,
        oracle: oracle,
        dataProvider: dataProvider
      },
      addresses: {
        poolProxy: poolProxyAddress,
        addressesProvider: addressesProviderAddress,
        oracle: oracleAddress,
        dataProvider: dataProviderAddress
      },
      tokenData
    };
  } catch (error) {
    console.error('[Aave Init] Failed to initialize Aave contracts');
    throw error;
  }
}

/**
 * Supply tokens to Aave with optional approval.
 * @param {Object} params
 * @param {import('ethers').Contract} params.signingSupplyTokenContract - Token contract connected to the signer.
 * @param {import('ethers').Contract} params.signingAavePool - Pool contract connected to the signer.
 * @param {string|number} params.amount - Human-readable amount (e.g. "0.1").
 * @param {number} params.assetDecimals - Token decimals used to convert to wei.
 * @param {number|string} params.priceUsd - Spot price for logging.
 * @param {string} params.tokenSymbol - Symbol for logging.
 * @param {boolean} [params.approve=true] - Whether to approve before supplying.
 * @param {number} [params.referralCode=0] - Aave referral code.
 * @param {boolean} [params.estimateGas=false] - Whether to estimate gas (true) or use fixed limits (false).
 * @returns {Promise<string>} Transaction hash of the last confirmed tx.
 */
export async function aaveSupply({
  signingSupplyTokenContract,
  signingAavePool,
  amount,
  assetDecimals,
  priceUsd,
  tokenSymbol,
  approve = true,
  referralCode = 0,
  estimateGas = false,
  gasFetchPromise = null,
}) {
  // Convert amount to wei using provided decimals
  const amountInWei = ethers.parseUnits(amount.toString(), assetDecimals);
  
  console.log(`[Aave Supply] Token decimals: ${assetDecimals}`);
  console.log(`[Aave Supply] Input amount: ${amount}`);
  console.log(`[Aave Supply] Amount in wei: ${amountInWei.toString()}`);

  let lastHash = '';

  // Build common tx options (fee data) to use for all transactions
  const baseTxOptions = await buildGasFeeOverrides(gasFetchPromise);

  try {
    // Step 1: Approve token spending (if needed)
    if (approve) {
      console.log('[Aave Supply] Approving token spending...');
      const approveGasLimit = getGasLimit('approve', estimateGas);
      const approveTxOptions = approveGasLimit ? { ...baseTxOptions, gasLimit: approveGasLimit } : { ...baseTxOptions };
      const approveTx = await signingSupplyTokenContract.approve(signingAavePool.target, amountInWei, approveTxOptions);
      console.log('[Aave Supply] Approval transaction sent:', approveTx.hash);

      // Wait for approval confirmation
      const approveReceipt = await approveTx.wait();
      console.log('[Aave Supply] Approval confirmed in block:', approveReceipt.blockNumber);
      lastHash = approveReceipt.hash;
    }

    // Step 2: Supply tokens to Aave
    console.log('[Aave Supply] Supplying tokens to Aave...');
    const signerAddress = signingAavePool.runner.address;

    // Determine gas limit: use fixed limit or estimate
    let gasLimit = getGasLimit('aaveSupply', estimateGas);
    if (!gasLimit) {
      // Estimate gas with buffer for Aave's proxy pattern
      const estimated = await signingAavePool.supply.estimateGas(signingSupplyTokenContract.target, amountInWei, signerAddress, referralCode);
      // Apply buffer using BigInt arithmetic to avoid precision loss
      gasLimit = (BigInt(estimated) * AAVE_GAS_BUFFER_PERCENT) / 100n;
      console.log(`[Aave Supply] Gas estimate: ${estimated}, with buffer: ${gasLimit}`);
    } else {
      console.log(`[Aave Supply] Using fixed gas limit: ${gasLimit}`);
    }

    // Build transaction overrides with pre-fetched gas data (if available)
    const txOverrides = { ...baseTxOptions, gasLimit };

    const supplyTx = await signingAavePool.supply(signingSupplyTokenContract.target, amountInWei, signerAddress, referralCode, txOverrides);
    console.log('[Aave Supply] Supply transaction sent:', supplyTx.hash);

    // Wait for supply confirmation
    const supplyReceipt = await supplyTx.wait();
    console.log('[Aave Supply] Supply confirmed in block:', supplyReceipt.blockNumber);
    lastHash = supplyReceipt.hash;
    logStructured('TX_CONFIRMED', {
      txHash: supplyTx.hash,
      confirmedBlock: supplyReceipt.blockNumber,
      gasUsed: supplyReceipt.gasUsed?.toString(),
      effectiveGasPrice: supplyReceipt.effectiveGasPrice?.toString(),
      status: supplyReceipt.status,
      operation: 'aaveSupply',
      tokenSymbol,
      amount: String(amount),
    });

    const usd = (Number(amount) * Number(priceUsd)).toFixed(2);
    const msg = `[Aave Supply] ${amount} ${tokenSymbol} ($${usd}) supplied`;
    console.log(msg);
    logTrade(msg);
    return lastHash;
    
  } catch (error) {
    console.error('[Aave Supply] Error with last successful transaction hash:', lastHash || 'None');
    throw error;
  }
}

/**
 * Withdraw tokens from Aave.
 * @param {Object} params
 * @param {import('ethers').Contract} params.withdrawTokenContract - Token contract bound to the signer.
 * @param {import('ethers').Contract} params.signingAavePool - Pool contract bound to the signer.
 * @param {string|number} params.amount - Human-readable amount or "max".
 * @param {number} params.assetDecimals - Token decimals for parsing.
 * @param {number|string} params.priceUsd - Spot price for logging.
 * @param {string} params.tokenSymbol - Symbol for logging.
 * @param {string|null} [params.to] - Optional recipient (defaults to signer).
 * @param {boolean} [params.estimateGas=false] - Whether to estimate gas (true) or use fixed limits (false).
 * @returns {Promise<string>} Transaction hash.
 */
export async function aaveWithdraw({
  withdrawTokenContract,
  signingAavePool,
  amount,
  assetDecimals,
  priceUsd,
  tokenSymbol,
  to = null,
  estimateGas = false,
  gasFetchPromise = null,
}) {
  // Default to signer address if no 'to' address specified
  const signerAddress = signingAavePool.runner.address;
  const withdrawTo = to || signerAddress;

  // Determine the amount to withdraw
  let amountInWei;
  if (amount === "max" || amount === "MAX") {
    // Use max uint256 value for full withdrawal
    amountInWei = ethers.MaxUint256;
    console.log(`[Aave Withdraw] Withdrawing maximum amount (full balance)`);
  } else {
    // Convert amount to wei using provided decimals
    amountInWei = ethers.parseUnits(amount.toString(), assetDecimals);
    console.log(`[Aave Withdraw] Token decimals: ${assetDecimals}`);
    console.log(`[Aave Withdraw] Input amount: ${amount}`);
    console.log(`[Aave Withdraw] Amount in wei: ${amountInWei.toString()}`);
  }
  
  console.log(`[Aave Withdraw] Withdrawing to: ${withdrawTo}`);

  // Validate required contract parameters
  if (!withdrawTokenContract) {
    throw new Error('[Aave Withdraw] withdrawTokenContract is required');
  }
  // ethers v6 uses .target, v5 uses .address - check both (object already validated above)
  const tokenAddress = withdrawTokenContract.target ?? withdrawTokenContract.address;
  if (!tokenAddress) {
    throw new Error('[Aave Withdraw] withdrawTokenContract has no .target or .address property');
  }

  if (!signingAavePool) {
    throw new Error('[Aave Withdraw] signingAavePool is required');
  }
  // ethers v6 uses .target, v5 uses .address - check both (object already validated above)
  const poolAddress = signingAavePool.target ?? signingAavePool.address;
  if (!poolAddress) {
    throw new Error('[Aave Withdraw] signingAavePool has no .target or .address property');
  }

  // Debug: Log actual values being passed to withdraw
  console.log(`[Aave Withdraw] Token address: ${tokenAddress}`);
  console.log(`[Aave Withdraw] Pool address: ${poolAddress}`);

  let lastHash = '';
  try {
    // Withdraw tokens from Aave (no approval needed for withdrawals)
    console.log('[Aave Withdraw] Withdrawing tokens from Aave...');

    // Determine gas limit: use fixed limit or estimate
    let gasLimit = getGasLimit('aaveWithdraw', estimateGas);
    if (!gasLimit) {
      // Estimate gas with buffer for Aave's proxy pattern
      const estimated = await signingAavePool.withdraw.estimateGas(tokenAddress, amountInWei, withdrawTo);
      // Apply buffer using BigInt arithmetic to avoid precision loss
      gasLimit = (BigInt(estimated) * AAVE_GAS_BUFFER_PERCENT) / 100n;
      console.log(`[Aave Withdraw] Gas estimate: ${estimated}, with buffer: ${gasLimit}`);
    } else {
      console.log(`[Aave Withdraw] Using fixed gas limit: ${gasLimit}`);
    }

    // Build transaction overrides with pre-fetched gas data (avoids redundant RPC calls)
    const gasFeeOverrides = await buildGasFeeOverrides(gasFetchPromise);
    const txOverrides = { ...gasFeeOverrides, gasLimit };

    const withdrawTx = await signingAavePool.withdraw(tokenAddress, amountInWei, withdrawTo, txOverrides);
    console.log('[Aave Withdraw] Withdraw transaction sent:', withdrawTx.hash);
    
    // Wait for withdrawal confirmation
    const withdrawReceipt = await withdrawTx.wait();
    console.log('[Aave Withdraw] Withdrawal confirmed in block:', withdrawReceipt.blockNumber);
    lastHash = withdrawReceipt.hash;
    logStructured('TX_CONFIRMED', {
      txHash: withdrawTx.hash,
      confirmedBlock: withdrawReceipt.blockNumber,
      gasUsed: withdrawReceipt.gasUsed?.toString(),
      effectiveGasPrice: withdrawReceipt.effectiveGasPrice?.toString(),
      status: withdrawReceipt.status,
      operation: 'aaveWithdraw',
      tokenSymbol,
      amount: String(amount),
    });

    const isMax = amount === 'max' || amount === 'MAX';
    const usd = !isMax ? (Number(amount) * Number(priceUsd)).toFixed(2) : 'unknown';
    const msg = `[Aave Withdraw] ${amount} ${tokenSymbol} ($${usd}) withdrawn`;
    console.log(msg);
    logTrade(msg);
    return withdrawReceipt.hash;
    
  } catch (error) {
    console.error('[Aave Withdraw] Error with last successful transaction hash:', lastHash || 'None');
    throw error;
  }
}

/**
 * Borrow tokens from Aave.
 * @param {Object} params
 * @param {import('ethers').Contract} params.borrowTokenContract - Token contract bound to the signer.
 * @param {import('ethers').Contract} params.signingAavePool - Pool contract bound to the signer.
 * @param {string|number} params.amount - Human-readable amount.
 * @param {number} params.assetDecimals - Token decimals for parsing.
 * @param {number|string} params.priceUsd - Spot price for logging.
 * @param {string} params.tokenSymbol - Symbol for logging.
 * @param {number} [params.interestRateMode=2] - 1 = stable, 2 = variable.
 * @param {number} [params.referralCode=0] - Aave referral code.
 * @param {string|null} [params.onBehalfOf] - Override borrower address (defaults to signer).
 * @param {boolean} [params.estimateGas=false] - Whether to estimate gas (true) or use fixed limits (false).
 * @returns {Promise<string>} Transaction hash.
 */
export async function aaveBorrow({
  borrowTokenContract,
  signingAavePool,
  amount,
  assetDecimals,
  priceUsd,
  tokenSymbol,
  interestRateMode = 2, // TODO: is 1 for stable and 2 for variable? Need to understand this better
  referralCode = 0,
  onBehalfOf = null,
  estimateGas = false,
}) {
  // Default to signer address if no onBehalfOf address specified
  const signerAddress = signingAavePool.runner.address;
  const borrowOnBehalfOf = onBehalfOf || signerAddress;

  // Convert amount to wei using provided decimals
  const amountInWei = ethers.parseUnits(amount.toString(), assetDecimals);
  
  console.log(`[Aave Borrow] Token decimals: ${assetDecimals}`);
  console.log(`[Aave Borrow] Input amount: ${amount}`);
  console.log(`[Aave Borrow] Amount in wei: ${amountInWei.toString()}`);
  console.log(`[Aave Borrow] Interest rate mode: ${interestRateMode === 1 ? 'Stable' : 'Variable'}`);
  console.log(`[Aave Borrow] Borrowing on behalf of: ${borrowOnBehalfOf}`);

  let lastHash = '';
  try {
    // Borrow tokens from Aave (no approval needed for borrowing)
    console.log('[Aave Borrow] Borrowing tokens from Aave...');

    // Determine gas limit: use fixed limit or estimate
    let gasLimit = getGasLimit('aaveBorrow', estimateGas);
    if (!gasLimit) {
      // Estimate gas with buffer for Aave's proxy pattern
      const estimated = await signingAavePool.borrow.estimateGas(borrowTokenContract.target, amountInWei, interestRateMode, referralCode, borrowOnBehalfOf);
      // Apply buffer using BigInt arithmetic to avoid precision loss
      gasLimit = (BigInt(estimated) * AAVE_GAS_BUFFER_PERCENT) / 100n;
      console.log(`[Aave Borrow] Gas estimate: ${estimated}, with buffer: ${gasLimit}`);
    } else {
      console.log(`[Aave Borrow] Using fixed gas limit: ${gasLimit}`);
    }

    const borrowTx = await signingAavePool.borrow(borrowTokenContract.target, amountInWei, interestRateMode, referralCode, borrowOnBehalfOf, { gasLimit });
    console.log('[Aave Borrow] Borrow transaction sent:', borrowTx.hash);
    
    // Wait for borrow confirmation
    const borrowReceipt = await borrowTx.wait();
    console.log('[Aave Borrow] Borrow confirmed in block:', borrowReceipt.blockNumber);
    lastHash = borrowReceipt.hash;

    const usd = (Number(amount) * Number(priceUsd)).toFixed(2);
    const msg = `[Aave Borrow] ${amount} ${tokenSymbol} ($${usd}) borrowed`;
    console.log(msg);
    logTrade(msg);
    return borrowReceipt.hash;
    
  } catch (error) {
    console.error('[Aave Borrow] Error with last successful transaction hash:', lastHash || 'None');
    throw error;
  }
}

/**
 * Repay borrowed tokens to Aave.
 * @param {Object} params
 * @param {import('ethers').Contract} params.signingRepayTokenContract - Token contract bound to the signer.
 * @param {import('ethers').Contract} params.signingAavePool - Pool contract bound to the signer.
 * @param {string|number} [params.amount='max'] - Human-readable amount or "max".
 * @param {number} params.assetDecimals - Token decimals for parsing.
 * @param {number|string} params.priceUsd - Spot price for logging.
 * @param {string} params.tokenSymbol - Symbol for logging.
 * @param {number} [params.interestRateMode=2] - 1 = stable, 2 = variable.
 * @param {string|null} [params.onBehalfOf] - Override borrower address (defaults to signer).
 * @param {boolean} [params.approve=true] - Whether to approve before repaying.
 * @param {boolean} [params.estimateGas=false] - Whether to estimate gas (true) or use fixed limits (false).
 * @returns {Promise<string>} Transaction hash.
 */
export async function aaveRepay({
  signingRepayTokenContract,
  signingAavePool,
  amount = "max", // Default to max repayment
  assetDecimals,
  priceUsd,
  tokenSymbol,
  interestRateMode = 2, // 1 = stable, 2 = variable
  onBehalfOf = null,
  approve = true,
  estimateGas = false,
}) {
  // Default to signer address if no onBehalfOf address specified
  const signerAddress = signingAavePool.runner.address;
  const repayOnBehalfOf = onBehalfOf || signerAddress;

  // Determine the amount to repay
  let amountInWei;
  if (amount === "max" || amount === "MAX") {
    // Use max uint256 value for full repayment
    amountInWei = ethers.MaxUint256;
    console.log(`[Aave Repay] Repaying maximum amount (full debt)`);
  } else {
    // Convert amount to wei using provided decimals
    amountInWei = ethers.parseUnits(amount.toString(), assetDecimals);
    console.log(`[Aave Repay] Token decimals: ${assetDecimals}`);
    console.log(`[Aave Repay] Input amount: ${amount}`);
    console.log(`[Aave Repay] Amount in wei: ${amountInWei.toString()}`);
  }
  
  console.log(`[Aave Repay] Interest rate mode: ${interestRateMode === 1 ? 'Stable' : 'Variable'}`);
  console.log(`[Aave Repay] Repaying on behalf of: ${repayOnBehalfOf}`);

  let lastHash = '';
  try {
    // Repay tokens to Aave (approval needed for the token being repaid)
    console.log('[Aave Repay] Repaying tokens to Aave...');
    
    // First approve the pool to spend the tokens for repayment
    if (approve) {
      console.log('[Aave Repay] Approving token spending for repayment...');
      const approveTx = await signingRepayTokenContract.approve(signingAavePool.target, amountInWei);
      console.log('[Aave Repay] Approval transaction sent:', approveTx.hash);
      
      // Wait for approval confirmation
      const approveReceipt = await approveTx.wait();
      console.log('[Aave Repay] Approval confirmed in block:', approveReceipt.blockNumber);
    }

    // Now execute the repayment
    console.log('[Aave Repay] Executing repayment...');

    // Determine gas limit: use fixed limit or estimate
    let gasLimit = getGasLimit('aaveRepay', estimateGas);
    if (!gasLimit) {
      // Estimate gas with buffer for Aave's proxy pattern
      const estimated = await signingAavePool.repay.estimateGas(signingRepayTokenContract.target, amountInWei, interestRateMode, repayOnBehalfOf);
      // Apply buffer using BigInt arithmetic to avoid precision loss
      gasLimit = (BigInt(estimated) * AAVE_GAS_BUFFER_PERCENT) / 100n;
      console.log(`[Aave Repay] Gas estimate: ${estimated}, with buffer: ${gasLimit}`);
    } else {
      console.log(`[Aave Repay] Using fixed gas limit: ${gasLimit}`);
    }

    const repayTx = await signingAavePool.repay(signingRepayTokenContract.target, amountInWei, interestRateMode, repayOnBehalfOf, { gasLimit });
    console.log('[Aave Repay] Repay transaction sent:', repayTx.hash);
    
    // Wait for repay confirmation
    const repayReceipt = await repayTx.wait();
    console.log('[Aave Repay] Repay confirmed in block:', repayReceipt.blockNumber);
    lastHash = repayReceipt.hash;

    const isMax = amount === 'max' || amount === 'MAX';
    const usd = !isMax ? (Number(amount) * Number(priceUsd)).toFixed(2) : 'unknown';
    const msg = `[Aave Repay] ${amount} ${tokenSymbol} ($${usd}) repaid`;
    console.log(msg);
    logTrade(msg);
    return repayReceipt.hash;
    
  } catch (error) {
    console.error('[Aave Repay] Error with last successful transaction hash:', lastHash || 'None');
    throw error;
  }
}
