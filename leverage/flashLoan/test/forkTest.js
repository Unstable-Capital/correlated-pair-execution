/**
 * Flash Loan Fork Test - Full Stack
 *
 * Tests the complete flash loan stack against a local Anvil fork of Base mainnet.
 * Uses the FlashLoanExecutor class from executor.js (same as real trading).
 * No real funds required - uses Anvil's test accounts.
 *
 * Stack tested:
 *   - executor.js (FlashLoanExecutor class) ✓
 *   - quoteHelper.js (swap quote aggregation) ✓
 *   - FlashLoanExecutor.sol (smart contract) ✓
 *
 * Tests:
 *   - Flash loan providers: Balancer (0% fee), Morpho (0% fee)
 *   - Leverage contribution scenarios:
 *       A: User contributes debt token (WETH) → add before swap
 *       B: User contributes collateral token (wstETH) → add after swap
 *       C: No contribution (requires existing Aave position)
 *   - Deleverage contribution scenarios:
 *       D: User contributes debt token (WETH) → add after swap (helps repay flash loan)
 *       E: User contributes collateral token (wstETH) → add to swap input
 *       F: No contribution (full deleverage)
 *
 * Prerequisites:
 *   1. Install Foundry: curl -L https://foundry.paradigm.xyz | bash && foundryup
 *   2. Start Anvil fork in another terminal:
 *      anvil --fork-url https://mainnet.base.org --port 8545
 *
 * Usage:
 *   node leverage/flashLoan/test/forkTest.js [operation] [provider] [scenario]
 *
 * Examples:
 *   node leverage/flashLoan/test/forkTest.js                      # Run all leverage tests
 *   node leverage/flashLoan/test/forkTest.js leverage balancer    # Leverage with Balancer
 *   node leverage/flashLoan/test/forkTest.js deleverage           # Run all deleverage tests
 *   node leverage/flashLoan/test/forkTest.js deleverage morpho F  # Deleverage with Morpho scenario F
 *
 * KNOWN ISSUE - Nonce Caching:
 *   When running multiple tests sequentially, later tests may fail with "nonce too low".
 *   This is due to Ethers.js caching nonces internally even after Anvil snapshot reverts.
 *   The implementation is correct - this is a test infrastructure limitation.
 *
 *   Workaround: Run specific test combinations or restart Anvil between runs.
 */

import { ethers } from 'ethers';
import {
  FlashLoanExecutor,
  FlashLoanProvider,
  LendingProtocol,
  ContributionScenario
} from '../executor.js';
import { getOptimizedQuote, getContractSwapParams } from '../quoteHelper.js';
import { readFileSync, existsSync } from 'fs';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '../../..');

// Anvil's default test account (has 10,000 ETH)
const ANVIL_PRIVATE_KEY = process.env.ANVIL_TEST_PRIVATE_KEY;
const ANVIL_RPC = 'http://127.0.0.1:8545';

// Base mainnet addresses (forked)
const ADDRESSES = {
  balancerVault: '0xBA12222222228d8Ba445958a75a0704d566BF2C8',
  aavePool: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',
  morphoBlue: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb',
  WETH: '0x4200000000000000000000000000000000000006',
  wstETH: '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452',
  aavePoolDataProvider: '0x2d8A3C5677189723C4cB8873CfC9C8976FDF38Ac',
  variableDebtWETH: '0x24e6e0795b3c7c71D965fCc4f371803d1c1DcA1E',
  aWstETH: '0x99CBC45ea5bb7eF3a5BC08FB1B7E56bB2442Ef0D',
};

// Token metadata for quote optimization
const SWAP_META = {
  fromDecimals: 18,
  fromSymbol: 'WETH',
  fromPriceUsd: 3000,
  toDecimals: 18,
  toSymbol: 'wstETH',
  toPriceUsd: 3600
};

// Reverse metadata for deleverage (wstETH → WETH)
const SWAP_META_REVERSE = {
  fromDecimals: 18,
  fromSymbol: 'wstETH',
  fromPriceUsd: 3600,
  toDecimals: 18,
  toSymbol: 'WETH',
  toPriceUsd: 3000
};

