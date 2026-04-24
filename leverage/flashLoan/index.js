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
  borrowDirection = null,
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

  // Pre-approve Euler V2: set executor as account operator + enable controller/collateral via EVC
  if (lendingProviderManager) {
    const EVC_ABI = [
      'function isAccountOperatorAuthorized(address account, address operator) view returns (bool)',
      'function setAccountOperator(address account, address operator, bool authorized) external',
      'function enableController(address account, address vault) external payable',
      'function enableCollateral(address account, address vault) external payable',
      'function isControllerEnabled(address account, address vault) view returns (bool)',
      'function isCollateralEnabled(address account, address vault) view returns (bool)',
      'function batch((address targetContract, address onBehalfOfAccount, uint256 value, bytes data)[] items) external payable',
    ];
    const EVC_ADDRESS = '0x0C9a3dd6b8F28529d72d7f9cE918D493519EE383';
    const bestBorrow = lendingProviderManager.bestMarkets?.bestBorrow;
    if (bestBorrow) {
      // Euler EVC constraint: only one controller vault per account, and a vault cannot be
      // both controller and collateral. For a pair like wstETH/WETH, Euler uses the same two
      // vaults in opposite roles for each direction (borrow wstETH → controller=wstETH vault,
      // collateral=WETH vault; borrow WETH → reversed). Setting up both directions would try
      // to make the same vault both controller and collateral, which the EVC rejects.
      const t0Provider = bestBorrow.token0?.id ? lendingProviderManager.providerMap[bestBorrow.token0.id] : null;
      const t1Provider = bestBorrow.token1?.id ? lendingProviderManager.providerMap[bestBorrow.token1.id] : null;
      const t0IsEuler = t0Provider?.protocol === 'euler';
      const t1IsEuler = t1Provider?.protocol === 'euler';

      let eulerProvider = null;
      if (t0IsEuler && t1IsEuler) {
        if (borrowDirection === 'token0') {
          eulerProvider = t0Provider;
        } else if (borrowDirection === 'token1') {
          eulerProvider = t1Provider;
        } else {
          console.error(`[FlashLoan Pre-Approval] FATAL: Both borrow directions selected Euler with borrowDirection=${borrowDirection}. Euler EVC only allows one controller per account. Set borrowDirection=token0 or token1.`);
          process.exit(1);
        }
      } else {
        eulerProvider = t0IsEuler ? t0Provider : t1IsEuler ? t1Provider : null;
      }

      if (eulerProvider) {
        const evc = new ethers.Contract(EVC_ADDRESS, EVC_ABI, wallet);
        const borrowVault = eulerProvider.borrowVaultAddress;
        const collateralVault = eulerProvider.collateralVaultAddress;

        // 1. Set executor as EVC account operator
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

        // 2. Enable controller + collateral via EVC batch (defers status checks until both are set)
        const batchItems = [];

        const controllerEnabled = await retry(
          () => evc.isControllerEnabled(wallet.address, borrowVault),
          { label: `[FlashLoan Pre-Approval] euler EVC isControllerEnabled` }
        );
        if (!controllerEnabled) {
          batchItems.push({
            targetContract: EVC_ADDRESS,
            onBehalfOfAccount: ethers.ZeroAddress,
            value: 0n,
            data: evc.interface.encodeFunctionData('enableController', [wallet.address, borrowVault]),
          });
        }

        const collateralEnabled = await retry(
          () => evc.isCollateralEnabled(wallet.address, collateralVault),
          { label: `[FlashLoan Pre-Approval] euler EVC isCollateralEnabled` }
        );
        if (!collateralEnabled) {
          batchItems.push({
            targetContract: EVC_ADDRESS,
            onBehalfOfAccount: ethers.ZeroAddress,
            value: 0n,
            data: evc.interface.encodeFunctionData('enableCollateral', [wallet.address, collateralVault]),
          });
        }

        if (batchItems.length > 0) {
          console.log(`[FlashLoan Pre-Approval] Batching ${batchItems.length} Euler EVC setup call(s) for borrow=${borrowVault} collateral=${collateralVault}...`);
          const batchCalldata = evc.interface.encodeFunctionData('batch', [batchItems]);
          const tx = await wallet.sendTransaction({ to: EVC_ADDRESS, data: batchCalldata, gasLimit: 300_000 });
          await tx.wait();
          console.log(`[FlashLoan Pre-Approval] Euler EVC controller/collateral enabled`);
        }

        // 3. Approve debt token from wallet to borrow vault (for repay via EVC)
        const debtToken = eulerProvider.loanSlot === 'token0' ? token0Address : token1Address;
        const debtTokenContract = new ethers.Contract(debtToken, ERC20_ABI, wallet);
        const vaultAllowance = await retry(
          () => debtTokenContract.allowance(wallet.address, borrowVault),
          { label: `[FlashLoan Pre-Approval] euler debt token allowance` }
        );
        if (vaultAllowance < HALF_MAX) {
          console.log(`[FlashLoan Pre-Approval] Approving debt token to Euler borrow vault ${borrowVault}...`);
          const tx = await debtTokenContract.approve(borrowVault, MAX_UINT);
          await tx.wait();
          console.log(`[FlashLoan Pre-Approval] Euler debt token approved`);
        }

        // 4. Approve Euler vault shares from wallet to executor (for withdrawFromSupply via ERC4626 redeem)
        // After deleverage+supply, excess tokens are deposited into the Euler earning vault (borrow vault).
        // On the next leverage cycle (WITHDRAW_AND_LEVERAGE), the executor needs to redeem those shares.
        for (const vault of [borrowVault, collateralVault]) {
          const vaultContract = new ethers.Contract(vault, ERC20_ABI, wallet);
          const shareAllowance = await retry(
            () => vaultContract.allowance(wallet.address, executorAddress),
            { label: `[FlashLoan Pre-Approval] euler vault share allowance` }
          );
          if (shareAllowance < HALF_MAX) {
            console.log(`[FlashLoan Pre-Approval] Approving Euler vault shares ${vault} to executor...`);
            const tx = await vaultContract.approve(executorAddress, MAX_UINT);
            await tx.wait();
            console.log(`[FlashLoan Pre-Approval] Euler vault shares approved`);
          }
        }
      }
    }
  }

  // Fluid vaults use NFT-based positions — no vault-level auth needed.
  // operate(nftId=0, ...) creates a new position owned by the caller (executor).
  // The executor already owns its NFTs and can modify them without separate authorization.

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
