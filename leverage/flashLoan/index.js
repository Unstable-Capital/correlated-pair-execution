/**
 * Flash Loan Module
 *
 * Provides atomic leverage/deleverage operations using flash loans.
 */

import { ethers } from 'ethers';

export {
  getOptimizedQuote,
  getContractSwapParams,
  encodeMorphoMarketParams
} from './quoteHelper.js';

export {
  FlashLoanExecutor,
  FlashLoanProvider,
  LendingProtocol,
  ContributionScenario,
  simulateLeverage
} from './executor.js';

// ============ Constants ============

const APPROVAL_BUFFER_PERCENT = 0.10; // 10% buffer

// Flash loan provider addresses by chain
export const FLASH_LOAN_ADDRESSES = {
  base: {
    balancerVault: '0xBA12222222228d8Ba445958a75a0704d566BF2C8',
    morphoBlue: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb',
  },
  mainnet: {
    balancerVault: '0xBA12222222228d8Ba445958a75a0704d566BF2C8',
    morphoBlue: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb',
  },
  arbitrum: {
    balancerVault: '0xBA12222222228d8Ba445958a75a0704d566BF2C8',
    morphoBlue: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb',
  }
};

// ABIs for approval checks
const VARIABLE_DEBT_TOKEN_ABI = [
  'function approveDelegation(address delegatee, uint256 amount) external',
  'function borrowAllowance(address fromUser, address toUser) view returns (uint256)',
];

const AAVE_POOL_ABI = [
  'function getReserveData(address asset) view returns (tuple(uint256 configuration, uint128 liquidityIndex, uint128 currentLiquidityRate, uint128 variableBorrowIndex, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, uint16 id, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint128 accruedToTreasury, uint128 unbacked, uint128 isolationModeTotalDebt))',
];

const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
];

const MORPHO_ABI = [
  'function isAuthorized(address owner, address authorized) view returns (bool)',
  'function setAuthorization(address authorized, bool isAuthorized) external',
];

// ============ Aave Auto-Approval ============

/**
 * Ensure credit delegation is set for the executor contract (for leverage)
 * @param {string} debtToken - Address of the debt token (e.g., WETH)
 * @param {string} executorAddress - FlashLoanExecutor contract address
 * @param {BigInt|string} requiredAmount - Amount required for the operation
 * @param {ethers.Wallet} wallet - Signer wallet
 * @param {string} aavePoolAddress - Aave pool proxy address
 * @returns {Promise<boolean>}
 */
export async function ensureCreditDelegation(debtToken, executorAddress, requiredAmount, wallet, aavePoolAddress) {
  const aavePool = new ethers.Contract(aavePoolAddress, AAVE_POOL_ABI, wallet);
  const reserveData = await aavePool.getReserveData(debtToken);

  const variableDebtToken = new ethers.Contract(
    reserveData.variableDebtTokenAddress,
    VARIABLE_DEBT_TOKEN_ABI,
    wallet
  );

  const currentAllowance = await variableDebtToken.borrowAllowance(wallet.address, executorAddress);
  const requiredBigInt = BigInt(requiredAmount);
  const requiredWithBuffer = requiredBigInt + (requiredBigInt * BigInt(Math.floor(APPROVAL_BUFFER_PERCENT * 100))) / 100n;

  if (currentAllowance < requiredWithBuffer) {
    console.log(`[FlashLoan] Credit delegation insufficient (${currentAllowance} < ${requiredWithBuffer}), approving...`);
    const tx = await variableDebtToken.approveDelegation(executorAddress, requiredWithBuffer);
    await tx.wait();
    console.log(`[FlashLoan] Credit delegation approved: ${requiredWithBuffer}`);
  }
  return true;
}

/**
 * Ensure aToken approval is set for the executor contract (for deleverage)
 * @param {string} collateralToken - Address of the collateral token (e.g., wstETH)
 * @param {string} executorAddress - FlashLoanExecutor contract address
 * @param {BigInt|string} requiredAmount - Amount required for the operation
 * @param {ethers.Wallet} wallet - Signer wallet
 * @param {string} aavePoolAddress - Aave pool proxy address
 * @returns {Promise<boolean>}
 */
export async function ensureATokenApproval(collateralToken, executorAddress, requiredAmount, wallet, aavePoolAddress) {
  const aavePool = new ethers.Contract(aavePoolAddress, AAVE_POOL_ABI, wallet);
  const reserveData = await aavePool.getReserveData(collateralToken);

  const aToken = new ethers.Contract(reserveData.aTokenAddress, ERC20_ABI, wallet);

  const currentAllowance = await aToken.allowance(wallet.address, executorAddress);
  const requiredBigInt = BigInt(requiredAmount);
  const requiredWithBuffer = requiredBigInt + (requiredBigInt * BigInt(Math.floor(APPROVAL_BUFFER_PERCENT * 100))) / 100n;

  if (currentAllowance < requiredWithBuffer) {
    console.log(`[FlashLoan] aToken approval insufficient (${currentAllowance} < ${requiredWithBuffer}), approving...`);
    const tx = await aToken.approve(executorAddress, requiredWithBuffer);
    await tx.wait();
    console.log(`[FlashLoan] aToken approved: ${requiredWithBuffer}`);
  }
  return true;
}

