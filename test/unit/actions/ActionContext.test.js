/**
 * Unit tests for ActionContext.
 *
 * Run with: node test/unit/actions/ActionContext.test.js
 */

import assert from 'assert';
import { ActionContext, createMockActionContext } from '../../../services/actions/ActionContext.js';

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

// Create base valid params
function createValidParams(overrides = {}) {
  // Mock TokenService
  const mockTokenService = {
    token0: { address: '0xtoken0', symbol: 'TOKEN0', decimals: 18 },
    token1: { address: '0xtoken1', symbol: 'TOKEN1', decimals: 18 },
    contracts: { token0: {}, token1: {} },
    get: (slot) => slot === 'token0'
      ? { address: '0xtoken0', symbol: 'TOKEN0', decimals: 18 }
      : { address: '0xtoken1', symbol: 'TOKEN1', decimals: 18 },
    getOppositeSlot: (slot) => slot === 'token0' ? 'token1' : 'token0',
    getContract: (slot) => ({}),
    getAddress: (slot) => slot === 'token0' ? '0xtoken0' : '0xtoken1',
    getSymbol: (slot) => slot === 'token0' ? 'TOKEN0' : 'TOKEN1',
    getDecimals: (slot) => 18,
  };

  return {
    tokenService: mockTokenService,
    signer: { address: '0xuser' },
    lendingProviderManager: { totalPosition: {} },
    chain: 'base',
    fetchPosition: async () => ({}),
    determinePosition: () => 'NEUTRAL',
    ...overrides,
  };
}

console.log('ActionContext Unit Tests\n');

let passed = 0;
let failed = 0;

// ========== Constructor Validation Tests ==========
console.log('--- Constructor Validation Tests ---');

if (test('throws if tokenService is missing', () => {
  const params = createValidParams();
  delete params.tokenService;
  assert.throws(() => new ActionContext(params), /tokenService is required/);
})) passed++; else failed++;

if (test('throws if signer is missing', () => {
  const params = createValidParams();
  delete params.signer;
  assert.throws(() => new ActionContext(params), /signer is required/);
})) passed++; else failed++;

if (test('throws if lendingProviderManager is missing', () => {
  const params = createValidParams();
  delete params.lendingProviderManager;
  assert.throws(() => new ActionContext(params), /lendingProviderManager is required/);
})) passed++; else failed++;

if (test('throws if chain is missing', () => {
  const params = createValidParams();
  delete params.chain;
  assert.throws(() => new ActionContext(params), /chain is required/);
})) passed++; else failed++;

if (test('throws if fetchPosition is not a function', () => {
  const params = createValidParams({ fetchPosition: 'not a function' });
  assert.throws(() => new ActionContext(params), /fetchPosition must be a function/);
})) passed++; else failed++;

if (test('throws if determinePosition is not a function', () => {
  const params = createValidParams({ determinePosition: null });
  assert.throws(() => new ActionContext(params), /determinePosition must be a function/);
})) passed++; else failed++;

if (test('creates with valid params', () => {
  const ctx = new ActionContext(createValidParams());
  assert.ok(ctx);
})) passed++; else failed++;

// ========== Default Values Tests ==========
console.log('\n--- Default Values Tests ---');

if (test('approveToken defaults to false', () => {
  const ctx = new ActionContext(createValidParams());
  assert.strictEqual(ctx.approveToken, false);
})) passed++; else failed++;

if (test('requireLido defaults to false', () => {
  const ctx = new ActionContext(createValidParams());
  assert.strictEqual(ctx.requireLido, false);
})) passed++; else failed++;

if (test('signalPrice defaults to null', () => {
  const ctx = new ActionContext(createValidParams());
  assert.strictEqual(ctx.signalPrice, null);
})) passed++; else failed++;

if (test('cfg defaults to empty object', () => {
  const ctx = new ActionContext(createValidParams());
  assert.deepStrictEqual(ctx.cfg, {});
})) passed++; else failed++;

