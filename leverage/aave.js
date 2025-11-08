import { ethers } from "ethers";
import { address } from "../config/addressConfig.js";
import { chainId } from "../config/chainIdConfig.js";
import { aavePoolProxyImplAbi, erc20Abi, aaveAddressesProviderAbi, aavePoolDataProviderAbi, aavePriceOracleAbi } from "../config/rpcConfig.js";
import { executeSwap, TradeDirection } from "../aggregator/swapUtils.js";
import { retry } from "../services/retry.js";
import { logTrade } from "../services/logger.js";

/**
 * Initialize Aave contracts for a given pool proxy address
 * @param {string} poolProxyAddress - Aave pool proxy address
 * @param {Object} provider - Ethers provider instance
 * @param {string|null} token1Address - Optional token1 address to fetch reserve LTVs
 * @param {string|null} token2Address - Optional token2 address to fetch reserve LTVs
 * @returns {Promise<Object>} Object containing all Aave contract instances and optional token LTVs
 */
export async function initializeAaveContracts(poolProxyAddress, provider, token1Address = null, token2Address = null) {
  try {
    // Get Aave pool contract
    const aavePool = new ethers.Contract(poolProxyAddress, aavePoolProxyImplAbi, provider);

    // Get addresses provider from pool contract
    const addressesProviderAddress = await retry(() => aavePool.ADDRESSES_PROVIDER(), {
      onRetry: (err, attempt) => console.error(`[Aave Init] ADDRESSES_PROVIDER retry ${attempt}:`, err?.message || err)
    });
    const addressesProvider = new ethers.Contract(addressesProviderAddress, aaveAddressesProviderAbi, provider);

    // Get oracle and data provider addresses
    const oracleAddress = await retry(() => addressesProvider.getPriceOracle(), {
      onRetry: (err, attempt) => console.error(`[Aave Init] getPriceOracle retry ${attempt}:`, err?.message || err)
    });
    const dataProviderAddress = await retry(() => addressesProvider.getPoolDataProvider(), {
      onRetry: (err, attempt) => console.error(`[Aave Init] getPoolDataProvider retry ${attempt}:`, err?.message || err)
    });

    // Create oracle and data provider contracts
    const oracle = new ethers.Contract(oracleAddress, aavePriceOracleAbi, provider);
    const dataProvider = new ethers.Contract(dataProviderAddress, aavePoolDataProviderAbi, provider);

    // Optionally fetch LTVs for provided token addresses
    let tokenLtvs = null;
    try {
      const token1Res = token1Address
        ? await retry(() => dataProvider.getReserveConfigurationData(token1Address), {
            onRetry: (err, attempt) => console.error(`[Aave Init] getReserveConfigurationData(token1) retry ${attempt}:`, err?.message || err)
          })
        : null;
      const token2Res = token2Address
        ? await retry(() => dataProvider.getReserveConfigurationData(token2Address), {
            onRetry: (err, attempt) => console.error(`[Aave Init] getReserveConfigurationData(token2) retry ${attempt}:`, err?.message || err)
          })
        : null;

      tokenLtvs = {
        token1: token1Res ? {
          address: token1Address,
          borrowLtv: Number(token1Res.ltv),
          liquidationLtv: Number(token1Res.liquidationThreshold)
        } : null,
        token2: token2Res ? {
          address: token2Address,
          borrowLtv: Number(token2Res.ltv),
          liquidationLtv: Number(token2Res.liquidationThreshold)
        } : null
      };
    } catch (ltvErr) {
      console.error('[Aave Init] Failed to fetch reserve configuration data');
      throw ltvErr;
    }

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
      tokenLtvs
    };
  } catch (error) {
    console.error('[Aave Init] Failed to initialize Aave contracts');
    throw error;
  }
}

/**
 * Supply tokens to Aave with optional approval
 * @param {Object} params
 * @param {string} params.asset - Token address to supply
 * @param {string|number} params.amount - Amount to supply (human readable, e.g., "0.1" or 0.1)
 * @param {boolean} params.approve - Whether to include approval transaction
 * @param {string} params.referralCode - Referral code (default: 0)
 * @returns {Promise<string>} Transaction hash
 */
