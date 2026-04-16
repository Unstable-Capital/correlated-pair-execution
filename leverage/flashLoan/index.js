/**
 * Flash Loan Module
 *
 * Provides atomic leverage/deleverage operations using flash loans.
 */

import { ethers } from 'ethers';
import { retry } from '../../services/retry.js';

export {
  getOptimizedQuote,
  getContractSwapParams,
  encodeMorphoMarketParams
} from './quoteHelper.js';

export {
  FlashLoanExecutor,
  FlashLoanProvider,
  LendingProtocol,
  SupplyProtocol,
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

// ERC4626 vault interface (for Morpho Earn vaults)
const ERC4626_ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function asset() view returns (address)',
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
  const reserveData = await retry(
    () => aavePool.getReserveData(debtToken),
    { label: '[FlashLoan] getReserveData' }
  );

  const variableDebtToken = new ethers.Contract(
    reserveData.variableDebtTokenAddress,
    VARIABLE_DEBT_TOKEN_ABI,
    wallet
  );

  const currentAllowance = await retry(
    () => variableDebtToken.borrowAllowance(wallet.address, executorAddress),
    { label: '[FlashLoan] borrowAllowance' }
  );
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
  const reserveData = await retry(
    () => aavePool.getReserveData(collateralToken),
    { label: '[FlashLoan] getReserveData' }
  );

  const aToken = new ethers.Contract(reserveData.aTokenAddress, ERC20_ABI, wallet);

  const currentAllowance = await retry(
    () => aToken.allowance(wallet.address, executorAddress),
    { label: '[FlashLoan] aToken.allowance' }
  );
  const requiredBigInt = BigInt(requiredAmount);

  // Handle max approval - skip buffer calculation to avoid overflow
  const isMaxApproval = requiredBigInt === ethers.MaxUint256;
  const requiredWithBuffer = isMaxApproval
    ? ethers.MaxUint256
    : requiredBigInt + (requiredBigInt * BigInt(Math.floor(APPROVAL_BUFFER_PERCENT * 100))) / 100n;

  if (currentAllowance < requiredWithBuffer) {
    console.log(`[FlashLoan] aToken approval insufficient (${currentAllowance} < ${isMaxApproval ? 'MAX' : requiredWithBuffer}), approving...`);
    const tx = await aToken.approve(executorAddress, requiredWithBuffer);
    await tx.wait();
    console.log(`[FlashLoan] aToken approved: ${isMaxApproval ? 'MAX' : requiredWithBuffer}`);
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

  const isAuthorized = await retry(
    () => morphoContract.isAuthorized(wallet.address, executorAddress),
    { label: '[FlashLoan] morpho.isAuthorized' }
  );

  if (!isAuthorized) {
    console.log(`[FlashLoan] Morpho authorization not set, authorizing...`);
    const tx = await morphoContract.setAuthorization(executorAddress, true);
    await tx.wait();
    console.log(`[FlashLoan] Morpho authorization granted`);
  }
  return true;
}

// ============ Startup Pre-Approval ============

/**
 * Pre-approve all flash loan related allowances at startup.
 * Uses MaxUint256 approvals and only approves if current allowance <= HALF_MAX.
 * This eliminates approval transactions during trade execution.
 *
 * Approvals handled:
 * - Credit delegation (variable debt tokens) for leverage/borrow-on-behalf
 * - Token approvals to executor for wallet contributions
 * - aToken approvals to executor for deleverage/collateral withdrawal
 * - Morpho authorization (if configured)
 *
 * @param {Object} params
 * @param {string} params.executorAddress - FlashLoanExecutor contract address
 * @param {ethers.Wallet} params.wallet - Signer wallet
 * @param {string} params.chain - Chain name
 * @param {string} params.token0Address - Token0 address
 * @param {string} params.token1Address - Token1 address
 * @param {string} params.aavePoolAddress - Aave pool proxy address
 * @param {Object} [params.tokenContracts] - Token contracts { token0, token1 } (optional, will create if not provided)
 * @param {Object} [params.lendingProviderManager] - Provider manager for vault share approvals (optional)
 * @returns {Promise<void>}
 */
export async function preApproveFlashLoan({
  executorAddress,
  wallet,
  chain,
  token0Address,
  token1Address,
  aavePoolAddress,
  tokenContracts = null,
  lendingProviderManager = null,
}) {
  const HALF_MAX = ethers.MaxUint256 / 2n;
  const MAX_UINT = ethers.MaxUint256;

  console.log(`[FlashLoan Pre-Approval] Starting for executor ${executorAddress}...`);

  // Get Aave pool contract
  const aavePool = new ethers.Contract(aavePoolAddress, AAVE_POOL_ABI, wallet);

  // Get reserve data for both tokens
  const [token0Reserve, token1Reserve] = await Promise.all([
    retry(() => aavePool.getReserveData(token0Address), { label: '[FlashLoan Pre-Approval] token0 reserveData' }),
    retry(() => aavePool.getReserveData(token1Address), { label: '[FlashLoan Pre-Approval] token1 reserveData' }),
  ]);

  // Check if tokens have valid Aave reserves (non-Aave tokens return ZeroAddress)
  const token0HasAave = token0Reserve.variableDebtTokenAddress !== ethers.ZeroAddress;
  const token1HasAave = token1Reserve.variableDebtTokenAddress !== ethers.ZeroAddress;

  if (!token0HasAave) console.log(`[FlashLoan Pre-Approval] token0 not on Aave, skipping Aave-specific approvals`);
  if (!token1HasAave) console.log(`[FlashLoan Pre-Approval] token1 not on Aave, skipping Aave-specific approvals`);

  // Create contracts for variable debt tokens (for credit delegation) — only if token is on Aave
  const variableDebtToken0 = token0HasAave ? new ethers.Contract(token0Reserve.variableDebtTokenAddress, VARIABLE_DEBT_TOKEN_ABI, wallet) : null;
  const variableDebtToken1 = token1HasAave ? new ethers.Contract(token1Reserve.variableDebtTokenAddress, VARIABLE_DEBT_TOKEN_ABI, wallet) : null;

  // Create contracts for aTokens (for deleverage) — only if token is on Aave
  const aToken0 = token0HasAave ? new ethers.Contract(token0Reserve.aTokenAddress, ERC20_ABI, wallet) : null;
  const aToken1 = token1HasAave ? new ethers.Contract(token1Reserve.aTokenAddress, ERC20_ABI, wallet) : null;

  // Create or use provided token contracts (for contribution — always needed)
  const token0 = tokenContracts?.token0 || new ethers.Contract(token0Address, ERC20_ABI, wallet);
  const token1 = tokenContracts?.token1 || new ethers.Contract(token1Address, ERC20_ABI, wallet);

  // Fetch all current allowances in parallel (skip Aave-specific checks for non-Aave tokens)
  const [
    creditDelegation0,
    creditDelegation1,
    tokenAllowance0,
    tokenAllowance1,
    aTokenAllowance0,
    aTokenAllowance1,
  ] = await Promise.all([
    token0HasAave ? retry(() => variableDebtToken0.borrowAllowance(wallet.address, executorAddress), { label: '[FlashLoan Pre-Approval] creditDelegation0' }) : 0n,
    token1HasAave ? retry(() => variableDebtToken1.borrowAllowance(wallet.address, executorAddress), { label: '[FlashLoan Pre-Approval] creditDelegation1' }) : 0n,
    retry(() => token0.allowance(wallet.address, executorAddress), { label: '[FlashLoan Pre-Approval] tokenAllowance0' }),
    retry(() => token1.allowance(wallet.address, executorAddress), { label: '[FlashLoan Pre-Approval] tokenAllowance1' }),
    token0HasAave ? retry(() => aToken0.allowance(wallet.address, executorAddress), { label: '[FlashLoan Pre-Approval] aTokenAllowance0' }) : MAX_UINT,
    token1HasAave ? retry(() => aToken1.allowance(wallet.address, executorAddress), { label: '[FlashLoan Pre-Approval] aTokenAllowance1' }) : MAX_UINT,
  ]);

  // Pre-approve credit delegation for token0 (for leverage borrow-on-behalf)
  if (token0HasAave && creditDelegation0 <= HALF_MAX) {
    console.log(`[FlashLoan Pre-Approval] Approving credit delegation for token0...`);
    const tx = await variableDebtToken0.approveDelegation(executorAddress, MAX_UINT);
    await tx.wait();
    console.log(`[FlashLoan Pre-Approval] Credit delegation token0 approved`);
  }

  // Pre-approve credit delegation for token1 (for leverage borrow-on-behalf)
  if (token1HasAave && creditDelegation1 <= HALF_MAX) {
    console.log(`[FlashLoan Pre-Approval] Approving credit delegation for token1...`);
    const tx = await variableDebtToken1.approveDelegation(executorAddress, MAX_UINT);
    await tx.wait();
    console.log(`[FlashLoan Pre-Approval] Credit delegation token1 approved`);
  }

  // Pre-approve token0 to executor (for contribution pulling — always needed)
  if (tokenAllowance0 <= HALF_MAX) {
    console.log(`[FlashLoan Pre-Approval] Approving token0 to executor...`);
    const tx = await token0.approve(executorAddress, MAX_UINT);
    await tx.wait();
    console.log(`[FlashLoan Pre-Approval] Token0 approved`);
  }

  // Pre-approve token1 to executor (for contribution pulling — always needed)
  if (tokenAllowance1 <= HALF_MAX) {
    console.log(`[FlashLoan Pre-Approval] Approving token1 to executor...`);
    const tx = await token1.approve(executorAddress, MAX_UINT);
    await tx.wait();
    console.log(`[FlashLoan Pre-Approval] Token1 approved`);
  }

  // Pre-approve aToken0 to executor (for deleverage collateral withdrawal)
  if (token0HasAave && aTokenAllowance0 <= HALF_MAX) {
    console.log(`[FlashLoan Pre-Approval] Approving aToken0 to executor...`);
    const tx = await aToken0.approve(executorAddress, MAX_UINT);
    await tx.wait();
    console.log(`[FlashLoan Pre-Approval] aToken0 approved`);
  }

  // Pre-approve aToken1 to executor (for deleverage collateral withdrawal)
  if (token1HasAave && aTokenAllowance1 <= HALF_MAX) {
    console.log(`[FlashLoan Pre-Approval] Approving aToken1 to executor...`);
    const tx = await aToken1.approve(executorAddress, MAX_UINT);
    await tx.wait();
    console.log(`[FlashLoan Pre-Approval] aToken1 approved`);
  }

  // Pre-approve Morpho authorization if configured
  const morphoAddress = FLASH_LOAN_ADDRESSES[chain]?.morphoBlue;
  if (morphoAddress) {
    const morphoContract = new ethers.Contract(morphoAddress, MORPHO_ABI, wallet);
    const isAuthorized = await retry(
      () => morphoContract.isAuthorized(wallet.address, executorAddress),
      { label: '[FlashLoan Pre-Approval] morpho.isAuthorized' }
    );

    if (!isAuthorized) {
      console.log(`[FlashLoan Pre-Approval] Authorizing Morpho...`);
      const tx = await morphoContract.setAuthorization(executorAddress, true);
      await tx.wait();
      console.log(`[FlashLoan Pre-Approval] Morpho authorized`);
    }
  }

  // Pre-approve Morpho vault shares to executor (for withdrawAndLeverage combined operations)
  // Only Morpho vaults need share approval - Aave aTokens are already approved above
  if (lendingProviderManager) {
    const earningProviders = lendingProviderManager.bestMarkets?.bestEarning;
    if (earningProviders) {
      for (const [slot, providerInfo] of Object.entries(earningProviders)) {
        const provider = lendingProviderManager.providerMap[providerInfo.id];
        // Only Morpho vaults with ERC4626 interface need share approval
        if (provider?.protocol === 'morpho' && provider?.marketType === 'earning' && provider?.vaultAddress) {
          const vault = new ethers.Contract(provider.vaultAddress, ERC4626_ABI, wallet);
          const vaultAllowance = await retry(
            () => vault.allowance(wallet.address, executorAddress),
            { label: `[FlashLoan Pre-Approval] vault ${slot} allowance` }
          );

          if (vaultAllowance <= HALF_MAX) {
            console.log(`[FlashLoan Pre-Approval] Approving ${slot} vault shares to executor...`);
            const tx = await vault.approve(executorAddress, MAX_UINT);
            await tx.wait();
            console.log(`[FlashLoan Pre-Approval] ${slot} vault shares approved`);
          }
        }
      }
    }
  }

  // Pre-approve Compound V3: allow executor to manage positions on behalf of owner
  if (lendingProviderManager) {
    const COMET_ALLOW_ABI = [
      'function isAllowed(address owner, address manager) view returns (bool)',
      'function allow(address manager, bool isAllowed_) external',
    ];
    const bestBorrow = lendingProviderManager.bestMarkets?.bestBorrow;
    if (bestBorrow) {
      for (const slot of ['token0', 'token1']) {
        const market = bestBorrow[slot];
        if (!market?.id) continue;
        const provider = lendingProviderManager.providerMap[market.id];
        if (provider?.protocol === 'compoundV3' && provider.cometAddress) {
          const cometContract = new ethers.Contract(provider.cometAddress, COMET_ALLOW_ABI, wallet);
          const isAllowed = await retry(
            () => cometContract.isAllowed(wallet.address, executorAddress),
            { label: `[FlashLoan Pre-Approval] compoundV3 isAllowed ${slot}` }
          );
          if (!isAllowed) {
            console.log(`[FlashLoan Pre-Approval] Allowing executor on Compound V3 comet ${provider.cometAddress}...`);
            const tx = await cometContract.allow(executorAddress, true);
            await tx.wait();
            console.log(`[FlashLoan Pre-Approval] Compound V3 executor allowed`);
          }
        }
      }
    }
  }

  // Pre-approve Euler V2: set executor as account operator via EVC
  // TODO: Verify EVC address per chain and exact ABI. The EVC address below is for mainnet.
  // The owner needs to call evc.setAccountOperator(ownerAddress, executorAddress, true).
  if (lendingProviderManager) {
    const EVC_ABI = [
      'function isAccountOperatorAuthorized(address account, address operator) view returns (bool)',
      'function setAccountOperator(address account, address operator, bool authorized) external',
    ];
    // TODO: EVC address may differ per chain — verify before deploying to non-mainnet chains
    const EVC_ADDRESS = '0x0C9a3dd6b8F28529d72d7f9cE918D493519EE383';
    const bestBorrow = lendingProviderManager.bestMarkets?.bestBorrow;
    let eulerApproved = false;
    if (bestBorrow) {
      for (const slot of ['token0', 'token1']) {
        if (eulerApproved) break;
        const market = bestBorrow[slot];
        if (!market?.id) continue;
        const provider = lendingProviderManager.providerMap[market.id];
        if (provider?.protocol === 'euler') {
          const evc = new ethers.Contract(EVC_ADDRESS, EVC_ABI, wallet);
          const isAuthorized = await retry(
            () => evc.isAccountOperatorAuthorized(wallet.address, executorAddress),
            { label: `[FlashLoan Pre-Approval] euler EVC isAccountOperatorAuthorized` }
          );
          if (!isAuthorized) {
            console.log(`[FlashLoan Pre-Approval] Setting executor as EVC account operator...`);
            const tx = await evc.setAccountOperator(wallet.address, executorAddress, true);
            await tx.wait();
            console.log(`[FlashLoan Pre-Approval] Euler EVC account operator set`);
          }
          eulerApproved = true; // EVC authorization is per-account, not per-vault
        }
      }
    }
  }

  // Pre-approve Fluid: authorize executor on Fluid vaults
  // TODO: Verify the exact Fluid vault delegation ABI. Fluid uses NFT-based positions,
  // so the authorization pattern may differ from the standard approve/allow model.
  // The vault may require calling updateDelegates or a similar function.
  if (lendingProviderManager) {
    const FLUID_VAULT_AUTH_ABI = [
      'function isAuth(address user) view returns (bool)',
      'function updateAuth(address auth_, bool isAuth_) external',
    ];
    const bestBorrow = lendingProviderManager.bestMarkets?.bestBorrow;
    if (bestBorrow) {
      for (const slot of ['token0', 'token1']) {
        const market = bestBorrow[slot];
        if (!market?.id) continue;
        const provider = lendingProviderManager.providerMap[market.id];
        if (provider?.protocol === 'fluid' && provider.vaultAddress) {
          const fluidVault = new ethers.Contract(provider.vaultAddress, FLUID_VAULT_AUTH_ABI, wallet);
          try {
            const isAuth = await retry(
              () => fluidVault.isAuth(executorAddress),
              { label: `[FlashLoan Pre-Approval] fluid isAuth ${slot}` }
            );
            if (!isAuth) {
              console.log(`[FlashLoan Pre-Approval] Authorizing executor on Fluid vault ${provider.vaultAddress}...`);
              const tx = await fluidVault.updateAuth(executorAddress, true);
              await tx.wait();
              console.log(`[FlashLoan Pre-Approval] Fluid vault executor authorized`);
            }
          } catch (err) {
            // TODO: Verify Fluid vault authorization ABI — this may need adjustment
            console.warn(`[FlashLoan Pre-Approval] Fluid vault auth check failed (${err.message}). Skipping — verify ABI.`);
          }
        }
      }
    }
  }

  console.log(`[FlashLoan Pre-Approval] Complete`);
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
  return retry(
    () => tokenContract.balanceOf(providerAddress),
    { label: '[FlashLoan] getFlashLoanLiquidity' }
  );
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
export async function selectBestFlashLoanProvider(token, amount, chain, provider, decimals = 18, cachedLiquidity = null) {
  const { FlashLoanProvider } = await import('./executor.js');
  const addresses = FLASH_LOAN_ADDRESSES[chain];

  if (!addresses) {
    throw new Error(`Flash loan addresses not configured for chain: ${chain}`);
  }

  const amountBigInt = BigInt(amount);

  // Use cached liquidity if available, otherwise fetch via RPC
  let morphoLiquidity, balancerLiquidity;

  if (cachedLiquidity?.morpho !== undefined) {
    morphoLiquidity = cachedLiquidity.morpho;
  } else {
    morphoLiquidity = await getFlashLoanLiquidity(token, addresses.morphoBlue, provider);
  }

  // Check Morpho first (preferred)
  if (morphoLiquidity >= amountBigInt) {
    return {
      provider: FlashLoanProvider.MORPHO,
      providerName: 'Morpho',
      liquidity: morphoLiquidity
    };
  }

  // Fall back to Balancer
  if (cachedLiquidity?.balancer !== undefined) {
    balancerLiquidity = cachedLiquidity.balancer;
  } else {
    balancerLiquidity = await getFlashLoanLiquidity(token, addresses.balancerVault, provider);
  }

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