// ============ Morpho Auto-Approval ============

/**
 * Ensure Morpho authorization is set for the executor contract
 * @param {string} executorAddress - FlashLoanExecutor contract address
 * @param {string} morphoAddress - Morpho Blue contract address
 * @param {ethers.Wallet} wallet - Signer wallet
 * @returns {Promise<boolean>}
 */
export async function ensureMorphoAuthorization(executorAddress, morphoAddress, wallet) {
  const morphoContract = new ethers.Contract(morphoAddress, MORPHO_ABI, wallet);

  const isAuthorized = await morphoContract.isAuthorized(wallet.address, executorAddress);

  if (!isAuthorized) {
    console.log(`[FlashLoan] Morpho authorization not set, authorizing...`);
    const tx = await morphoContract.setAuthorization(executorAddress, true);
    await tx.wait();
    console.log(`[FlashLoan] Morpho authorization granted`);
  }
  return true;
}

// ============ Liquidity Checks ============

/**
 * Get flash loan liquidity for a token from a provider
 * @param {string} token - Token address to check
 * @param {string} providerAddress - Provider vault/contract address
 * @param {ethers.Provider} provider - Ethers provider
 * @returns {Promise<BigInt>} Available liquidity
 */
export async function getFlashLoanLiquidity(token, providerAddress, provider) {
  const tokenContract = new ethers.Contract(token, ERC20_ABI, provider);
  return tokenContract.balanceOf(providerAddress);
}

/**
 * Select the best flash loan provider for a given token and amount
 * Prefers Morpho (0% fee), falls back to Balancer (0% fee)
 * @param {string} token - Token address
 * @param {BigInt|string} amount - Amount needed
 * @param {string} chain - Chain name
 * @param {ethers.Provider} provider - Ethers provider
 * @param {number} [decimals=18] - Token decimals for formatting error messages
 * @returns {Promise<{provider: number, providerName: string, liquidity: BigInt}>}
 */
export async function selectBestFlashLoanProvider(token, amount, chain, provider, decimals = 18) {
  const { FlashLoanProvider } = await import('./executor.js');
  const addresses = FLASH_LOAN_ADDRESSES[chain];

  if (!addresses) {
    throw new Error(`Flash loan addresses not configured for chain: ${chain}`);
  }

  const amountBigInt = BigInt(amount);

  // Check Morpho first (preferred)
  const morphoLiquidity = await getFlashLoanLiquidity(token, addresses.morphoBlue, provider);
  if (morphoLiquidity >= amountBigInt) {
    return {
      provider: FlashLoanProvider.MORPHO,
      providerName: 'Morpho',
      liquidity: morphoLiquidity
    };
  }

  // Fall back to Balancer
  const balancerLiquidity = await getFlashLoanLiquidity(token, addresses.balancerVault, provider);
  if (balancerLiquidity >= amountBigInt) {
    return {
      provider: FlashLoanProvider.BALANCER,
      providerName: 'Balancer',
      liquidity: balancerLiquidity
    };
  }

  throw new Error(
    `No flash loan provider has sufficient liquidity for ${ethers.formatUnits(amountBigInt, decimals)} of ${token}. ` +
    `Morpho: ${ethers.formatUnits(morphoLiquidity, decimals)}, Balancer: ${ethers.formatUnits(balancerLiquidity, decimals)}`
  );
}

/**
 * Check flash loan liquidity for startup validation
 * @param {string} token - Token address
 * @param {BigInt|string} maxTradeSize - Maximum trade size to validate
 * @param {string} chain - Chain name
 * @param {ethers.Provider} provider - Ethers provider
 * @param {number} [decimals=18] - Token decimals for formatting error messages
 * @returns {Promise<{available: boolean, provider: string, liquidity: BigInt}>}
 */
export async function checkFlashLoanLiquidityForToken(token, maxTradeSize, chain, provider, decimals = 18) {
  try {
    const result = await selectBestFlashLoanProvider(token, maxTradeSize, chain, provider, decimals);
    return {
      available: true,
      provider: result.providerName,
      liquidity: result.liquidity
    };
  } catch (error) {
    return {
      available: false,
      provider: null,
      liquidity: 0n,
      error: error.message
    };
  }
}

/**
 * Helper to check if flash loan is enabled for a slot
 * @param {string} flashLoanConfig - Config value (token0/token1/both/none)
 * @param {string} slot - Slot to check (token0/token1)
 * @returns {boolean}
 */
export function useFlashLoan(flashLoanConfig, slot) {
  if (flashLoanConfig === 'none') return false;
  if (flashLoanConfig === 'both') return true;
  return flashLoanConfig === slot;
}
