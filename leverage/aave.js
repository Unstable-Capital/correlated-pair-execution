import { ethers } from "ethers";
import { address } from "../config/addressConfig.js";
import { RPC, SK } from "../config/walletConfig.js";
import { chainId } from "../config/chainIdConfig.js";
import { aavePoolProxyImplAbi, erc20Abi, aaveAddressesProviderAbi, aavePoolDataProviderAbi, aavePriceOracleAbi } from "../config/rpcConfig.js";

// TODO: chainId hardcoded to base for now, make it generic
const provider = new ethers.JsonRpcProvider(RPC, chainId.base);
const signer = new ethers.Wallet(SK, provider);

// Create contract instances
const poolProxyAddress = address.base?.aave?.poolProxy;
if (!poolProxyAddress) {
  throw new Error('Aave pool proxy not configured for base chain');
}
const aavePool = new ethers.Contract(poolProxyAddress, aavePoolProxyImplAbi, signer);

/**
 * Initialize Aave contracts for a given pool proxy address
 * @param {string} poolProxyAddress - Aave pool proxy address
 * @param {Object} provider - Ethers provider instance
 * @returns {Promise<Object>} Object containing all Aave contract instances
 */
export async function initializeAaveContracts(poolProxyAddress, provider) {
  try {
    // Get Aave pool contract
    const aavePool = new ethers.Contract(poolProxyAddress, aavePoolProxyImplAbi, provider);

    // Get addresses provider from pool contract
    const addressesProviderAddress = await aavePool.ADDRESSES_PROVIDER();
    const addressesProvider = new ethers.Contract(addressesProviderAddress, aaveAddressesProviderAbi, provider);

    // Get oracle and data provider addresses
    const [oracleAddress, dataProviderAddress] = await Promise.all([
      addressesProvider.getPriceOracle(),
      addressesProvider.getPoolDataProvider()
    ]);

    // Create oracle and data provider contracts
    const oracle = new ethers.Contract(oracleAddress, aavePriceOracleAbi, provider);
    const dataProvider = new ethers.Contract(dataProviderAddress, aavePoolDataProviderAbi, provider);

    return {
      pool: aavePool,
      addressesProvider: addressesProvider,
      oracle: oracle,
      dataProvider: dataProvider,
      addresses: {
        poolProxy: poolProxyAddress,
        addressesProvider: addressesProviderAddress,
        oracle: oracleAddress,
        dataProvider: dataProviderAddress
      }
    };
  } catch (error) {
    console.error('[Aave Init] Failed to initialize Aave contracts:', error);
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
  asset,
  amount,
  approve = true,
  referralCode = 0
}) {
  const tokenContract = new ethers.Contract(asset, erc20Abi, signer);

  // Get token decimals and convert amount to wei
  const decimals = await tokenContract.decimals();
  const amountInWei = ethers.parseUnits(amount.toString(), decimals);
  
  console.log(`[Aave Supply] Token decimals: ${decimals}`);
  console.log(`[Aave Supply] Input amount: ${amount}`);
  console.log(`[Aave Supply] Amount in wei: ${amountInWei.toString()}`);

  let lastHash = '';

  try {
    // Step 1: Approve token spending (if needed)
    if (approve) {
      console.log('[Aave Supply] Approving token spending...');
      const approveTx = await tokenContract.approve(poolProxyAddress, amountInWei);
      console.log('[Aave Supply] Approval transaction sent:', approveTx.hash);
      
      // Wait for approval confirmation
      const approveReceipt = await approveTx.wait();
      console.log('[Aave Supply] Approval confirmed in block:', approveReceipt.blockNumber);
      lastHash = approveReceipt.hash;
    }

    // Step 2: Supply tokens to Aave
    console.log('[Aave Supply] Supplying tokens to Aave...');
    const supplyTx = await aavePool.supply(asset, amountInWei, signer.address, referralCode);
    console.log('[Aave Supply] Supply transaction sent:', supplyTx.hash);
    
    // Wait for supply confirmation
    const supplyReceipt = await supplyTx.wait();
    console.log('[Aave Supply] Supply confirmed in block:', supplyReceipt.blockNumber);
    lastHash = supplyReceipt.hash;

    console.log('[Aave Supply] Aave supply completed successfully!');
    return lastHash;
    
  } catch (error) {
    console.error('[Aave Supply] Error in Aave supply process:', error);
    console.error('[Aave Supply] Last successful transaction hash:', lastHash || 'None');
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
  asset,
  amount,
  to = null
}) {
  // Default to signer address if no 'to' address specified
  const withdrawTo = to || signer.address;

  // Determine the amount to withdraw
  let amountInWei;
  if (amount === "max" || amount === "MAX") {
    // Use max uint256 value for full withdrawal
    amountInWei = ethers.MaxUint256;
    console.log(`[Aave Withdraw] Withdrawing maximum amount (full balance)`);
  } else {
    // Get token decimals and convert amount to wei
    const tokenContract = new ethers.Contract(asset, erc20Abi, signer);
    const decimals = await tokenContract.decimals();
    amountInWei = ethers.parseUnits(amount.toString(), decimals);
    console.log(`[Aave Withdraw] Token decimals: ${decimals}`);
    console.log(`[Aave Withdraw] Input amount: ${amount}`);
    console.log(`[Aave Withdraw] Amount in wei: ${amountInWei.toString()}`);
  }
  
  console.log(`[Aave Withdraw] Withdrawing to: ${withdrawTo}`);

  try {
    // Withdraw tokens from Aave (no approval needed for withdrawals)
    console.log('[Aave Withdraw] Withdrawing tokens from Aave...');
    const withdrawTx = await aavePool.withdraw(asset, amountInWei, withdrawTo);
    console.log('[Aave Withdraw] Withdraw transaction sent:', withdrawTx.hash);
    
    // Wait for withdrawal confirmation
    const withdrawReceipt = await withdrawTx.wait();
    console.log('[Aave Withdraw] Withdrawal confirmed in block:', withdrawReceipt.blockNumber);

    console.log('[Aave Withdraw] Aave withdrawal completed successfully!');
    return withdrawReceipt.hash;
    
  } catch (error) {
    console.error('[Aave Withdraw] Error in Aave withdrawal process:', error);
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
  asset,
  amount,
  interestRateMode = 2, // TODO: is 1 for stable and 2 for variable? Need to understand this better
  referralCode = 0,
  onBehalfOf = null
}) {
  // Default to signer address if no onBehalfOf address specified
  const borrowOnBehalfOf = onBehalfOf || signer.address;

  // Get token decimals and convert amount to wei
  const tokenContract = new ethers.Contract(asset, erc20Abi, signer);
  const decimals = await tokenContract.decimals();
  const amountInWei = ethers.parseUnits(amount.toString(), decimals);
  
  console.log(`[Aave Borrow] Token decimals: ${decimals}`);
  console.log(`[Aave Borrow] Input amount: ${amount}`);
  console.log(`[Aave Borrow] Amount in wei: ${amountInWei.toString()}`);
  console.log(`[Aave Borrow] Interest rate mode: ${interestRateMode === 1 ? 'Stable' : 'Variable'}`);
  console.log(`[Aave Borrow] Borrowing on behalf of: ${borrowOnBehalfOf}`);

  try {
    // Borrow tokens from Aave (no approval needed for borrowing)
    console.log('[Aave Borrow] Borrowing tokens from Aave...');
    const borrowTx = await aavePool.borrow(asset, amountInWei, interestRateMode, referralCode, borrowOnBehalfOf);
    console.log('[Aave Borrow] Borrow transaction sent:', borrowTx.hash);
    
    // Wait for borrow confirmation
    const borrowReceipt = await borrowTx.wait();
    console.log('[Aave Borrow] Borrow confirmed in block:', borrowReceipt.blockNumber);

    console.log('[Aave Borrow] Aave borrow completed successfully!');
    return borrowReceipt.hash;
    
  } catch (error) {
    console.error('[Aave Borrow] Error in Aave borrow process:', error);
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
 * @returns {Promise<string>} Transaction hash
 */
export async function aaveRepay({
  asset,
  amount = "max", // Default to max repayment
  interestRateMode = 2, // 1 = stable, 2 = variable
  onBehalfOf = null
}) {
  // Default to signer address if no onBehalfOf address specified
  const repayOnBehalfOf = onBehalfOf || signer.address;

  // Determine the amount to repay
  let amountInWei;
  if (amount === "max" || amount === "MAX") {
    // Use max uint256 value for full repayment
    amountInWei = ethers.MaxUint256;
    console.log(`[Aave Repay] Repaying maximum amount (full debt)`);
  } else {
    // Get token decimals and convert amount to wei
    const tokenContract = new ethers.Contract(asset, erc20Abi, signer);
    const decimals = await tokenContract.decimals();
    amountInWei = ethers.parseUnits(amount.toString(), decimals);
    console.log(`[Aave Repay] Token decimals: ${decimals}`);
    console.log(`[Aave Repay] Input amount: ${amount}`);
    console.log(`[Aave Repay] Amount in wei: ${amountInWei.toString()}`);
  }
  
  console.log(`[Aave Repay] Interest rate mode: ${interestRateMode === 1 ? 'Stable' : 'Variable'}`);
  console.log(`[Aave Repay] Repaying on behalf of: ${repayOnBehalfOf}`);

  try {
    // Repay tokens to Aave (approval needed for the token being repaid)
    console.log('[Aave Repay] Repaying tokens to Aave...');
    
    // First approve the pool to spend the tokens for repayment
    const tokenContract = new ethers.Contract(asset, erc20Abi, signer);
    console.log('[Aave Repay] Approving token spending for repayment...');
    const approveTx = await tokenContract.approve(poolProxyAddress, amountInWei);
    console.log('[Aave Repay] Approval transaction sent:', approveTx.hash);
    
    // Wait for approval confirmation
    const approveReceipt = await approveTx.wait();
    console.log('[Aave Repay] Approval confirmed in block:', approveReceipt.blockNumber);

    // Now execute the repayment
    console.log('[Aave Repay] Executing repayment...');
    const repayTx = await aavePool.repay(asset, amountInWei, interestRateMode, repayOnBehalfOf);
    console.log('[Aave Repay] Repay transaction sent:', repayTx.hash);
    
    // Wait for repay confirmation
    const repayReceipt = await repayTx.wait();
    console.log('[Aave Repay] Repay confirmed in block:', repayReceipt.blockNumber);

    console.log('[Aave Repay] Aave repayment completed successfully!');
    return repayReceipt.hash;
    
  } catch (error) {
    console.error('[Aave Repay] Error in Aave repayment process:', error);
    throw error;
  }
}
