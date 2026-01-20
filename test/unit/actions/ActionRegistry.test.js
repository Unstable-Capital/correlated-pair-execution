/**
 * Unit tests for ActionRegistry.js
 *
 * Run with: node test/unit/actions/ActionRegistry.test.js
 */

import assert from 'assert';
import { ActionRegistry, createDefaultRegistry } from '../../../services/actions/ActionRegistry.js';
import { Action } from '../../../services/constants.js';

// Test helper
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

// Async test helper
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

// Mock handler factory
function createMockHandler(name, handledActions, executeResult = { position: 'NEUTRAL' }) {
  return {
    name,
    canHandle: (action) => handledActions.includes(action),
    execute: async (action, context) => {
      return typeof executeResult === 'function' ? executeResult(action, context) : executeResult;
    },
  };
}

// Mock context factory
function createMockContext(position = 'NEUTRAL') {
  return {
    determinePosition: () => position,
    fetchPosition: async () => {},
  };
}

console.log('ActionRegistry.js Tests\n');

let passed = 0;
let failed = 0;

// ========== Constructor Tests ==========
console.log('--- Constructor Tests ---');

if (test('ActionRegistry can be instantiated', () => {
  const registry = new ActionRegistry();
  assert.ok(registry instanceof ActionRegistry);
  assert.ok(Array.isArray(registry.handlers));
  assert.strictEqual(registry.handlers.length, 0);
})) passed++; else failed++;

// ========== register Tests ==========
console.log('\n--- register Tests ---');

if (test('register adds handler to registry', () => {
  const registry = new ActionRegistry();
  const handler = createMockHandler('TestHandler', ['ACTION1']);
  registry.register(handler);
  assert.strictEqual(registry.handlers.length, 1);
})) passed++; else failed++;

if (test('register returns this for chaining', () => {
  const registry = new ActionRegistry();
  const handler1 = createMockHandler('Handler1', ['ACTION1']);
  const handler2 = createMockHandler('Handler2', ['ACTION2']);

  const result = registry.register(handler1).register(handler2);

  assert.strictEqual(result, registry);
  assert.strictEqual(registry.handlers.length, 2);
})) passed++; else failed++;

if (test('register throws for invalid handler (no canHandle)', () => {
  const registry = new ActionRegistry();
  const invalidHandler = { execute: async () => {} };

  try {
    registry.register(invalidHandler);
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('canHandle'));
  }
})) passed++; else failed++;

if (test('register throws for invalid handler (no execute)', () => {
  const registry = new ActionRegistry();
  const invalidHandler = { canHandle: () => true };

  try {
    registry.register(invalidHandler);
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('execute'));
  }
})) passed++; else failed++;

if (test('register throws for null handler', () => {
  const registry = new ActionRegistry();

  try {
    registry.register(null);
    assert.fail('Should have thrown');
  } catch (err) {
    assert.ok(err.message.includes('Handler'));
  }
})) passed++; else failed++;

// ========== getHandler Tests ==========
console.log('\n--- getHandler Tests ---');

if (test('getHandler returns handler for matching action', () => {
  const registry = new ActionRegistry();
  const handler = createMockHandler('TestHandler', [Action.LONG_TOKEN0]);
  registry.register(handler);

  const found = registry.getHandler(Action.LONG_TOKEN0);
  assert.strictEqual(found, handler);
})) passed++; else failed++;

if (test('getHandler returns null for unmatched action', () => {
  const registry = new ActionRegistry();
  const handler = createMockHandler('TestHandler', [Action.LONG_TOKEN0]);
  registry.register(handler);

  const found = registry.getHandler(Action.LONG_TOKEN1);
  assert.strictEqual(found, null);
})) passed++; else failed++;

if (test('getHandler returns first matching handler', () => {
  const registry = new ActionRegistry();
  const handler1 = createMockHandler('Handler1', [Action.LONG_TOKEN0]);
  const handler2 = createMockHandler('Handler2', [Action.LONG_TOKEN0]);
  registry.register(handler1).register(handler2);

  const found = registry.getHandler(Action.LONG_TOKEN0);
  assert.strictEqual(found, handler1);
})) passed++; else failed++;

if (test('getHandler returns null for empty registry', () => {
  const registry = new ActionRegistry();
  const found = registry.getHandler(Action.LONG_TOKEN0);
  assert.strictEqual(found, null);
})) passed++; else failed++;

// ========== hasHandler Tests ==========
console.log('\n--- hasHandler Tests ---');

if (test('hasHandler returns true when handler exists', () => {
  const registry = new ActionRegistry();
  registry.register(createMockHandler('TestHandler', [Action.LONG_TOKEN0]));

  assert.strictEqual(registry.hasHandler(Action.LONG_TOKEN0), true);
})) passed++; else failed++;

