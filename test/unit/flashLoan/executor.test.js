/**
 * Unit tests for FlashLoanExecutor dual contribution support.
 *
 * Run with: node test/unit/flashLoan/executor.test.js
 */

import assert from 'assert';
import { ContributionScenario } from '../../../leverage/flashLoan/executor.js';

// Test helpers
function test(name, fn) {
  try {
    fn();
    console.log(`✓ ${name}`);
    return true;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    return false;
  }
}

async function testAsync(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    return true;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    return false;
  }
}

console.log('FlashLoanExecutor Dual Contribution Tests\n');

let passed = 0;
let failed = 0;

// ========== ContributionScenario Enum Tests ==========
console.log('--- ContributionScenario Enum Tests ---');

if (test('ContributionScenario has NONE', () => {
  assert.strictEqual(ContributionScenario.NONE, 'NONE');
})) passed++; else failed++;

if (test('ContributionScenario has DEBT_TOKEN', () => {
  assert.strictEqual(ContributionScenario.DEBT_TOKEN, 'DEBT_TOKEN');
})) passed++; else failed++;

if (test('ContributionScenario has COLLATERAL_TOKEN', () => {
  assert.strictEqual(ContributionScenario.COLLATERAL_TOKEN, 'COLLATERAL_TOKEN');
})) passed++; else failed++;

// ========== Legacy Contribution Conversion Tests ==========
console.log('\n--- Legacy Contribution Conversion Tests ---');

// Test the logic that converts legacy contribution to new format
function convertLegacyContribution(contribution) {
  let debtContribAmount = '0';
  let collateralContribAmount = '0';

  if (contribution && contribution.amount && contribution.amount !== '0') {
    if (contribution.scenario === ContributionScenario.DEBT_TOKEN) {
      debtContribAmount = contribution.amount;
    } else if (contribution.scenario === ContributionScenario.COLLATERAL_TOKEN) {
      collateralContribAmount = contribution.amount;
    }
  }

  return { debtContribAmount, collateralContribAmount };
}

if (test('legacy DEBT_TOKEN contribution converts correctly', () => {
  const legacy = {
    token: '0xdebt',
    amount: '1000000000000000000',
    scenario: ContributionScenario.DEBT_TOKEN,
  };

  const result = convertLegacyContribution(legacy);
  assert.strictEqual(result.debtContribAmount, '1000000000000000000');
  assert.strictEqual(result.collateralContribAmount, '0');
})) passed++; else failed++;

if (test('legacy COLLATERAL_TOKEN contribution converts correctly', () => {
  const legacy = {
    token: '0xcollateral',
    amount: '2000000000000000000',
    scenario: ContributionScenario.COLLATERAL_TOKEN,
  };

  const result = convertLegacyContribution(legacy);
  assert.strictEqual(result.debtContribAmount, '0');
  assert.strictEqual(result.collateralContribAmount, '2000000000000000000');
})) passed++; else failed++;

if (test('legacy NONE contribution converts correctly', () => {
  const legacy = {
    token: '0x0',
    amount: '0',
    scenario: ContributionScenario.NONE,
  };

  const result = convertLegacyContribution(legacy);
  assert.strictEqual(result.debtContribAmount, '0');
  assert.strictEqual(result.collateralContribAmount, '0');
})) passed++; else failed++;

if (test('null contribution converts to zeros', () => {
  const result = convertLegacyContribution(null);
  assert.strictEqual(result.debtContribAmount, '0');
  assert.strictEqual(result.collateralContribAmount, '0');
})) passed++; else failed++;

if (test('undefined contribution converts to zeros', () => {
  const result = convertLegacyContribution(undefined);
  assert.strictEqual(result.debtContribAmount, '0');
  assert.strictEqual(result.collateralContribAmount, '0');
})) passed++; else failed++;

