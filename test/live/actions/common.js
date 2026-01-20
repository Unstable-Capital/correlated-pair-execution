/**
 * Shared utilities for live action tests
 *
 * Provides:
 * - Test context setup (wallet, tokens, providers)
 * - Balance checking utilities
 * - Protocol position utilities
 * - Amount calculation (percentage-based)
 * - Gas estimation and confirmation
 */

import { ethers, Contract } from 'ethers';
import { buildSigningWallet, fetchPosition } from '../../../services/utils.js';
import { TokenService } from '../../../services/TokenService.js';
import { LendingProviderManager } from '../../../leverage/providers/index.js';
import { address } from '../../../config/addresses.js';
import { erc20Abi, uniswapPoolAbi } from '../../../config/abis/index.js';

// Default pool for wstETH/WETH on Base
const DEFAULT_POOL = '0xd0b53D9277642d899DF5C87A3966A349A798F224';

/**
 * Setup test context with wallet, tokens, and providers
 *
 * @param {Object} config - Test configuration
 * @param {string} config.chain - Chain name (e.g., 'base')
 * @param {number} config.walletIndex - Wallet index to use
 * @param {number} config.percentage - Percentage of balance to use
 * @param {number} config.maxUsd - Maximum USD value cap
 * @param {string} [config.poolAddress] - Pool address (default: wstETH/WETH on Base)
 * @returns {Promise<Object>} Test context
 */
export async function setupTestContext(config) {
  const {
    chain = 'base',
    walletIndex = 2,
    percentage = 10,
    maxUsd = 10,
    poolAddress = DEFAULT_POOL,
  } = config;

  // Build signer
  const signer = buildSigningWallet(chain, walletIndex);
  const provider = signer.provider;

  // Get pool tokens
  const pool = new Contract(poolAddress, uniswapPoolAbi, provider);
  const [token0Address, token1Address] = await Promise.all([
    pool.token0(),
    pool.token1(),
  ]);

  // Create TokenService
  const tokenService = await TokenService.create(token0Address, token1Address, signer);

  const token0Symbol = tokenService.getSymbol('token0');
  const token1Symbol = tokenService.getSymbol('token1');
  const token0Decimals = tokenService.getDecimals('token0');
  const token1Decimals = tokenService.getDecimals('token1');

  // Get initial wallet position
  const walletPosition = await tokenService.fetchPosition(signer.address);

  // Build LendingProviderManager
  const lendingProviderManager = await LendingProviderManager.build({
    chain,
    tokenService,
    signingWallet: signer,
    safetyMarginPercent: 5,
    roundingMarginPercent: 1,
    targetNumTrades: 5,
    walletPosition,
    userAddress: signer.address,
  });

  return {
    chain,
    signer,
    provider,
    tokenService,
    lendingProviderManager,
    walletPosition,
    token0Address,
    token1Address,
    token0Symbol,
    token1Symbol,
    token0Decimals,
    token1Decimals,
    percentage,
    maxUsd,
    poolAddress,
  };
}

/**
 * Get wallet balances for both tokens
 *
 * @param {Object} context - Test context
 * @returns {Promise<Object>} Balances { token0, token1 } in human-readable units
 */
export async function getWalletBalances(context) {
  const { tokenService, signer } = context;

  const token0Contract = tokenService.getContract('token0');
  const token1Contract = tokenService.getContract('token1');

  const [bal0Raw, bal1Raw] = await Promise.all([
    token0Contract.balanceOf(signer.address),
    token1Contract.balanceOf(signer.address),
  ]);

  const bal0 = Number(ethers.formatUnits(bal0Raw, context.token0Decimals));
  const bal1 = Number(ethers.formatUnits(bal1Raw, context.token1Decimals));

  return {
    token0: bal0,
    token1: bal1,
    token0Raw: bal0Raw,
    token1Raw: bal1Raw,
  };
}

/**
 * Print wallet balances
 *
 * @param {Object} context - Test context
 */
export async function printWalletBalances(context) {
  const balances = await getWalletBalances(context);

  console.log(`  ${context.token0Symbol}: ${balances.token0.toFixed(8)}`);
  console.log(`  ${context.token1Symbol}: ${balances.token1.toFixed(8)}`);

  // Also get native ETH balance
  const ethBalance = await context.provider.getBalance(context.signer.address);
  console.log(`  ETH (native): ${Number(ethers.formatEther(ethBalance)).toFixed(8)}`);

  return balances;
}

/**
 * Refresh and print protocol position
 *
 * @param {Object} context - Test context
 */
export async function printProtocolPosition(context) {
  const { lendingProviderManager, signer, tokenService, token0Symbol, token1Symbol } = context;

  // Refresh position
  const position = await fetchPosition({
    tokenService,
    userAddress: signer.address,
    lendingProviderManager,
  });

  const t0 = position.token0;
  const t1 = position.token1;

  console.log(`  ${token0Symbol}:`);
  console.log(`    Collateral: ${t0.collateral?.toFixed(8) ?? '0'}`);
  console.log(`    Debt:       ${t0.debt?.toFixed(8) ?? '0'}`);
  console.log(`    Asset:      ${t0.asset?.toFixed(8) ?? '0'}`);

  console.log(`  ${token1Symbol}:`);
  console.log(`    Collateral: ${t1.collateral?.toFixed(8) ?? '0'}`);
  console.log(`    Debt:       ${t1.debt?.toFixed(8) ?? '0'}`);
  console.log(`    Asset:      ${t1.asset?.toFixed(8) ?? '0'}`);

  // Show markets with positions
  const marketIds = lendingProviderManager.nonZeroMarketIds;
  if (marketIds.size > 0) {
    console.log(`  Active markets: ${[...marketIds].join(', ')}`);
  } else {
    console.log(`  Active markets: none`);
  }

  return position;
}