if (test('swapExecutor defaults to null', () => {
  const ctx = new ActionContext(createValidParams());
  assert.strictEqual(ctx.swapExecutor, null);
})) passed++; else failed++;

// ========== Explicit Values Tests ==========
console.log('\n--- Explicit Values Tests ---');

if (test('accepts explicit approveToken=true', () => {
  const ctx = new ActionContext(createValidParams({ approveToken: true }));
  assert.strictEqual(ctx.approveToken, true);
})) passed++; else failed++;

if (test('accepts explicit requireLido=true', () => {
  const ctx = new ActionContext(createValidParams({ requireLido: true }));
  assert.strictEqual(ctx.requireLido, true);
})) passed++; else failed++;

if (test('accepts explicit signalPrice', () => {
  const ctx = new ActionContext(createValidParams({ signalPrice: 1234.56 }));
  assert.strictEqual(ctx.signalPrice, 1234.56);
})) passed++; else failed++;

if (test('accepts explicit cfg', () => {
  const cfg = { someOption: true };
  const ctx = new ActionContext(createValidParams({ cfg }));
  assert.strictEqual(ctx.cfg.someOption, true);
})) passed++; else failed++;

// ========== Immutability Tests ==========
console.log('\n--- Immutability Tests ---');

if (test('context is frozen', () => {
  const ctx = new ActionContext(createValidParams());
  assert.ok(Object.isFrozen(ctx));
})) passed++; else failed++;

if (test('cannot modify frozen properties', () => {
  const ctx = new ActionContext(createValidParams());
  assert.throws(() => {
    ctx.chain = 'arbitrum';
  }, /Cannot assign to read only property/);
})) passed++; else failed++;

// ========== getToken Tests ==========
console.log('\n--- getToken Tests ---');

if (test('getToken returns token0 data', () => {
  const ctx = new ActionContext(createValidParams());
  const token = ctx.getToken('token0');
  assert.strictEqual(token.address, '0xtoken0');
  assert.strictEqual(token.symbol, 'TOKEN0');
})) passed++; else failed++;

if (test('getToken returns token1 data', () => {
  const ctx = new ActionContext(createValidParams());
  const token = ctx.getToken('token1');
  assert.strictEqual(token.address, '0xtoken1');
  assert.strictEqual(token.symbol, 'TOKEN1');
})) passed++; else failed++;

// ========== getTokenContract Tests ==========
console.log('\n--- getTokenContract Tests ---');

if (test('getTokenContract returns token0 contract', () => {
  const token0Contract = { balance: 100 };
  const mockTokenService = {
    ...createValidParams().tokenService,
    contracts: { token0: token0Contract, token1: {} },
    getContract: (slot) => slot === 'token0' ? token0Contract : {},
  };
  const ctx = new ActionContext(createValidParams({ tokenService: mockTokenService }));
  assert.strictEqual(ctx.getTokenContract('token0'), token0Contract);
})) passed++; else failed++;

if (test('getTokenContract returns token1 contract', () => {
  const token1Contract = { balance: 200 };
  const mockTokenService = {
    ...createValidParams().tokenService,
    contracts: { token0: {}, token1: token1Contract },
    getContract: (slot) => slot === 'token1' ? token1Contract : {},
  };
  const ctx = new ActionContext(createValidParams({ tokenService: mockTokenService }));
  assert.strictEqual(ctx.getTokenContract('token1'), token1Contract);
})) passed++; else failed++;

// ========== getOppositeSlot Tests ==========
console.log('\n--- getOppositeSlot Tests ---');

if (test('getOppositeSlot of token0 is token1', () => {
  const ctx = new ActionContext(createValidParams());
  assert.strictEqual(ctx.getOppositeSlot('token0'), 'token1');
})) passed++; else failed++;

if (test('getOppositeSlot of token1 is token0', () => {
  const ctx = new ActionContext(createValidParams());
  assert.strictEqual(ctx.getOppositeSlot('token1'), 'token0');
})) passed++; else failed++;