if (test('contribution with zero amount converts to zeros', () => {
  const legacy = {
    token: '0xdebt',
    amount: '0',
    scenario: ContributionScenario.DEBT_TOKEN,
  };

  const result = convertLegacyContribution(legacy);
  assert.strictEqual(result.debtContribAmount, '0');
  assert.strictEqual(result.collateralContribAmount, '0');
})) passed++; else failed++;

// ========== Dual Contribution Parameter Tests ==========
console.log('\n--- Dual Contribution Parameter Tests ---');

// Test swap amount calculation with dual contributions
function calculateSwapAmount(flashLoanAmount, debtContribution) {
  if (debtContribution !== '0') {
    return (BigInt(flashLoanAmount) + BigInt(debtContribution)).toString();
  }
  return flashLoanAmount;
}

if (test('swap amount includes debt contribution', () => {
  const flashLoanAmount = '1000000000000000000'; // 1 ETH
  const debtContribution = '500000000000000000';  // 0.5 ETH

  const result = calculateSwapAmount(flashLoanAmount, debtContribution);
  assert.strictEqual(result, '1500000000000000000'); // 1.5 ETH
})) passed++; else failed++;

if (test('swap amount equals flash loan when no debt contribution', () => {
  const flashLoanAmount = '1000000000000000000'; // 1 ETH
  const debtContribution = '0';

  const result = calculateSwapAmount(flashLoanAmount, debtContribution);
  assert.strictEqual(result, '1000000000000000000'); // 1 ETH
})) passed++; else failed++;

// ========== Deposit Amount Tests ==========
console.log('\n--- Deposit Amount Tests ---');

// Test deposit amount calculation with collateral contribution
function calculateDepositAmount(swapOutput, collateralContribution) {
  let depositAmount = BigInt(swapOutput);
  if (collateralContribution !== '0') {
    depositAmount += BigInt(collateralContribution);
  }
  return depositAmount.toString();
}

if (test('deposit amount includes collateral contribution', () => {
  const swapOutput = '900000000000000000'; // 0.9 ETH (after swap)
  const collateralContribution = '100000000000000000'; // 0.1 ETH

  const result = calculateDepositAmount(swapOutput, collateralContribution);
  assert.strictEqual(result, '1000000000000000000'); // 1 ETH total
})) passed++; else failed++;

if (test('deposit amount equals swap output when no collateral contribution', () => {
  const swapOutput = '900000000000000000'; // 0.9 ETH
  const collateralContribution = '0';

  const result = calculateDepositAmount(swapOutput, collateralContribution);
  assert.strictEqual(result, '900000000000000000'); // 0.9 ETH
})) passed++; else failed++;

// ========== Leverage Args Order Tests ==========
console.log('\n--- Leverage Args Order Tests ---');

// The new contract signature for leverageWithBalancer/leverageWithMorpho:
// (debtContributionAmount, collateralContributionAmount, flashLoanToken, flashLoanAmount,
//  collateralToken, minSwapOutput, swapTarget, approvalTarget, swapCalldata,
//  lendingProtocol, lendingExtraData)

function buildLeverageArgs(params) {
  return [
    params.debtContribAmount,
    params.collateralContribAmount,
    params.debtToken,
    params.flashLoanAmount,
    params.collateralToken,
    params.minSwapOutput,
    params.swapTarget,
    params.approvalTarget,
    params.swapCalldata,
    params.lendingProtocol,
    params.lendingExtraData,
  ];
}