if (test('hasHandler returns false when no handler exists', () => {
  const registry = new ActionRegistry();
  registry.register(createMockHandler('TestHandler', [Action.LONG_TOKEN0]));

  assert.strictEqual(registry.hasHandler(Action.CLOSE_LONG_TOKEN1), false);
})) passed++; else failed++;

if (test('hasHandler returns false for empty registry', () => {
  const registry = new ActionRegistry();
  assert.strictEqual(registry.hasHandler(Action.LONG_TOKEN0), false);
})) passed++; else failed++;

// ========== execute Tests ==========
console.log('\n--- execute Tests ---');

if (await testAsync('execute calls handler execute method', async () => {
  const registry = new ActionRegistry();
  let calledWith = null;

  const handler = {
    name: 'TestHandler',
    canHandle: (a) => a === Action.LONG_TOKEN0,
    execute: async (action, context) => {
      calledWith = { action, context };
      return { position: 'TOKEN0_FULLY_LEVERAGED' };
    },
  };

  registry.register(handler);
  const context = createMockContext();

  await registry.execute(Action.LONG_TOKEN0, context);

  assert.strictEqual(calledWith.action, Action.LONG_TOKEN0);
  assert.strictEqual(calledWith.context, context);
})) passed++; else failed++;

if (await testAsync('execute returns handler result', async () => {
  const registry = new ActionRegistry();
  const handler = createMockHandler('TestHandler', [Action.LONG_TOKEN0], {
    position: 'TOKEN0_FULLY_LEVERAGED',
    lastHash: '0xabc123',
  });

  registry.register(handler);
  const context = createMockContext();

  const result = await registry.execute(Action.LONG_TOKEN0, context);

  assert.strictEqual(result.position, 'TOKEN0_FULLY_LEVERAGED');
  assert.strictEqual(result.lastHash, '0xabc123');
})) passed++; else failed++;

if (await testAsync('execute handles NO_ACTION without calling handler', async () => {
  const registry = new ActionRegistry();
  let handlerCalled = false;

  const handler = {
    name: 'TestHandler',
    canHandle: () => true, // Would handle any action
    execute: async () => {
      handlerCalled = true;
      return { position: 'FAIL' };
    },
  };

  registry.register(handler);
  const context = createMockContext('NEUTRAL');

  const result = await registry.execute(Action.NO_ACTION, context);

  assert.strictEqual(handlerCalled, false);
  assert.strictEqual(result.position, 'NEUTRAL');
})) passed++; else failed++;

if (await testAsync('execute returns position when no handler found', async () => {
  const registry = new ActionRegistry();
  const context = createMockContext('TOKEN0');

  const result = await registry.execute(Action.LONG_TOKEN0, context);

  assert.strictEqual(result.position, 'TOKEN0');
})) passed++; else failed++;

// ========== listHandlers Tests ==========
console.log('\n--- listHandlers Tests ---');

if (test('listHandlers returns handler names', () => {
  const registry = new ActionRegistry();
  registry.register(createMockHandler('Handler1', []));
  registry.register(createMockHandler('Handler2', []));
  registry.register(createMockHandler('Handler3', []));

  const names = registry.listHandlers();

  assert.deepStrictEqual(names, ['Handler1', 'Handler2', 'Handler3']);
})) passed++; else failed++;

if (test('listHandlers returns empty array for empty registry', () => {
  const registry = new ActionRegistry();
  const names = registry.listHandlers();
  assert.deepStrictEqual(names, []);
})) passed++; else failed++;

// ========== listSupportedActions Tests ==========
console.log('\n--- listSupportedActions Tests ---');

if (test('listSupportedActions returns actions with handlers', () => {
  const registry = new ActionRegistry();
  registry.register(createMockHandler('LeverageHandler', [
    Action.LONG_TOKEN0,
    Action.LONG_TOKEN1,
  ]));
  registry.register(createMockHandler('DeleverageHandler', [
    Action.CLOSE_LONG_TOKEN0,
  ]));

  const supported = registry.listSupportedActions();

  assert.ok(supported.includes(Action.LONG_TOKEN0));
  assert.ok(supported.includes(Action.LONG_TOKEN1));
  assert.ok(supported.includes(Action.CLOSE_LONG_TOKEN0));
  assert.ok(!supported.includes(Action.CLOSE_LONG_TOKEN1));
})) passed++; else failed++;

if (test('listSupportedActions returns empty array for empty registry', () => {
  const registry = new ActionRegistry();
  const supported = registry.listSupportedActions();
  assert.deepStrictEqual(supported, []);
})) passed++; else failed++;