export async function aaveSupply({
  signingSupplyTokenContract,
  signingAavePool,
  amount,
  assetDecimals,
  priceUsd,
  tokenSymbol,
  approve = true,
  referralCode = 0
}) {
  // Convert amount to wei using provided decimals
  const amountInWei = ethers.parseUnits(amount.toString(), assetDecimals);
  
  console.log(`[Aave Supply] Token decimals: ${assetDecimals}`);
  console.log(`[Aave Supply] Input amount: ${amount}`);
  console.log(`[Aave Supply] Amount in wei: ${amountInWei.toString()}`);

  let lastHash = '';

  try {
    // Step 1: Approve token spending (if needed)
    if (approve) {
      console.log('[Aave Supply] Approving token spending...');
      const approveTx = await signingSupplyTokenContract.approve(signingAavePool.target, amountInWei);
      console.log('[Aave Supply] Approval transaction sent:', approveTx.hash);
      
      // Wait for approval confirmation
      const approveReceipt = await approveTx.wait();
      console.log('[Aave Supply] Approval confirmed in block:', approveReceipt.blockNumber);
      lastHash = approveReceipt.hash;
    }

    // Step 2: Supply tokens to Aave
    console.log('[Aave Supply] Supplying tokens to Aave...');
    const signerAddress = signingAavePool.runner.address;
    const supplyTx = await signingAavePool.supply(signingSupplyTokenContract.target, amountInWei, signerAddress, referralCode);
    console.log('[Aave Supply] Supply transaction sent:', supplyTx.hash);
    
    // Wait for supply confirmation
    const supplyReceipt = await supplyTx.wait();
    console.log('[Aave Supply] Supply confirmed in block:', supplyReceipt.blockNumber);
    lastHash = supplyReceipt.hash;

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
 * Withdraw tokens from Aave
 * @param {Object} params
 * @param {string} params.asset - Token address to withdraw
 * @param {string|number} params.amount - Amount to withdraw (human readable, e.g., "0.1" or 0.1, or "max" for full withdrawal)
 * @param {string} params.to - Address to receive the withdrawn tokens (default: signer address)
 * @returns {Promise<string>} Transaction hash
 */
export async function aaveWithdraw({
  withdrawTokenContract,
  signingAavePool,
  amount,
  assetDecimals,
  priceUsd,
  tokenSymbol,
  to = null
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

  let lastHash = '';
  try {
    // Withdraw tokens from Aave (no approval needed for withdrawals)
    console.log('[Aave Withdraw] Withdrawing tokens from Aave...');
    const withdrawTx = await signingAavePool.withdraw(withdrawTokenContract.target, amountInWei, withdrawTo);
    console.log('[Aave Withdraw] Withdraw transaction sent:', withdrawTx.hash);
    
    // Wait for withdrawal confirmation
    const withdrawReceipt = await withdrawTx.wait();
    console.log('[Aave Withdraw] Withdrawal confirmed in block:', withdrawReceipt.blockNumber);
    lastHash = withdrawReceipt.hash;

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
 * Borrow tokens from Aave
 * @param {Object} params
 * @param {string} params.asset - Token address to borrow
 * @param {string|number} params.amount - Amount to borrow (human readable, e.g., "0.1" or 0.1)
 * @param {number} params.interestRateMode - Interest rate mode: 1 for stable, 2 for variable (default: 2)
 * @param {string} params.referralCode - Referral code (default: 0)
 * @param {string} params.onBehalfOf - Address to borrow on behalf of (default: signer address)
 * @returns {Promise<string>} Transaction hash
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
  onBehalfOf = null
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
    const borrowTx = await signingAavePool.borrow(borrowTokenContract.target, amountInWei, interestRateMode, referralCode, borrowOnBehalfOf);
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
 * Repay borrowed tokens to Aave
 * @param {Object} params
 * @param {string} params.asset - Token address to repay
 * @param {string|number} params.amount - Amount to repay (human readable, e.g., "0.1" or 0.1, or "max" for full repayment)
 * @param {number} params.interestRateMode - Interest rate mode: 1 for stable, 2 for variable (default: 2)
 * @param {string} params.onBehalfOf - Address to repay on behalf of (default: signer address)
 * @param {boolean} params.approve - Whether to include approval transaction for repayment
 * @returns {Promise<string>} Transaction hash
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
  approve = true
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
    const repayTx = await signingAavePool.repay(signingRepayTokenContract.target, amountInWei, interestRateMode, repayOnBehalfOf);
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

/**
 * Leverage position by borrowing against collateral and swapping to increase position
 * @param {Object} params
 * @param {string} params.targetToken - Token address we want to increase position in ('token1' or 'token2')
 * @param {Object} params.positionData - Current position data from checkPosition
 * @param {string} params.userAddress - User address
 * @param {Object} params.tokenContracts - Token contract instances with metadata
 * @param {number} params.tradingLtv - Trading loan-to-value ratio (default: 0.7 = 70%)
 * @param {string} params.chain - Chain identifier
 * @param {string} params.aggregator - DEX aggregator to use (default: 'kyberswap')
 * @param {string} params.slippage - Slippage tolerance (default: '0.5')
 * @param {boolean} params.approveToken - Whether to approve token spending for each swap
 * @returns {Promise<string>} Final transaction hash
 */
export async function leverage({
  targetToken, // 'token1' or 'token2'
  positionData,
  userAddress,
  signingTokenContracts,
  signingAavePool,
  signingWallet,
  tradingLtv,
  chain,
  aggregator = 'kyberswap',
  slippage = '0.5',
  approveToken = false,
  signalPrice = null
}) {
  // Determine which token is target and which is borrow
  const isToken1Target = targetToken === 'token1';
  const targetTokenAddress = isToken1Target ? positionData.token1Address : positionData.token2Address;
  const borrowTokenAddress = isToken1Target ? positionData.token2Address : positionData.token1Address;

  const targetTokenContract = isToken1Target ? signingTokenContracts.token1 : signingTokenContracts.token2;
  const borrowTokenContract = isToken1Target ? signingTokenContracts.token2 : signingTokenContracts.token1;
  
  const targetSymbol = isToken1Target ? positionData.token1Symbol : positionData.token2Symbol;
  const borrowSymbol = isToken1Target ? positionData.token2Symbol : positionData.token1Symbol;
  const targetDecimals = isToken1Target ? positionData.token1Decimals : positionData.token2Decimals;
  const borrowDecimals = isToken1Target ? positionData.token2Decimals : positionData.token1Decimals;

  const swapDirection = isToken1Target ? TradeDirection.TOKEN2_TO_TOKEN1 : TradeDirection.TOKEN1_TO_TOKEN2;

  console.log(`[Leverage] Starting leverage operation for ${targetSymbol} against ${borrowSymbol}`);
  console.log(`[Leverage] Trading LTV: ${(tradingLtv * 100).toFixed(1)}%`);
  
  let lastHash = '';

  try {
    // Use existing position data instead of making new RPC calls
    const currentCollateral = isToken1Target ? positionData.token1ATokenBalance : positionData.token2ATokenBalance;
    const currentDebt = isToken1Target ? positionData.token2VariableDebt : positionData.token1VariableDebt;
    const targetPriceUsd = isToken1Target ? positionData.token1UsdPrice : positionData.token2UsdPrice;
    const borrowPriceUsd = isToken1Target ? positionData.token2UsdPrice : positionData.token1UsdPrice;

    console.log(`[Leverage] Current ${targetSymbol} collateral: ${currentCollateral} (~$${(parseFloat(currentCollateral) * parseFloat(targetPriceUsd)).toFixed(2)})`);
    console.log(`[Leverage] Current ${borrowSymbol} debt: ${currentDebt} (~$${(parseFloat(currentDebt) * parseFloat(borrowPriceUsd)).toFixed(2)})`);

    // Calculate how much more we can borrow
    const collateralValueUsd = parseFloat(currentCollateral) * parseFloat(targetPriceUsd);
    const currentDebtValueUsd = parseFloat(currentDebt) * parseFloat(borrowPriceUsd);
    const maxBorrowValueUsd = collateralValueUsd * tradingLtv;
    const additionalBorrowValueUsd = maxBorrowValueUsd - currentDebtValueUsd;
    
    if (additionalBorrowValueUsd <= 0.01) {
      console.log(`[Leverage] Already at or above trading LTV (${((currentDebtValueUsd / collateralValueUsd) * 100).toFixed(1)}%). No additional borrowing needed.`);

      // Swap any borrow tokens in wallet to target (collateral) token
      const borrowWalletBalanceHuman = isToken1Target ? positionData.token2Balance : positionData.token1Balance; // already human-readable
      const borrowWalletBalanceWei = ethers.parseUnits(borrowWalletBalanceHuman, borrowDecimals);
      if (borrowWalletBalanceWei > 0n) {
        console.log(`[Leverage] Found ${borrowWalletBalanceHuman} ${borrowSymbol} in wallet. Swapping to ${targetSymbol}...`);
        await executeSwap(
          chain,
          borrowTokenAddress,
          targetTokenAddress,
          borrowWalletBalanceWei.toString(),
          signingWallet,
          aggregator,
          slippage,
          false,
          approveToken,
          {
            signalPrice,
            swapDirection,
            fromSymbol: borrowSymbol,
            toSymbol: targetSymbol,
            fromDecimals: borrowDecimals,
            toDecimals: targetDecimals,
            fromPriceUsd: Number(borrowPriceUsd),
            toPriceUsd: Number(targetPriceUsd)
          }
        );
      }
      
      // Still check if there are tokens in wallet to supply as collateral
      const walletBalance = await targetTokenContract.balanceOf(userAddress);
      
      if (walletBalance > 0n) {
        const walletBalanceHuman = ethers.formatUnits(walletBalance, targetDecimals);
        console.log(`[Leverage] Found ${walletBalanceHuman} ${targetSymbol} in wallet. Supplying as additional collateral...`);
        
        const supplyHash = await aaveSupply({
          signingSupplyTokenContract: targetTokenContract,
          signingAavePool: signingAavePool,
          amount: walletBalanceHuman,
          assetDecimals: targetDecimals,
          priceUsd: Number(targetPriceUsd),
          tokenSymbol: targetSymbol,
          approve: approveToken,
          referralCode: 0
        });
        lastHash = supplyHash;
        console.log(`[Leverage] Successfully supplied additional ${walletBalanceHuman} ${targetSymbol} as collateral`);
      }
      
      return lastHash;
    }

    const additionalBorrowAmount = additionalBorrowValueUsd / parseFloat(borrowPriceUsd);
    console.log("borrow amount: ", additionalBorrowAmount);
    console.log(`[Leverage] Can borrow additional ${additionalBorrowAmount.toFixed(6)} ${borrowSymbol} (~$${additionalBorrowValueUsd.toFixed(2)})`);

    // Step 1: Borrow additional tokens
    console.log(`[Leverage] Borrowing ${additionalBorrowAmount.toFixed(6)} ${borrowSymbol}...`);
    const borrowHash = await aaveBorrow({
      borrowTokenContract: borrowTokenContract,
      signingAavePool: signingAavePool,
      amount: additionalBorrowAmount.toFixed(6),
      assetDecimals: borrowDecimals,
      priceUsd: Number(borrowPriceUsd),
      tokenSymbol: borrowSymbol,
      interestRateMode: 2, // Variable rate
      referralCode: 0,
      onBehalfOf: userAddress
    });
    lastHash = borrowHash;

    // Step 2: Swap all borrow tokens in wallet for target token
    const borrowWalletBalance = await borrowTokenContract.balanceOf(userAddress);
    
    if (borrowWalletBalance > 0n) {
      const borrowWalletBalanceHuman = ethers.formatUnits(borrowWalletBalance, borrowDecimals);
      console.log(`[Leverage] Swapping entire wallet balance: ${borrowWalletBalanceHuman} ${borrowSymbol} for ${targetSymbol}...`);
      
      await executeSwap(
        chain,
        borrowTokenAddress,
        targetTokenAddress,
        borrowWalletBalance.toString(),
        signingWallet,
        aggregator,
        slippage,
        false,
        approveToken,
        {
          signalPrice,
          swapDirection,
          fromSymbol: borrowSymbol,
          toSymbol: targetSymbol,
          fromDecimals: borrowDecimals,
          toDecimals: targetDecimals,
          fromPriceUsd: Number(borrowPriceUsd),
          toPriceUsd: Number(targetPriceUsd)
        }
      );
    } else {
      console.log(`[Leverage] No ${borrowSymbol} in wallet to swap`);
    }

    // Step 3: Supply all target tokens in wallet to Aave
    const walletBalance = await targetTokenContract.balanceOf(userAddress);
    
    if (walletBalance > 0n) {
      const walletBalanceHuman = ethers.formatUnits(walletBalance, targetDecimals);
      console.log(`[Leverage] Supplying ${walletBalanceHuman} ${targetSymbol} to Aave as collateral...`);
      
      const supplyHash = await aaveSupply({
        signingSupplyTokenContract: targetTokenContract,
        signingAavePool: signingAavePool,
        amount: walletBalanceHuman,
        assetDecimals: targetDecimals,
        priceUsd: Number(targetPriceUsd),
        tokenSymbol: targetSymbol,
        approve: approveToken,
        referralCode: 0
      });
      lastHash = supplyHash;
      console.log(`[Leverage] Successfully supplied ${walletBalanceHuman} ${targetSymbol} as collateral`);
    } else {
      console.log(`[Leverage] No ${targetSymbol} in wallet to supply as collateral`);
    }

    console.log(`[Leverage] Leverage operation completed successfully!`);
    return lastHash;

  } catch (error) {
    console.error('[Leverage] Error with last successful transaction hash:', lastHash || 'None');
    throw error;
  }
}

/**
 * Deleverage position by withdrawing collateral, swapping, and repaying debt
 * @param {Object} params
 * @param {string} params.collateralToken - Token to withdraw collateral from ('token1' or 'token2')
 * @param {Object} params.positionData - Current position data from checkPosition
 * @param {string} params.userAddress - User address  
 * @param {Object} params.tokenContracts - Token contract instances with metadata
 * @param {number} params.tradingLtv - Trading loan-to-value ratio after deleveraging (default: 0.7 = 70%)
 * @param {string} params.chain - Chain identifier
 * @param {string} params.aggregator - DEX aggregator to use (default: 'kyberswap')
 * @param {string} params.slippage - Slippage tolerance (default: '1.0')
 * @param {boolean} params.approveToken - Whether to approve token spending for each swap
 * @returns {Promise<string>} Final transaction hash
 */
export async function deleverage({
  collateralToken, // 'token1' or 'token2'
  positionData,
  userAddress,
  signingTokenContracts,
  signingAavePool,
  signingWallet,
  tradingLtv,
  otherTradingLtv,
  chain, 
  aggregator = 'kyberswap',
  slippage = '1.0',
  approveToken = false,
  signalPrice = null
}) {
  // Determine which token is collateral and which is debt
  const isToken1Collateral = collateralToken === 'token1';
  const collateralTokenAddress = isToken1Collateral ? positionData.token1Address : positionData.token2Address;
  const debtTokenAddress = isToken1Collateral ? positionData.token2Address : positionData.token1Address;

  const collateralTokenContract = isToken1Collateral ? signingTokenContracts.token1 : signingTokenContracts.token2;
  const debtTokenContract = isToken1Collateral ? signingTokenContracts.token2 : signingTokenContracts.token1;
  
  const collateralSymbol = isToken1Collateral ? positionData.token1Symbol : positionData.token2Symbol;
  const debtSymbol = isToken1Collateral ? positionData.token2Symbol : positionData.token1Symbol;
  const collateralDecimals = isToken1Collateral ? positionData.token1Decimals : positionData.token2Decimals;
  const debtDecimals = isToken1Collateral ? positionData.token2Decimals : positionData.token1Decimals;

  const swapDirection = isToken1Collateral ? TradeDirection.TOKEN1_TO_TOKEN2 : TradeDirection.TOKEN2_TO_TOKEN1;

  console.log(`[Deleverage] Starting deleverage operation for ${collateralSymbol} collateral`);
  console.log(`[Deleverage] Trading LTV: ${(tradingLtv * 100).toFixed(1)}%`);
  
  let lastHash = '';

  try {
    // Use existing position data instead of making new RPC calls
    const currentCollateral = isToken1Collateral ? positionData.token1ATokenBalance : positionData.token2ATokenBalance;
    const currentDebt = isToken1Collateral ? positionData.token2VariableDebt : positionData.token1VariableDebt;
    const collateralPriceUsd = isToken1Collateral ? positionData.token1UsdPrice : positionData.token2UsdPrice;
    const debtPriceUsd = isToken1Collateral ? positionData.token2UsdPrice : positionData.token1UsdPrice;
    
    // ERROR SCENARIO NOTE: otherCollateral and otherDebt are only non-zero in an error scenario
    // Because we might have more than one token debt or collateral
    const otherCollateral = isToken1Collateral ? positionData.token2ATokenBalance : positionData.token1ATokenBalance;
    const otherDebt = isToken1Collateral ? positionData.token1VariableDebt : positionData.token2VariableDebt;

    console.log(`[Deleverage] Current ${collateralSymbol} collateral: ${currentCollateral} (~$${(parseFloat(currentCollateral) * parseFloat(collateralPriceUsd)).toFixed(2)})`);
    console.log(`[Deleverage] Current ${debtSymbol} debt: ${currentDebt} (~$${(parseFloat(currentDebt) * parseFloat(debtPriceUsd)).toFixed(2)})`);

    // Debt is zero: withdraw max amount and return
    // ERROR SCENARIO NOTE: in case of BOTH_COLLATERAL_NO_DEBT, this will withdraw max amount of one collateral and become a valid scenario
    if (parseFloat(currentDebt) === 0) {
      console.log(`[Deleverage] No debt found. Withdrawing all collateral...`);
      
      if (parseFloat(currentCollateral) > 0) {
        const withdrawHash = await aaveWithdraw({
          withdrawTokenContract: collateralTokenContract,
          signingAavePool: signingAavePool,
          amount: "max", // Withdraw everything
          assetDecimals: collateralDecimals,
          priceUsd: Number(collateralPriceUsd),
          tokenSymbol: collateralSymbol,
          to: userAddress
        });
        lastHash = withdrawHash;
        console.log(`[Deleverage] Withdrew all ${collateralSymbol} collateral`);
      } else {
        console.log(`[Deleverage] No collateral to withdraw`);
      }
      
      return lastHash;
    }

    // Debt is greater than zero: calculate how much collateral we can withdraw while maintaining target LTV
    const collateralValueUsd = parseFloat(currentCollateral) * parseFloat(collateralPriceUsd);
    const debtValueUsd = parseFloat(currentDebt) * parseFloat(debtPriceUsd);
    
    // ERROR SCENARIO NOTE: otherCollateral and otherDebt are only non-zero in an error scenario
    const otherCollateralValueUsd = parseFloat(otherCollateral) * parseFloat(debtPriceUsd);
    const otherDebtValueUsd = parseFloat(otherDebt) * parseFloat(collateralPriceUsd);

    // After withdrawing collateral amount `w`, the following equation must hold: 
    // (collateralValueUsd - w) * tradingLtv + otherCollateralValueUsd * otherTradingLtv >= debtValueUsd + otherDebtValueUsd
    // Solve for `w`: w <= (collateralValueUsd * tradingLtv + otherCollateralValueUsd * otherTradingLtv - debtValueUsd - otherDebtValueUsd) / tradingLtv
    const numerator = collateralValueUsd * tradingLtv + otherCollateralValueUsd * otherTradingLtv - debtValueUsd - otherDebtValueUsd;
    // This value can be negative (when we are above tradingLtv, potentially due to price fluctuations)
    // OR greater than collateralValueUsd (when we can withdraw all collateral)
    // These conditions are checked below
    const excessCollateralValueUsd = numerator / tradingLtv; 
    
    if (excessCollateralValueUsd <= 0.01) {
      console.log(`[Deleverage] Already at or below trading LTV. No collateral can be withdrawn.`);
      console.log(`[Deleverage] Checking wallet for debt tokens to repay...`);
      
      // Swap any collateral tokens in wallet to debt token
      const collateralWalletBalanceHuman = isToken1Collateral ? positionData.token1Balance : positionData.token2Balance; // already human-readable
      const collateralWalletBalanceWei = ethers.parseUnits(collateralWalletBalanceHuman, collateralDecimals);
      if (collateralWalletBalanceWei > 0n) {
        console.log(`[Deleverage] Found ${collateralWalletBalanceHuman} ${collateralSymbol} in wallet. Swapping to ${debtSymbol}...`);
        await executeSwap(
          chain,
          collateralTokenAddress,
          debtTokenAddress,
          collateralWalletBalanceWei.toString(),
          signingWallet,
          aggregator,
          slippage,
          false,
          approveToken,
          {
            signalPrice,
            swapDirection,
            fromSymbol: collateralSymbol,
            toSymbol: debtSymbol,
            fromDecimals: collateralDecimals,
            toDecimals: debtDecimals,
            fromPriceUsd: Number(collateralPriceUsd),
            toPriceUsd: Number(debtPriceUsd)
          }
        );
      }
      
      // Check if there are debt tokens in wallet to repay
      const walletBalance = await debtTokenContract.balanceOf(userAddress);
      
      if (walletBalance > 0n) {
        const walletBalanceHuman = ethers.formatUnits(walletBalance, debtDecimals);
        const currentDebtAmount = parseFloat(currentDebt);
        const walletBalanceAmount = parseFloat(walletBalanceHuman);
        
        console.log(`[Deleverage] Found ${walletBalanceHuman} ${debtSymbol} in wallet to repay debt`);
        
        // Check if wallet balance is greater than or equal to total debt
        if (walletBalanceAmount >= currentDebtAmount) {
          console.log(`[Deleverage] Wallet balance (${walletBalanceHuman}) >= debt (${currentDebt}). Repaying max debt...`);
          
          const repayHash = await aaveRepay({
            signingRepayTokenContract: debtTokenContract,
            signingAavePool: signingAavePool,
            amount: "max", // Repay all debt
            assetDecimals: debtDecimals,
            priceUsd: Number(debtPriceUsd),
            tokenSymbol: debtSymbol,
            interestRateMode: 2, // Variable rate
            onBehalfOf: userAddress,
            approve: approveToken
          });
          lastHash = repayHash;
          console.log(`[Deleverage] Repaid all ${debtSymbol} debt`);
        } else {
          console.log(`[Deleverage] Repaying ${walletBalanceHuman} ${debtSymbol} debt (partial repayment)...`);
          
          const repayHash = await aaveRepay({
            signingRepayTokenContract: debtTokenContract,
            signingAavePool: signingAavePool,
            amount: walletBalanceHuman,
            assetDecimals: debtDecimals,
            priceUsd: Number(debtPriceUsd),
            tokenSymbol: debtSymbol,
            interestRateMode: 2, // Variable rate
            onBehalfOf: userAddress,
            approve: approveToken
          });
          lastHash = repayHash;
        }
      } else {
        console.log(`[Deleverage] No ${debtSymbol} in wallet to repay debt`);
      }
      
      return lastHash;
    }

    // Step 1: Withdraw collateral from Aave
    if (excessCollateralValueUsd >= collateralValueUsd) {
      console.log(`[Deleverage] Excess collateral value (${excessCollateralValueUsd.toFixed(2)} USD) > collateral value (${collateralValueUsd.toFixed(2)} USD). Withdrawing max collateral...`);
      const withdrawHash = await aaveWithdraw({
        withdrawTokenContract: collateralTokenContract,
        signingAavePool: signingAavePool,
        amount: "max", // Withdraw everything
        assetDecimals: collateralDecimals,
        priceUsd: Number(collateralPriceUsd),
        tokenSymbol: collateralSymbol,
        to: userAddress
      });
      lastHash = withdrawHash;
    } else {
      // We technically don't need to do `Math.min` here if this arm has excessCollateralValueUsd < collateralValueUsd already, 
      // but still do it anyways in case of rounding errors (so that we don't withdraw too much and abort the whole `deleverage`).
      const withdrawAmount = Math.min(excessCollateralValueUsd / parseFloat(collateralPriceUsd), parseFloat(currentCollateral));
      console.log(`[Deleverage] Withdrawing ${withdrawAmount.toFixed(6)} ${collateralSymbol} (~$${(withdrawAmount * parseFloat(collateralPriceUsd)).toFixed(2)}) from Aave...`);
      const withdrawHash = await aaveWithdraw({
        withdrawTokenContract: collateralTokenContract,
        signingAavePool: signingAavePool,
        amount: withdrawAmount.toFixed(6),
        assetDecimals: collateralDecimals,
        priceUsd: Number(collateralPriceUsd),
        tokenSymbol: collateralSymbol,
        to: userAddress
      });
      lastHash = withdrawHash;
    }

    // Step 2: Swap all collateral tokens in wallet for debt token
    const collateralWalletBalance = await collateralTokenContract.balanceOf(userAddress);
    
    if (collateralWalletBalance > 0n) {
      const collateralWalletBalanceHuman = ethers.formatUnits(collateralWalletBalance, collateralDecimals);
      console.log(`[Deleverage] Swapping entire wallet balance: ${collateralWalletBalanceHuman} ${collateralSymbol} for ${debtSymbol}...`);
      
      await executeSwap(
        chain,
        collateralTokenAddress,
        debtTokenAddress,
        collateralWalletBalance.toString(),
        signingWallet,
        aggregator,
        slippage,
        false,
        approveToken,
        {
          signalPrice,
          swapDirection,
          fromSymbol: collateralSymbol,
          toSymbol: debtSymbol,
          fromDecimals: collateralDecimals,
          toDecimals: debtDecimals,
          fromPriceUsd: Number(collateralPriceUsd),
          toPriceUsd: Number(debtPriceUsd)
        }
      );
    } else {
      console.log(`[Deleverage] No ${collateralSymbol} in wallet to swap`);
    }

    // Step 3: Use all tokens in wallet to repay debt
    const walletBalance = await debtTokenContract.balanceOf(userAddress);
    
    if (walletBalance > 0n) {
      const walletBalanceHuman = ethers.formatUnits(walletBalance, debtDecimals);
      const currentDebtAmount = parseFloat(currentDebt);
      const walletBalanceAmount = parseFloat(walletBalanceHuman);
      
      // Check if wallet balance is greater than or equal to total debt
      if (walletBalanceAmount >= currentDebtAmount) {
        console.log(`[Deleverage] Wallet balance (${walletBalanceHuman}) >= debt (${currentDebt}). Repaying max debt...`);
        
        const repayHash = await aaveRepay({
          signingRepayTokenContract: debtTokenContract,
          signingAavePool: signingAavePool,
          amount: "max", // Repay all debt
          assetDecimals: debtDecimals,
          priceUsd: Number(debtPriceUsd),
          tokenSymbol: debtSymbol,
          interestRateMode: 2, // Variable rate
          onBehalfOf: userAddress,
          approve: approveToken
        });
        lastHash = repayHash;
        console.log(`[Deleverage] Repaid all ${debtSymbol} debt`);
      } else {
        console.log(`[Deleverage] Repaying ${walletBalanceHuman} ${debtSymbol} debt (partial repayment)...`);
        
        const repayHash = await aaveRepay({
          signingRepayTokenContract: debtTokenContract,
          signingAavePool: signingAavePool,
          amount: walletBalanceHuman,
          assetDecimals: debtDecimals,
          priceUsd: Number(debtPriceUsd),
          tokenSymbol: debtSymbol,
          interestRateMode: 2, // Variable rate
          onBehalfOf: userAddress,
          approve: approveToken
        });
        lastHash = repayHash;
      }
    }

    console.log(`[Deleverage] Deleverage operation completed successfully!`);
    return lastHash;

  } catch (error) {
    console.error('[Deleverage] Error with last successful transaction hash:', lastHash || 'None');
    throw error;
  }
}
