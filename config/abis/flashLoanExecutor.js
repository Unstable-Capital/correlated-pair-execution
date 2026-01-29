/**
 * FlashLoanExecutor ABI
 *
 * Loads ABI from Foundry compiled artifact for:
 * - Automatic sync with contract changes
 * - Full error decoding support
 * - Event parsing
 *
 * After contract changes, run `forge build` to update the artifact.
 */

import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '../..');

// Path to Foundry compiled artifact
const ARTIFACT_PATH = join(PROJECT_ROOT, 'out/FlashLoanExecutor.sol/FlashLoanExecutor.json');

/**
 * Load ABI from Foundry artifact
 * Falls back to minimal ABI if artifact not found (e.g., in CI without Foundry)
 */
function loadFlashLoanExecutorAbi() {
  try {
    const artifact = JSON.parse(readFileSync(ARTIFACT_PATH, 'utf8'));
    return artifact.abi;
  } catch (error) {
    console.warn(`[ABI] Could not load FlashLoanExecutor artifact: ${error.message}`);
    console.warn('[ABI] Using fallback minimal ABI - error decoding may not work');
    return FALLBACK_ABI;
  }
}

// Fallback minimal ABI (used if Foundry artifact not available)
const FALLBACK_ABI = [
  // Leverage functions
  'function leverageWithBalancer(uint256 debtContributionAmount, uint256 collateralContributionAmount, address flashLoanToken, uint256 flashLoanAmount, address collateralToken, uint256 minSwapOutput, address swapTarget, address approvalTarget, bytes calldata swapCalldata, uint8 lendingProtocol, bytes calldata lendingExtraData) external',
  'function leverageWithMorpho(uint256 debtContributionAmount, uint256 collateralContributionAmount, address flashLoanToken, uint256 flashLoanAmount, address collateralToken, uint256 minSwapOutput, address swapTarget, address approvalTarget, bytes calldata swapCalldata, uint8 lendingProtocol, bytes calldata lendingExtraData) external',

  // Deleverage functions
  'function deleverageWithBalancer(address flashLoanToken, uint256 flashLoanAmount, address collateralToken, uint256 collateralAmount, uint256 minSwapOutput, address swapTarget, address approvalTarget, bytes calldata swapCalldata, uint8 lendingProtocol, bool repayMaxDebt, address contributionToken, uint256 contributionAmount, bool addContributionAfterSwap, bytes calldata lendingExtraData) external',
  'function deleverageWithMorpho(address flashLoanToken, uint256 flashLoanAmount, address collateralToken, uint256 collateralAmount, uint256 minSwapOutput, address swapTarget, address approvalTarget, bytes calldata swapCalldata, uint8 lendingProtocol, bool repayMaxDebt, address contributionToken, uint256 contributionAmount, bool addContributionAfterSwap, bytes calldata lendingExtraData) external',

  // Combined withdraw + leverage functions
  'function withdrawAndLeverageWithBalancer(uint8 supplyProtocol, address supplyAddress, uint256 walletDebtContribution, uint256 walletCollateralContribution, address flashLoanToken, uint256 flashLoanAmount, address collateralToken, uint256 minSwapOutput, address swapTarget, address approvalTarget, bytes calldata swapCalldata, uint8 lendingProtocol, bytes calldata lendingExtraData) external',
  'function withdrawAndLeverageWithMorpho(uint8 supplyProtocol, address supplyAddress, uint256 walletDebtContribution, uint256 walletCollateralContribution, address flashLoanToken, uint256 flashLoanAmount, address collateralToken, uint256 minSwapOutput, address swapTarget, address approvalTarget, bytes calldata swapCalldata, uint8 lendingProtocol, bytes calldata lendingExtraData) external',

  // Combined deleverage + supply functions
  'function deleverageAndSupplyWithBalancer(uint8 supplyProtocol, address supplyAddress, address flashLoanToken, uint256 flashLoanAmount, address collateralToken, uint256 collateralAmount, uint256 minSwapOutput, address swapTarget, address approvalTarget, bytes calldata swapCalldata, uint8 lendingProtocol, bool repayMaxDebt, bytes calldata lendingExtraData) external',
  'function deleverageAndSupplyWithMorpho(uint8 supplyProtocol, address supplyAddress, address flashLoanToken, uint256 flashLoanAmount, address collateralToken, uint256 collateralAmount, uint256 minSwapOutput, address swapTarget, address approvalTarget, bytes calldata swapCalldata, uint8 lendingProtocol, bool repayMaxDebt, bytes calldata lendingExtraData) external',

  // Admin functions
  'function setAavePool(address _aavePool) external',
  'function setMorphoBlue(address _morphoBlue) external',
  'function rescueTokens(address token, uint256 amount) external',

  // View functions
  'function owner() view returns (address)',
  'function balancerVault() view returns (address)',
  'function aavePool() view returns (address)',
  'function morphoBlue() view returns (address)',

  // Events
  'event LeverageExecuted(address indexed user, address flashLoanToken, address collateralToken, uint256 flashLoanAmount, uint256 debtContribution, uint256 collateralContribution, uint256 collateralDeposited, uint256 amountBorrowed)',
  'event DeleverageExecuted(address indexed user, address debtToken, address collateralToken, uint256 flashLoanAmount, uint256 debtRepaid, uint256 collateralWithdrawn, uint256 returnedToUser)',

  // Custom errors (for decoding reverts)
  'error OnlyOwner()',
  'error InvalidFlashLoanCaller()',
  'error SwapFailed()',
  'error InsufficientOutput(uint256 received, uint256 minimum)',
  'error InvalidOperation()',
  'error InsufficientBorrowForRepayment(uint256 borrowed, uint256 needed)',
];

// Export the loaded ABI
export const flashLoanExecutorAbi = loadFlashLoanExecutorAbi();