// ========== createDefaultRegistry Tests ==========
console.log('\n--- createDefaultRegistry Tests ---');

if (test('createDefaultRegistry returns ActionRegistry instance', () => {
  const registry = createDefaultRegistry();
  assert.ok(registry instanceof ActionRegistry);
})) passed++; else failed++;

if (test('createDefaultRegistry has handlers registered', () => {
  const registry = createDefaultRegistry();
  assert.ok(registry.handlers.length > 0);
})) passed++; else failed++;

if (test('createDefaultRegistry has LeverageHandler', () => {
  const registry = createDefaultRegistry();
  const names = registry.listHandlers();
  assert.ok(names.includes('LeverageHandler'));
})) passed++; else failed++;

if (test('createDefaultRegistry has SupplyWithdrawHandler', () => {
  const registry = createDefaultRegistry();
  const names = registry.listHandlers();
  assert.ok(names.includes('SupplyWithdrawHandler'));
})) passed++; else failed++;

if (test('createDefaultRegistry has ErrorFixHandler', () => {
  const registry = createDefaultRegistry();
  const names = registry.listHandlers();
  assert.ok(names.includes('ErrorFixHandler'));
})) passed++; else failed++;

if (test('createDefaultRegistry can handle LONG_TOKEN0', () => {
  const registry = createDefaultRegistry();
  assert.ok(registry.hasHandler(Action.LONG_TOKEN0));
})) passed++; else failed++;

if (test('createDefaultRegistry can handle LONG_TOKEN1', () => {
  const registry = createDefaultRegistry();
  assert.ok(registry.hasHandler(Action.LONG_TOKEN1));
})) passed++; else failed++;

if (test('createDefaultRegistry can handle CLOSE_LONG_TOKEN0', () => {
  const registry = createDefaultRegistry();
  assert.ok(registry.hasHandler(Action.CLOSE_LONG_TOKEN0));
})) passed++; else failed++;

if (test('createDefaultRegistry can handle CLOSE_LONG_TOKEN1', () => {
  const registry = createDefaultRegistry();
  assert.ok(registry.hasHandler(Action.CLOSE_LONG_TOKEN1));
})) passed++; else failed++;

if (test('createDefaultRegistry can handle TOKEN0_SUPPLY', () => {
  const registry = createDefaultRegistry();
  assert.ok(registry.hasHandler(Action.TOKEN0_SUPPLY));
})) passed++; else failed++;

if (test('createDefaultRegistry can handle FIX actions', () => {
  const registry = createDefaultRegistry();
  assert.ok(registry.hasHandler(Action.FIX_TOKEN0_COLLATERAL_AND_DEBT));
})) passed++; else failed++;

// ========== Handler Priority Tests ==========
console.log('\n--- Handler Priority Tests ---');

if (test('Handlers are checked in registration order', () => {
  const registry = new ActionRegistry();
  const callOrder = [];

  const handler1 = {
    name: 'Handler1',
    canHandle: (a) => { callOrder.push('Handler1'); return false; },
    execute: async () => ({ position: 'H1' }),
  };

  const handler2 = {
    name: 'Handler2',
    canHandle: (a) => { callOrder.push('Handler2'); return true; },
    execute: async () => ({ position: 'H2' }),
  };

  registry.register(handler1).register(handler2);
  registry.getHandler('ANY_ACTION');

  assert.deepStrictEqual(callOrder, ['Handler1', 'Handler2']);
})) passed++; else failed++;

// ========== Edge Cases ==========
console.log('\n--- Edge Cases ---');

if (test('Registry handles action that matches multiple handlers', () => {
  const registry = new ActionRegistry();
  const handler1 = createMockHandler('Handler1', [Action.LONG_TOKEN0], { position: 'H1' });
  const handler2 = createMockHandler('Handler2', [Action.LONG_TOKEN0], { position: 'H2' });

  registry.register(handler1).register(handler2);

  // Should return first handler
  const handler = registry.getHandler(Action.LONG_TOKEN0);
  assert.strictEqual(handler.name, 'Handler1');
})) passed++; else failed++;

if (await testAsync('execute with handler that returns function result', async () => {
  const registry = new ActionRegistry();

  const handler = {
    name: 'DynamicHandler',
    canHandle: (a) => a === 'DYNAMIC',
    execute: async (action, context) => {
      return { position: `DYNAMIC_${context.determinePosition()}` };
    },
  };

  registry.register(handler);
  const context = createMockContext('TOKEN0');

  const result = await registry.execute('DYNAMIC', context);
  assert.strictEqual(result.position, 'DYNAMIC_TOKEN0');
})) passed++; else failed++;

// ========== Summary ==========
console.log('\n--- Summary ---');
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);

if (failed > 0) {
  process.exitCode = 1;
}