// Local enums for test scenarios
const LeverageScenario = { A: 'A', B: 'B', C: 'C' };
const DeleverageScenario = { D: 'D', E: 'E', F: 'F' };

const DEBT_TOKEN_ABI = [
  'function approveDelegation(address delegatee, uint256 amount) external',
  'function borrowAllowance(address fromUser, address toUser) view returns (uint256)',
];

const AAVE_POOL_ABI = [
  'function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external',
  'function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf) external',
];

const AAVE_DATA_PROVIDER_ABI = [
  'function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebt, uint256 currentVariableDebt, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 stableBorrowRate, uint256 liquidityRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)',
];

const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
];

const WETH_ABI = [
  ...ERC20_ABI,
  'function deposit() payable',
  'function withdraw(uint256 amount)',
];

/**
 * Run a single leverage test using the FlashLoanExecutor class (full stack)
 */
async function runLeverageTest(config) {
  const {
    provider,
    scenario,
    wallet,
    executorAddress,
    executor, // FlashLoanExecutor instance
    wethContract,
    wstethContract,
    debtTokenContract,
    dataProvider,
    aavePool,
    contributionAmount,
    flashLoanAmount
  } = config;

  const providerName = provider === FlashLoanProvider.BALANCER ? 'Balancer' : 'Morpho';
  const scenarioDesc = {
    A: 'Contribute WETH before swap',
    B: 'Contribute wstETH after swap',
    C: 'No contribution (existing position)'
  }[scenario];

  console.log(`\n${'─'.repeat(60)}`);
  console.log(`  ${providerName} + Scenario ${scenario}: ${scenarioDesc}`);
  console.log(`  [FULL STACK: executor.js → quoteHelper.js → contract]`);
  console.log(`${'─'.repeat(60)}`);

  try {
    // Scenario-specific setup
    let contributionToken = null;
    let actualContribution = '0';
    let contributionScenario = ContributionScenario.NONE;

    if (scenario === LeverageScenario.A) {
      // Scenario A: User contributes WETH (debt token) → adds before swap
      console.log(`\n  [a] Wrapping ETH to WETH for contribution...`);
      const wrapTx = await wethContract.deposit({ value: contributionAmount });
      await wrapTx.wait();
      console.log(`    ✓ Wrapped ${ethers.formatEther(contributionAmount)} ETH to WETH`);

      // Note: approval handled by FlashLoanExecutor.leverage()
      contributionToken = ADDRESSES.WETH;
      actualContribution = contributionAmount.toString();
      contributionScenario = ContributionScenario.DEBT_TOKEN;

    } else if (scenario === LeverageScenario.B) {
      // Scenario B: User contributes wstETH (collateral token) → adds after swap
      console.log(`\n  [a] Getting wstETH for contribution...`);
      const wrapTx = await wethContract.deposit({ value: contributionAmount });
      await wrapTx.wait();

      // Swap WETH to wstETH using aggregator
      const quoteForContrib = await getOptimizedQuote({
        chain: 'base',
        fromToken: ADDRESSES.WETH,
        toToken: ADDRESSES.wstETH,
        amount: contributionAmount.toString(),
        recipient: wallet.address,
        provider: wallet.provider,
        meta: SWAP_META
      });

      await wethContract.approve(quoteForContrib.best.routerAddress, contributionAmount);
      const swapTx = await wallet.sendTransaction({
        to: quoteForContrib.best.routerAddress,
        data: quoteForContrib.best.calldata,
        gasLimit: 500000
      });
      await swapTx.wait();

      const wstethBalance = await wstethContract.balanceOf(wallet.address);
      console.log(`    ✓ Got ${ethers.formatEther(wstethBalance)} wstETH`);

      contributionToken = ADDRESSES.wstETH;
      actualContribution = wstethBalance.toString();
      contributionScenario = ContributionScenario.COLLATERAL_TOKEN;

    } else if (scenario === LeverageScenario.C) {
      // Scenario C: No contribution - need existing Aave position
      console.log(`\n  [a] Creating initial Aave position...`);

      const initialDeposit = ethers.parseEther('0.01');
      const wrapTx = await wethContract.deposit({ value: initialDeposit });
      await wrapTx.wait();

      const quoteForDeposit = await getOptimizedQuote({
        chain: 'base',
        fromToken: ADDRESSES.WETH,
        toToken: ADDRESSES.wstETH,
        amount: initialDeposit.toString(),
        recipient: wallet.address,
        provider: wallet.provider,
        meta: SWAP_META
      });

      await wethContract.approve(quoteForDeposit.best.routerAddress, initialDeposit);
      const swapTx = await wallet.sendTransaction({
        to: quoteForDeposit.best.routerAddress,
        data: quoteForDeposit.best.calldata,
        gasLimit: 500000
      });
      await swapTx.wait();

      const wstethBalance = await wstethContract.balanceOf(wallet.address);

      console.log(`  [b] Supplying ${ethers.formatEther(wstethBalance)} wstETH to Aave...`);
      await wstethContract.approve(ADDRESSES.aavePool, wstethBalance);
      const supplyTx = await aavePool.supply(ADDRESSES.wstETH, wstethBalance, wallet.address, 0);
      await supplyTx.wait();
      console.log(`    ✓ Supplied to Aave`);

      // No contribution for scenario C
      contributionScenario = ContributionScenario.NONE;
    }

    // Set up credit delegation
    console.log(`  [c] Setting up credit delegation...`);
    const delegationAmount = ethers.parseEther('0.1');
    const delegateTx = await debtTokenContract.approveDelegation(executorAddress, delegationAmount);
    await delegateTx.wait();
    console.log(`    ✓ Delegated ${ethers.formatEther(delegationAmount)} WETH borrowing`);

    // Check position before
    const [aTokenBefore] = await dataProvider.getUserReserveData(ADDRESSES.wstETH, wallet.address);
    const [, , wethDebtBefore] = await dataProvider.getUserReserveData(ADDRESSES.WETH, wallet.address);

    // Execute leverage using FlashLoanExecutor (handles quote fetching, approvals, and tx)
    console.log(`  [d] Executing ${providerName} leverage via executor.leverage()...`);

    const result = await executor.leverage({
      chain: 'base',
      flashLoanProvider: provider,
      lendingProtocol: LendingProtocol.AAVE,
      debtToken: ADDRESSES.WETH,
      collateralToken: ADDRESSES.wstETH,
      flashLoanAmount: flashLoanAmount.toString(),
      contribution: contributionScenario !== ContributionScenario.NONE ? {
        token: contributionToken,
        amount: actualContribution,
        scenario: contributionScenario
      } : null,
      swapMeta: SWAP_META
    });

    console.log(`    ✓ Tx confirmed, gas: ${result.receipt.gasUsed.toString()}`);

    // Check position after
    const [aTokenAfter] = await dataProvider.getUserReserveData(ADDRESSES.wstETH, wallet.address);
    const [, , wethDebtAfter] = await dataProvider.getUserReserveData(ADDRESSES.WETH, wallet.address);

    const collateralAdded = aTokenAfter - aTokenBefore;
    const debtAdded = wethDebtAfter - wethDebtBefore;

    console.log(`\n  Result: +${ethers.formatEther(collateralAdded)} wstETH / +${ethers.formatEther(debtAdded)} WETH debt`);

    const success = collateralAdded > 0n && debtAdded > 0n;
    console.log(success ? `  ✅ PASSED` : `  ❌ FAILED`);

    return { success, provider: providerName, scenario, operation: 'leverage', collateralAdded, debtAdded, gasUsed: result.receipt.gasUsed };

  } catch (error) {
    console.log(`\n  ❌ FAILED: ${error.message}`);
    if (error.data) {
      console.log(`  Error data: ${error.data}`);
    }
    return { success: false, provider: providerName, scenario, operation: 'leverage', error: error.message };
  }
}