/**
 * Calculate amount to use based on percentage of balance
 *
 * @param {Object} context - Test context
 * @param {string} tokenSlot - 'token0' or 'token1'
 * @returns {Promise<Object>} { amount, amountRaw, percentage }
 */
export async function calculateAmount(context, tokenSlot) {
  const { percentage, tokenService, signer } = context;
  const decimals = tokenSlot === 'token0' ? context.token0Decimals : context.token1Decimals;
  const symbol = tokenSlot === 'token0' ? context.token0Symbol : context.token1Symbol;

  // Get current balance
  const contract = tokenService.getContract(tokenSlot);
  const balanceRaw = await contract.balanceOf(signer.address);
  const balance = Number(ethers.formatUnits(balanceRaw, decimals));

  // Calculate amount using BigInt to avoid floating point precision issues
  // percentage is in basis points (10 = 10%)
  const percentBigInt = BigInt(Math.floor(percentage * 100)); // Convert to basis points * 100
  const amountRaw = (balanceRaw * percentBigInt) / 10000n;
  const amount = Number(ethers.formatUnits(amountRaw, decimals));

  console.log(`  Using ${percentage}% of ${symbol} balance`);
  console.log(`  Balance: ${balance.toFixed(8)} ${symbol}`);
  console.log(`  Amount:  ${amount.toFixed(8)} ${symbol}`);

  if (amountRaw === 0n) {
    throw new Error(`No ${symbol} balance available (balance: ${balance})`);
  }

  return { amount, amountRaw, percentage, balance, decimals, symbol };
}

/**
 * Estimate gas for a transaction
 *
 * @param {Object} tx - Transaction to estimate
 * @param {Object} context - Test context
 * @returns {Promise<Object>} { gasLimit, gasCostEth }
 */
export async function estimateGas(tx, context) {
  const { provider, signer } = context;

  const gasLimit = await provider.estimateGas({
    ...tx,
    from: signer.address,
  });

  const feeData = await provider.getFeeData();
  const gasPrice = feeData.gasPrice || feeData.maxFeePerGas;

  const gasCostWei = gasLimit * gasPrice;
  const gasCostEth = Number(ethers.formatEther(gasCostWei));

  console.log(`  Estimated gas: ${gasLimit.toString()}`);
  console.log(`  Gas price: ${ethers.formatUnits(gasPrice, 'gwei')} gwei`);
  console.log(`  Gas cost: ${gasCostEth.toFixed(6)} ETH`);

  return { gasLimit, gasCostEth, gasPrice };
}

/**
 * Wait for transaction confirmation with logging
 *
 * @param {Object} tx - Sent transaction
 * @param {string} description - Action description
 * @returns {Promise<Object>} Transaction receipt
 */
export async function waitForTx(tx, description) {
  console.log(`  Tx hash: ${tx.hash}`);
  console.log(`  Waiting for confirmation...`);

  const receipt = await tx.wait();

  console.log(`  Confirmed in block ${receipt.blockNumber}`);
  console.log(`  Gas used: ${receipt.gasUsed.toString()}`);

  return receipt;
}

/**
 * Get Aave pool proxy contract
 *
 * @param {Object} context - Test context
 * @returns {Contract} Aave Pool contract
 */
export function getAavePool(context) {
  const { chain, signer } = context;
  const chainAddresses = address[chain];
  const aaveAddresses = chainAddresses?.aave;
  const poolAddress = aaveAddresses?.poolProxy;

  if (!poolAddress) {
    throw new Error(`Aave pool proxy not configured for chain: ${chain}`);
  }

  // Minimal ABI for supply/borrow/repay/withdraw
  const poolAbi = [
    'function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)',
    'function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf)',
    'function repay(address asset, uint256 amount, uint256 interestRateMode, address onBehalfOf) returns (uint256)',
    'function withdraw(address asset, uint256 amount, address to) returns (uint256)',
    'function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)',
  ];

  return new Contract(poolAddress, poolAbi, signer);
}

/**
 * Approve token spending if needed
 *
 * @param {Object} context - Test context
 * @param {string} tokenSlot - 'token0' or 'token1'
 * @param {string} spender - Spender address
 * @param {BigInt} amount - Amount to approve
 * @returns {Promise<boolean>} True if approval was needed and executed
 */
export async function ensureApproval(context, tokenSlot, spender, amount) {
  const { tokenService, signer } = context;
  const contract = tokenService.getContract(tokenSlot);
  const symbol = tokenSlot === 'token0' ? context.token0Symbol : context.token1Symbol;

  // Check current allowance
  const allowance = await contract.allowance(signer.address, spender);

  if (allowance >= amount) {
    console.log(`  ${symbol} already approved for ${spender}`);
    return false;
  }

  console.log(`  Approving ${symbol} for ${spender}...`);

  // Use max uint256 for approval
  const maxApproval = ethers.MaxUint256;
  const tx = await contract.approve(spender, maxApproval);
  await waitForTx(tx, `Approve ${symbol}`);

  return true;
}