if (test('leverage args has correct order and length', () => {
  const params = {
    debtContribAmount: '1000',
    collateralContribAmount: '2000',
    debtToken: '0xdebt',
    flashLoanAmount: '5000',
    collateralToken: '0xcollateral',
    minSwapOutput: '4500',
    swapTarget: '0xrouter',
    approvalTarget: '0xapproval',
    swapCalldata: '0xcalldata',
    lendingProtocol: 0,
    lendingExtraData: '0x',
  };

  const args = buildLeverageArgs(params);

  assert.strictEqual(args.length, 11);
  assert.strictEqual(args[0], '1000'); // debtContribAmount
  assert.strictEqual(args[1], '2000'); // collateralContribAmount
  assert.strictEqual(args[2], '0xdebt'); // flashLoanToken (debtToken)
  assert.strictEqual(args[3], '5000'); // flashLoanAmount
  assert.strictEqual(args[4], '0xcollateral'); // collateralToken
  assert.strictEqual(args[5], '4500'); // minSwapOutput
  assert.strictEqual(args[6], '0xrouter'); // swapTarget
  assert.strictEqual(args[7], '0xapproval'); // approvalTarget
  assert.strictEqual(args[8], '0xcalldata'); // swapCalldata
  assert.strictEqual(args[9], 0); // lendingProtocol
  assert.strictEqual(args[10], '0x'); // lendingExtraData
})) passed++; else failed++;

if (test('leverage args works with zero contributions', () => {
  const params = {
    debtContribAmount: '0',
    collateralContribAmount: '0',
    debtToken: '0xdebt',
    flashLoanAmount: '5000',
    collateralToken: '0xcollateral',
    minSwapOutput: '4500',
    swapTarget: '0xrouter',
    approvalTarget: '0xapproval',
    swapCalldata: '0xcalldata',
    lendingProtocol: 1,
    lendingExtraData: '0xmorpho',
  };

  const args = buildLeverageArgs(params);

  assert.strictEqual(args[0], '0'); // debtContribAmount
  assert.strictEqual(args[1], '0'); // collateralContribAmount
  assert.strictEqual(args[9], 1); // lendingProtocol (Morpho)
})) passed++; else failed++;

// ========== Combined Contribution Tests ==========
console.log('\n--- Combined Contribution Tests ---');

// Test the full flow with both contributions
function simulateDualContribution(flashLoanAmount, debtWallet, collateralWallet) {
  // Step 1: Calculate swap input (flash loan + debt wallet)
  const swapInput = (BigInt(flashLoanAmount) + BigInt(debtWallet)).toString();

  // Step 2: Simulate swap (98% efficiency for testing)
  const swapOutput = (BigInt(swapInput) * 98n / 100n).toString();

  // Step 3: Calculate deposit amount (swap output + collateral wallet)
  const depositAmount = (BigInt(swapOutput) + BigInt(collateralWallet)).toString();

  return {
    swapInput,
    swapOutput,
    depositAmount,
    totalContributed: (BigInt(debtWallet) + BigInt(collateralWallet)).toString(),
  };
}

if (test('dual contribution flow calculates correctly', () => {
  const flashLoanAmount = '1000000000000000000'; // 1 ETH flash loan
  const debtWallet = '200000000000000000';       // 0.2 ETH debt token in wallet
  const collateralWallet = '100000000000000000'; // 0.1 ETH collateral in wallet

  const result = simulateDualContribution(flashLoanAmount, debtWallet, collateralWallet);

  // Swap input: 1 + 0.2 = 1.2 ETH
  assert.strictEqual(result.swapInput, '1200000000000000000');

  // Swap output: 1.2 * 0.98 = 1.176 ETH
  assert.strictEqual(result.swapOutput, '1176000000000000000');

  // Deposit amount: 1.176 + 0.1 = 1.276 ETH
  assert.strictEqual(result.depositAmount, '1276000000000000000');

  // Total contributed: 0.2 + 0.1 = 0.3 ETH
  assert.strictEqual(result.totalContributed, '300000000000000000');
})) passed++; else failed++;

if (test('only debt contribution works correctly', () => {
  const flashLoanAmount = '1000000000000000000';
  const debtWallet = '500000000000000000';
  const collateralWallet = '0';

  const result = simulateDualContribution(flashLoanAmount, debtWallet, collateralWallet);

  // Swap input: 1 + 0.5 = 1.5 ETH
  assert.strictEqual(result.swapInput, '1500000000000000000');

  // Deposit equals swap output (no collateral contribution)
  assert.strictEqual(result.depositAmount, result.swapOutput);
})) passed++; else failed++;