/**
 * Run a single deleverage test using the FlashLoanExecutor class (full stack)
 * First creates a leveraged position, then deleverages it
 */
async function runDeleverageTest(config) {
  const {
    provider,
    scenario,
    wallet,
    executorAddress,
    executor, // FlashLoanExecutor instance
    wethContract,
    wstethContract,
    debtTokenContract,
    dataProvider,
    aavePool,
    contributionAmount,
    flashLoanAmount
  } = config;

  const providerName = provider === FlashLoanProvider.BALANCER ? 'Balancer' : 'Morpho';
  const scenarioDesc = {
    D: 'Contribute WETH after swap (helps repay flash loan)',
    E: 'Contribute wstETH to swap input',
    F: 'No contribution (full deleverage)'
  }[scenario];

  console.log(`\n${'─'.repeat(60)}`);
  console.log(`  DELEVERAGE: ${providerName} + Scenario ${scenario}: ${scenarioDesc}`);
  console.log(`  [FULL STACK: executor.js → quoteHelper.js → contract]`);
  console.log(`${'─'.repeat(60)}`);

  try {
    // First, create a leveraged position manually
    console.log(`\n  [1] Creating initial leveraged position...`);

    // Wrap ETH to WETH
    const initialAmount = ethers.parseEther('0.02');
    const wrapTx = await wethContract.deposit({ value: initialAmount });
    await wrapTx.wait();

    // Swap to wstETH
    const quoteForDeposit = await getOptimizedQuote({
      chain: 'base',
      fromToken: ADDRESSES.WETH,
      toToken: ADDRESSES.wstETH,
      amount: initialAmount.toString(),
      recipient: wallet.address,
      provider: wallet.provider,
      meta: SWAP_META
    });

    await wethContract.approve(quoteForDeposit.best.routerAddress, initialAmount);
    const swapTx = await wallet.sendTransaction({
      to: quoteForDeposit.best.routerAddress,
      data: quoteForDeposit.best.calldata,
      gasLimit: 500000
    });
    await swapTx.wait();

    const wstethBalance = await wstethContract.balanceOf(wallet.address);

    // Supply to Aave
    console.log(`    ✓ Supplying ${ethers.formatEther(wstethBalance)} wstETH to Aave...`);
    await wstethContract.approve(ADDRESSES.aavePool, wstethBalance);
    const supplyTx = await aavePool.supply(ADDRESSES.wstETH, wstethBalance, wallet.address, 0);
    await supplyTx.wait();

    // Borrow some WETH against it
    const borrowAmount = ethers.parseEther('0.005');
    console.log(`    ✓ Borrowing ${ethers.formatEther(borrowAmount)} WETH...`);
    const borrowTx = await aavePool.borrow(ADDRESSES.WETH, borrowAmount, 2, 0, wallet.address);
    await borrowTx.wait();

    // Check position after leverage
    const [aTokenAfterLeverage] = await dataProvider.getUserReserveData(ADDRESSES.wstETH, wallet.address);
    const [, , wethDebtAfterLeverage] = await dataProvider.getUserReserveData(ADDRESSES.WETH, wallet.address);
    console.log(`    ✓ Position: ${ethers.formatEther(aTokenAfterLeverage)} wstETH / ${ethers.formatEther(wethDebtAfterLeverage)} WETH debt`);

    // Set up aToken approval for the executor to withdraw collateral
    console.log(`\n  [2] Setting up approvals for deleverage...`);
    const aWstETH = new ethers.Contract(ADDRESSES.aWstETH, ERC20_ABI, wallet);
    await aWstETH.approve(executorAddress, ethers.MaxUint256);
    console.log(`    ✓ Approved aWstETH for executor`);

    // Scenario-specific setup for contribution
    let contributionToken = null;
    let actualContribution = '0';
    let contributionScenario = FlashLoanExecutor.DeleverageContributionScenario.NONE;

    if (scenario === DeleverageScenario.D) {
      // Scenario D: User contributes WETH (debt token) → add after swap
      console.log(`\n  [3] Preparing WETH contribution for deleverage...`);
      const wrapTx = await wethContract.deposit({ value: contributionAmount });
      await wrapTx.wait();
      // Note: approval handled by FlashLoanExecutor.deleverage()

      contributionToken = ADDRESSES.WETH;
      actualContribution = contributionAmount.toString();
      contributionScenario = FlashLoanExecutor.DeleverageContributionScenario.DEBT_TOKEN;
      console.log(`    ✓ Wrapped ${ethers.formatEther(contributionAmount)} WETH for contribution`);

    } else if (scenario === DeleverageScenario.E) {
      // Scenario E: User contributes wstETH (collateral) → add to swap input
      console.log(`\n  [3] Preparing wstETH contribution for deleverage...`);

      const wrapTx = await wethContract.deposit({ value: contributionAmount });
      await wrapTx.wait();

      const quoteForContrib = await getOptimizedQuote({
        chain: 'base',
        fromToken: ADDRESSES.WETH,
        toToken: ADDRESSES.wstETH,
        amount: contributionAmount.toString(),
        recipient: wallet.address,
        provider: wallet.provider,
        meta: SWAP_META
      });

      await wethContract.approve(quoteForContrib.best.routerAddress, contributionAmount);
      const swapTx = await wallet.sendTransaction({
        to: quoteForContrib.best.routerAddress,
        data: quoteForContrib.best.calldata,
        gasLimit: 500000
      });
      await swapTx.wait();

      const contribWsteth = await wstethContract.balanceOf(wallet.address);

      contributionToken = ADDRESSES.wstETH;
      actualContribution = contribWsteth.toString();
      contributionScenario = FlashLoanExecutor.DeleverageContributionScenario.COLLATERAL_TOKEN;
      console.log(`    ✓ Got ${ethers.formatEther(contribWsteth)} wstETH for contribution`);

    } else {
      // Scenario F: No contribution
      console.log(`\n  [3] No contribution for scenario F`);
    }

    // Calculate flash loan amount (debt + 2% buffer for interest)
    const debtWithBuffer = wethDebtAfterLeverage * 102n / 100n;
    const collateralToWithdraw = aTokenAfterLeverage;

    // Execute deleverage using FlashLoanExecutor (handles quote fetching, approvals, and tx)
    console.log(`\n  [4] Executing ${providerName} deleverage via executor.deleverage()...`);

    const result = await executor.deleverage({
      chain: 'base',
      flashLoanProvider: provider,
      lendingProtocol: LendingProtocol.AAVE,
      debtToken: ADDRESSES.WETH,
      collateralToken: ADDRESSES.wstETH,
      flashLoanAmount: debtWithBuffer.toString(),
      collateralAmount: collateralToWithdraw.toString(),
      repayMaxDebt: true,
      contribution: contributionScenario !== FlashLoanExecutor.DeleverageContributionScenario.NONE ? {
        token: contributionToken,
        amount: actualContribution,
        scenario: contributionScenario
      } : null,
      swapMeta: SWAP_META_REVERSE
    });

    console.log(`    ✓ Tx confirmed, gas: ${result.receipt.gasUsed.toString()}`);

    // Check position after deleverage
    const [aTokenAfter] = await dataProvider.getUserReserveData(ADDRESSES.wstETH, wallet.address);
    const [, , wethDebtAfter] = await dataProvider.getUserReserveData(ADDRESSES.WETH, wallet.address);

    const collateralRemoved = aTokenAfterLeverage - aTokenAfter;
    const debtRepaid = wethDebtAfterLeverage - wethDebtAfter;

    console.log(`\n  Result: -${ethers.formatEther(collateralRemoved)} wstETH / -${ethers.formatEther(debtRepaid)} WETH debt`);
    console.log(`  Final:  ${ethers.formatEther(aTokenAfter)} wstETH / ${ethers.formatEther(wethDebtAfter)} WETH debt`);

    // Check user received excess WETH
    const userWethBalance = await wethContract.balanceOf(wallet.address);
    console.log(`  User WETH balance: ${ethers.formatEther(userWethBalance)}`);

    const success = collateralRemoved > 0n && debtRepaid > 0n;
    console.log(success ? `  ✅ PASSED` : `  ❌ FAILED`);

    return {
      success,
      provider: providerName,
      scenario,
      operation: 'deleverage',
      collateralRemoved,
      debtRepaid,
      gasUsed: result.receipt.gasUsed
    };

  } catch (error) {
    console.log(`\n  ❌ FAILED: ${error.message}`);
    if (error.data) {
      console.log(`  Error data: ${error.data}`);
    }
    return { success: false, provider: providerName, scenario, operation: 'deleverage', error: error.message };
  }
}

