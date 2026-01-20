/**
 * Action Handlers Module
 *
 * Provides a modular, extensible architecture for executing trading actions.
 *
 * Usage:
 *   import { actionRegistry } from './actions/index.js';
 *   await actionRegistry.execute(action, context);
 *
 * Or with custom registry:
 *   import { ActionRegistry, LeverageHandler, SupplyWithdrawHandler } from './actions/index.js';
 *   const registry = new ActionRegistry().register(new LeverageHandler());
 *
 * Or with dependency injection:
 *   import { createActionRegistry } from './actions/index.js';
 *   const registry = createActionRegistry({ swapExecutor, lendingProviderManager });
 */

// Import for local use in factory function
import { ActionRegistry as _ActionRegistry } from './ActionRegistry.js';
import { LeverageHandler as _LeverageHandler } from './LeverageHandler.js';
import { SupplyWithdrawHandler as _SupplyWithdrawHandler } from './SupplyWithdrawHandler.js';
import { ErrorFixHandler as _ErrorFixHandler } from './ErrorFixHandler.js';

// Context
export { ActionContext, createMockActionContext } from './ActionContext.js';

// Base class and handlers
export { ActionHandler } from './ActionHandler.js';
export { LeverageHandler } from './LeverageHandler.js';
export { SupplyWithdrawHandler } from './SupplyWithdrawHandler.js';
export { ErrorFixHandler } from './ErrorFixHandler.js';

// Registry
export { ActionRegistry, createDefaultRegistry, actionRegistry } from './ActionRegistry.js';

/**
 * Create an ActionRegistry with dependency injection.
 * Use this for testing or custom configurations.
 *
 * @param {Object} [deps] - Dependencies to inject into handlers
 * @param {Object} [deps.swapExecutor] - ISwapExecutor instance
 * @param {Object} [deps.lendingProviderManager] - ILendingProviderManager instance
 * @returns {ActionRegistry}
 */
export function createActionRegistry(deps = {}) {
  return new _ActionRegistry()
    .register(new _LeverageHandler(deps))
    .register(new _SupplyWithdrawHandler(deps))
    .register(new _ErrorFixHandler(deps));
}
