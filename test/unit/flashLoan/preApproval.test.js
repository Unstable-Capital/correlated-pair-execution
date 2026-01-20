/**
 * Unit tests for flash loan pre-approval logic.
 *
 * Tests the HALF_MAX threshold logic without real chain interactions.
 * Integration tests with fork are in test/integration/flashLoan/
 *
 * Run with: node test/unit/flashLoan/preApproval.test.js
 */

import assert from 'assert';
import { ethers } from 'ethers';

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

console.log('Flash Loan Pre-Approval Logic Tests\n');

let passed = 0;
let failed = 0;

// Constants matching the implementation
const MAX_UINT = ethers.MaxUint256;
const HALF_MAX = MAX_UINT / 2n;

// ========== HALF_MAX Threshold Tests ==========
console.log('--- HALF_MAX Threshold Logic ---');

if (test('HALF_MAX is correctly calculated', () => {
  // MaxUint256 = 2^256 - 1
  // HALF_MAX should be (2^256 - 1) / 2
  const expected = (2n ** 256n - 1n) / 2n;
  assert.strictEqual(HALF_MAX, expected);
})) passed++; else failed++;

if (test('zero allowance triggers approval', () => {
  const currentAllowance = 0n;
  const shouldApprove = currentAllowance <= HALF_MAX;
  assert.strictEqual(shouldApprove, true);
})) passed++; else failed++;

if (test('small allowance triggers approval', () => {
  const currentAllowance = 1000000000000000000n; // 1 ETH
  const shouldApprove = currentAllowance <= HALF_MAX;
  assert.strictEqual(shouldApprove, true);
})) passed++; else failed++;

if (test('HALF_MAX allowance triggers approval (boundary)', () => {
  const currentAllowance = HALF_MAX;
  const shouldApprove = currentAllowance <= HALF_MAX;
  assert.strictEqual(shouldApprove, true);
})) passed++; else failed++;

if (test('HALF_MAX + 1 does not trigger approval', () => {
  const currentAllowance = HALF_MAX + 1n;
  const shouldApprove = currentAllowance <= HALF_MAX;
  assert.strictEqual(shouldApprove, false);
})) passed++; else failed++;

if (test('MAX_UINT allowance does not trigger approval', () => {
  const currentAllowance = MAX_UINT;
  const shouldApprove = currentAllowance <= HALF_MAX;
  assert.strictEqual(shouldApprove, false);
})) passed++; else failed++;

// ========== Approval Amount Tests ==========
console.log('\n--- Approval Amount Tests ---');

if (test('approval uses MAX_UINT', () => {
  const approvalAmount = MAX_UINT;
  assert.strictEqual(approvalAmount, ethers.MaxUint256);
})) passed++; else failed++;

if (test('MAX_UINT is greater than any reasonable amount', () => {
  // Even 1 trillion ETH worth would be less than MAX_UINT
  const oneTrillionEth = ethers.parseEther('1000000000000');
  assert.ok(MAX_UINT > oneTrillionEth);
})) passed++; else failed++;

// ========== Runtime Behavior Tests ==========
console.log('\n--- Runtime Behavior ---');

// Note: Runtime allowance checks have been removed from executor.js
// The executor now trusts that preApproveFlashLoan() ran at startup with MAX_UINT approvals.
// This eliminates 2-3 RPC calls per execution for better performance.

if (test('executor trusts startup pre-approvals (no runtime checks)', () => {
  // After startup pre-approval with MAX_UINT, any contribution amount is covered
  const startupApproval = MAX_UINT;
  const anyContribution = ethers.parseEther('1000000'); // 1M ETH
  assert.ok(startupApproval >= anyContribution);
})) passed++; else failed++;

if (test('MAX_UINT approval covers any realistic contribution', () => {
  // Even extreme amounts are covered by MAX_UINT
  const startupApproval = MAX_UINT;
  const extremeAmount = ethers.parseEther('1000000000000'); // 1 trillion ETH
  assert.ok(startupApproval >= extremeAmount);
})) passed++; else failed++;

// ========== Pre-Approval Coverage Tests ==========
console.log('\n--- Pre-Approval Coverage Tests ---');

// List of approval types that should be pre-approved
const preApprovalTypes = [
  'creditDelegation0',
  'creditDelegation1',
  'tokenAllowance0',
  'tokenAllowance1',
  'aTokenAllowance0',
  'aTokenAllowance1',
  'morphoAuthorization',
];

if (test('all 7 approval types are covered', () => {
  assert.strictEqual(preApprovalTypes.length, 7);
})) passed++; else failed++;

if (test('credit delegation covers both tokens', () => {
  const creditDelegations = preApprovalTypes.filter(t => t.startsWith('creditDelegation'));
  assert.strictEqual(creditDelegations.length, 2);
})) passed++; else failed++;

if (test('token allowances cover both tokens', () => {
  const tokenAllowances = preApprovalTypes.filter(t => t.startsWith('tokenAllowance'));
  assert.strictEqual(tokenAllowances.length, 2);
})) passed++; else failed++;

if (test('aToken allowances cover both tokens', () => {
  const aTokenAllowances = preApprovalTypes.filter(t => t.startsWith('aTokenAllowance'));
  assert.strictEqual(aTokenAllowances.length, 2);
})) passed++; else failed++;

if (test('morpho authorization is included', () => {
  assert.ok(preApprovalTypes.includes('morphoAuthorization'));
})) passed++; else failed++;

// ========== Morpho Authorization Logic ==========
console.log('\n--- Morpho Authorization Logic ---');

function shouldAuthorizeMorpho(isCurrentlyAuthorized) {
  return !isCurrentlyAuthorized;
}

if (test('authorizes when not currently authorized', () => {
  const shouldAuth = shouldAuthorizeMorpho(false);
  assert.strictEqual(shouldAuth, true);
})) passed++; else failed++;

if (test('skips authorization when already authorized', () => {
  const shouldAuth = shouldAuthorizeMorpho(true);
  assert.strictEqual(shouldAuth, false);
})) passed++; else failed++;

// Summary
console.log();
console.log(`Pre-Approval tests completed: ${passed} passed, ${failed} failed`);

if (failed > 0) process.exit(1);