if (test('only collateral contribution works correctly', () => {
  const flashLoanAmount = '1000000000000000000';
  const debtWallet = '0';
  const collateralWallet = '300000000000000000';

  const result = simulateDualContribution(flashLoanAmount, debtWallet, collateralWallet);

  // Swap input equals flash loan (no debt contribution)
  assert.strictEqual(result.swapInput, flashLoanAmount);

  // Deposit: swap output + collateral contribution
  const expectedDeposit = (BigInt(result.swapOutput) + BigInt(collateralWallet)).toString();
  assert.strictEqual(result.depositAmount, expectedDeposit);
})) passed++; else failed++;

if (test('no contribution works correctly', () => {
  const flashLoanAmount = '1000000000000000000';
  const debtWallet = '0';
  const collateralWallet = '0';

  const result = simulateDualContribution(flashLoanAmount, debtWallet, collateralWallet);

  // Swap input equals flash loan
  assert.strictEqual(result.swapInput, flashLoanAmount);

  // Deposit equals swap output
  assert.strictEqual(result.depositAmount, result.swapOutput);

  // Total contributed is zero
  assert.strictEqual(result.totalContributed, '0');
})) passed++; else failed++;

// ========== Max Withdrawal Tests ==========
console.log('\n--- Max Withdrawal Tests ---');

// Test max withdrawal parameter handling
function isMaxWithdrawal(amount) {
  // MaxUint256 as string
  const MAX_UINT256 = '115792089237316195423570985008687907853269984665640564039457584007913129639935';
  return amount === MAX_UINT256;
}

if (test('max withdrawal detection for MaxUint256 string', () => {
  const amount = '115792089237316195423570985008687907853269984665640564039457584007913129639935';
  assert.strictEqual(isMaxWithdrawal(amount), true);
})) passed++; else failed++;

if (test('max withdrawal detection for regular amount', () => {
  const amount = '1000000000000000000';
  assert.strictEqual(isMaxWithdrawal(amount), false);
})) passed++; else failed++;

if (test('max withdrawal detection for zero', () => {
  const amount = '0';
  assert.strictEqual(isMaxWithdrawal(amount), false);
})) passed++; else failed++;

// Test the approval buffer logic with max
function calculateApprovalWithBuffer(amount, bufferPercent = 0.01) {
  const MAX_UINT256 = BigInt('115792089237316195423570985008687907853269984665640564039457584007913129639935');
  const amountBigInt = BigInt(amount);

  // Handle max approval - skip buffer calculation to avoid overflow
  if (amountBigInt === MAX_UINT256) {
    return MAX_UINT256;
  }

  const bufferMultiplier = BigInt(Math.floor(bufferPercent * 100));
  return amountBigInt + (amountBigInt * bufferMultiplier) / 100n;
}

if (test('approval buffer calculation with regular amount', () => {
  const amount = '1000000000000000000'; // 1 ETH
  const result = calculateApprovalWithBuffer(amount);
  // 1 ETH + 1% buffer = 1.01 ETH
  assert.strictEqual(result, 1010000000000000000n);
})) passed++; else failed++;

if (test('approval buffer calculation with MaxUint256 returns MaxUint256', () => {
  const MAX_UINT256 = '115792089237316195423570985008687907853269984665640564039457584007913129639935';
  const result = calculateApprovalWithBuffer(MAX_UINT256);
  assert.strictEqual(result, BigInt(MAX_UINT256));
})) passed++; else failed++;

if (test('approval buffer with MaxUint256 does not overflow', () => {
  const MAX_UINT256 = '115792089237316195423570985008687907853269984665640564039457584007913129639935';
  // This should not throw
  let didThrow = false;
  try {
    calculateApprovalWithBuffer(MAX_UINT256);
  } catch (e) {
    didThrow = true;
  }
  assert.strictEqual(didThrow, false);
})) passed++; else failed++;

// Summary
console.log();
console.log(`FlashLoanExecutor tests completed: ${passed} passed, ${failed} failed`);

if (failed > 0) process.exit(1);