// ========== getUserAddress Tests ==========
console.log('\n--- getUserAddress Tests ---');

if (test('getUserAddress returns signer address', () => {
  const ctx = new ActionContext(createValidParams({ signer: { address: '0xABC123' } }));
  assert.strictEqual(ctx.getUserAddress(), '0xABC123');
})) passed++; else failed++;

// ========== with() Tests ==========
console.log('\n--- with() Tests ---');

if (test('with() creates new context with overrides', () => {
  const ctx = new ActionContext(createValidParams({ chain: 'base' }));
  const newCtx = ctx.with({ chain: 'arbitrum' });

  assert.strictEqual(ctx.chain, 'base');
  assert.strictEqual(newCtx.chain, 'arbitrum');
  assert.notStrictEqual(ctx, newCtx);
})) passed++; else failed++;

if (test('with() preserves non-overridden properties', () => {
  const ctx = new ActionContext(createValidParams({
    chain: 'base',
    approveToken: true,
    signalPrice: 100,
  }));
  const newCtx = ctx.with({ signalPrice: 200 });

  assert.strictEqual(newCtx.chain, 'base');
  assert.strictEqual(newCtx.approveToken, true);
  assert.strictEqual(newCtx.signalPrice, 200);
})) passed++; else failed++;

if (test('with() returns a new frozen context', () => {
  const ctx = new ActionContext(createValidParams());
  const newCtx = ctx.with({ signalPrice: 999 });
  assert.ok(Object.isFrozen(newCtx));
})) passed++; else failed++;

// ========== toObject() Tests ==========
console.log('\n--- toObject() Tests ---');

if (test('toObject returns plain object with all properties', () => {
  const ctx = new ActionContext(createValidParams({
    chain: 'base',
    approveToken: true,
    signalPrice: 123,
  }));
  const obj = ctx.toObject();

  assert.strictEqual(obj.chain, 'base');
  assert.strictEqual(obj.approveToken, true);
  assert.strictEqual(obj.signalPrice, 123);
  assert.ok(obj.tokenService);
  assert.ok(obj.signer);
  assert.ok(obj.fetchPosition);
  assert.ok(obj.determinePosition);
})) passed++; else failed++;

if (test('toObject result is not frozen', () => {
  const ctx = new ActionContext(createValidParams());
  const obj = ctx.toObject();
  assert.ok(!Object.isFrozen(obj));
})) passed++; else failed++;

// ========== createMockActionContext Tests ==========
console.log('\n--- createMockActionContext Tests ---');

if (test('createMockActionContext returns valid ActionContext', () => {
  const ctx = createMockActionContext();
  assert.ok(ctx instanceof ActionContext);
})) passed++; else failed++;

if (test('createMockActionContext accepts overrides', () => {
  const ctx = createMockActionContext({ chain: 'arbitrum', approveToken: true });
  assert.strictEqual(ctx.chain, 'arbitrum');
  assert.strictEqual(ctx.approveToken, true);
})) passed++; else failed++;

if (test('createMockActionContext provides working fetchPosition', async () => {
  const ctx = createMockActionContext();
  const result = await ctx.fetchPosition();
  assert.ok(result);
})) passed++; else failed++;

if (test('createMockActionContext provides working determinePosition', () => {
  const ctx = createMockActionContext();
  const result = ctx.determinePosition();
  assert.strictEqual(result, 'NEUTRAL');
})) passed++; else failed++;

if (test('createMockActionContext provides working getToken', () => {
  const ctx = createMockActionContext();
  const token = ctx.getToken('token0');
  assert.ok(token.address);
  assert.ok(token.symbol);
  assert.ok(token.decimals);
})) passed++; else failed++;

// Cleanup
console.log();
console.log(`ActionContext tests completed: ${passed} passed, ${failed} failed`);

if (failed > 0) process.exit(1);