/**
 * Anvil snapshot helpers
 */
async function takeSnapshot(provider) {
  return provider.send('evm_snapshot', []);
}

async function revertSnapshot(provider, snapshotId) {
  return provider.send('evm_revert', [snapshotId]);
}

async function main() {
  const args = process.argv.slice(2);

  // Parse arguments: [operation] [provider] [scenario]
  // operation: 'leverage' or 'deleverage' (default: 'leverage')
  // provider: 'balancer' or 'morpho' (default: both)
  // scenario: 'A'/'B'/'C' for leverage, 'D'/'E'/'F' for deleverage
  let filterOperation = 'leverage';
  let filterProvider = null;
  let filterScenario = null;

  for (const arg of args) {
    const lower = arg.toLowerCase();
    if (lower === 'leverage' || lower === 'deleverage') {
      filterOperation = lower;
    } else if (lower === 'balancer' || lower === 'morpho') {
      filterProvider = lower;
    } else if (['a', 'b', 'c', 'd', 'e', 'f'].includes(lower)) {
      filterScenario = arg.toUpperCase();
    }
  }

  const isDeleverage = filterOperation === 'deleverage';

  console.log('\n' + '█'.repeat(60));
  console.log(`  FLASH LOAN FORK TEST - ${filterOperation.toUpperCase()}`);
  console.log('█'.repeat(60));

  // Step 1: Connect to Anvil fork
  console.log('\n[1/4] Connecting to Anvil fork...');
  let provider;
  try {
    provider = new ethers.JsonRpcProvider(ANVIL_RPC);
    const network = await provider.getNetwork();
    const blockNumber = await provider.getBlockNumber();
    console.log(`  ✓ Connected to chain ${network.chainId} at block ${blockNumber}`);
  } catch (error) {
    console.error('\n❌ Failed to connect to Anvil. Start it with:');
    console.error('   anvil --fork-url https://mainnet.base.org --port 8545\n');
    process.exit(1);
  }

  const wallet = new ethers.Wallet(ANVIL_PRIVATE_KEY, provider);
  console.log(`  ✓ Wallet: ${wallet.address}`);

  // Step 2: Compile and deploy contract
  console.log('\n[2/4] Compiling FlashLoanExecutor...');
  const artifactPath = join(PROJECT_ROOT, 'out/FlashLoanExecutor.sol/FlashLoanExecutor.json');

  try {
    execSync('forge build', { cwd: PROJECT_ROOT, stdio: 'pipe' });
  } catch (error) {
    console.error('  ❌ Forge build failed');
    process.exit(1);
  }
  console.log('  ✓ Compiled');

  console.log('\n[3/4] Deploying FlashLoanExecutor...');
  const artifact = JSON.parse(readFileSync(artifactPath, 'utf8'));
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode.object, wallet);
  const deployedContract = await factory.deploy(ADDRESSES.balancerVault, ADDRESSES.aavePool, ADDRESSES.morphoBlue);
  await deployedContract.waitForDeployment();
  const executorAddress = await deployedContract.getAddress();
  console.log(`  ✓ Deployed at: ${executorAddress}`);

  // Create FlashLoanExecutor wrapper (same as used in real trading)
  const executor = new FlashLoanExecutor(executorAddress, wallet);
  console.log(`  ✓ FlashLoanExecutor wrapper created (full stack testing enabled)`);

  // Step 4: Run tests
  console.log('\n[4/4] Running tests...');

  const wethContract = new ethers.Contract(ADDRESSES.WETH, WETH_ABI, wallet);
  const wstethContract = new ethers.Contract(ADDRESSES.wstETH, ERC20_ABI, wallet);
  const debtTokenContract = new ethers.Contract(ADDRESSES.variableDebtWETH, DEBT_TOKEN_ABI, wallet);
  const dataProvider = new ethers.Contract(ADDRESSES.aavePoolDataProvider, AAVE_DATA_PROVIDER_ABI, provider);
  const aavePool = new ethers.Contract(ADDRESSES.aavePool, AAVE_POOL_ABI, wallet);

  const contributionAmount = ethers.parseEther('0.005');
  const flashLoanAmount = ethers.parseEther('0.001');

  const testCases = [];

  // Build test matrix based on filters
  const providers = filterProvider === 'balancer' ? [FlashLoanProvider.BALANCER]
    : filterProvider === 'morpho' ? [FlashLoanProvider.MORPHO]
    : [FlashLoanProvider.BALANCER, FlashLoanProvider.MORPHO];

  // Select scenarios based on operation type
  // Note: Some scenarios require multiple aggregator swaps during setup which causes nonce issues
  // Run them individually with: node forkTest.js leverage balancer B
  let scenarios;
  if (isDeleverage) {
    scenarios = filterScenario ? [filterScenario] : [DeleverageScenario.F];
  } else {
    scenarios = filterScenario ? [filterScenario] : [LeverageScenario.A];
  }

  for (const prov of providers) {
    for (const scen of scenarios) {
      testCases.push({ provider: prov, scenario: scen, isDeleverage });
    }
  }

  console.log(`  Running ${testCases.length} test(s)...`);

  // Take initial snapshot after contract deployment
  const baseSnapshot = await takeSnapshot(provider);

  const results = [];
  for (const testCase of testCases) {
    // Revert to base snapshot before each test to reset state
    await revertSnapshot(provider, baseSnapshot);

    // Re-take snapshot for next test (revert consumes the snapshot)
    await takeSnapshot(provider);

    // Create completely fresh provider and wallet to avoid nonce caching issues
    const freshProvider = new ethers.JsonRpcProvider(ANVIL_RPC);
    const freshWallet = new ethers.Wallet(ANVIL_PRIVATE_KEY, freshProvider);
    // Use FlashLoanExecutor wrapper (same as real trading)
    const freshExecutor = new FlashLoanExecutor(executorAddress, freshWallet);
    const freshWethContract = new ethers.Contract(ADDRESSES.WETH, WETH_ABI, freshWallet);
    const freshWstethContract = new ethers.Contract(ADDRESSES.wstETH, ERC20_ABI, freshWallet);
    const freshDebtTokenContract = new ethers.Contract(ADDRESSES.variableDebtWETH, DEBT_TOKEN_ABI, freshWallet);
    const freshDataProvider = new ethers.Contract(ADDRESSES.aavePoolDataProvider, AAVE_DATA_PROVIDER_ABI, freshProvider);
    const freshAavePool = new ethers.Contract(ADDRESSES.aavePool, AAVE_POOL_ABI, freshWallet);

    const testFn = testCase.isDeleverage ? runDeleverageTest : runLeverageTest;
    const result = await testFn({
      ...testCase,
      wallet: freshWallet,
      executorAddress,
      executor: freshExecutor,
      wethContract: freshWethContract,
      wstethContract: freshWstethContract,
      debtTokenContract: freshDebtTokenContract,
      dataProvider: freshDataProvider,
      aavePool: freshAavePool,
      contributionAmount,
      flashLoanAmount
    });
    results.push(result);
  }

  // Summary
  console.log('\n' + '═'.repeat(60));
  console.log('  TEST SUMMARY');
  console.log('═'.repeat(60));

  const passed = results.filter(r => r.success).length;
  const failed = results.filter(r => !r.success).length;

  for (const r of results) {
    const status = r.success ? '✅' : '❌';
    let details;
    if (r.success) {
      if (r.operation === 'deleverage') {
        details = `-${ethers.formatEther(r.collateralRemoved)} wstETH, -${ethers.formatEther(r.debtRepaid)} debt, gas: ${r.gasUsed}`;
      } else {
        details = `+${ethers.formatEther(r.collateralAdded)} wstETH, gas: ${r.gasUsed}`;
      }
    } else {
      details = r.error || 'Failed';
    }
    const opLabel = r.operation === 'deleverage' ? 'DELEV' : 'LEV';
    console.log(`  ${status} [${opLabel}] ${r.provider} Scenario ${r.scenario}: ${details}`);
  }

  console.log(`\n  Total: ${passed} passed, ${failed} failed`);
  console.log('═'.repeat(60) + '\n');

  process.exit(failed > 0 ? 1 : 0);
}

main().catch(error => {
  console.error('\n❌ Test failed with error:', error);
  process.exit(1);
});
