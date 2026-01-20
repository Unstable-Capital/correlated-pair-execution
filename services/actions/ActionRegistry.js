/**
 * Action Registry
 *
 * Manages action handlers and routes actions to the appropriate handler.
 * This provides:
 *
 * 1. Handler registration and lookup
 * 2. Unified execute() interface
 * 3. Handler chain of responsibility pattern
 *
 * Usage:
 *   const registry = new ActionRegistry();
 *   registry.register(new LeverageHandler());
 *   registry.register(new SupplyWithdrawHandler());
 *   registry.register(new ErrorFixHandler());
 *
 *   await registry.execute(Action.LONG_TOKEN0, context);
 */

import { Action } from '../constants.js';

export class ActionRegistry {
  constructor() {
    /** @type {Array<import('./ActionHandler.js').ActionHandler>} */
    this.handlers = [];
  }

  /**
   * Register an action handler.
   * @param {import('./ActionHandler.js').ActionHandler} handler
   * @returns {this} - For chaining
   */
  register(handler) {
    if (!handler || typeof handler.canHandle !== 'function' || typeof handler.execute !== 'function') {
      throw new Error('[ActionRegistry] Handler must implement canHandle() and execute()');
    }
    this.handlers.push(handler);
    return this;
  }

  /**
   * Get the handler for an action.
   * @param {string} action - Action enum value
   * @returns {import('./ActionHandler.js').ActionHandler|null}
   */
  getHandler(action) {
    for (const handler of this.handlers) {
      if (handler.canHandle(action)) {
        return handler;
      }
    }
    return null;
  }

  /**
   * Check if an action has a registered handler.
   * @param {string} action - Action enum value
   * @returns {boolean}
   */
  hasHandler(action) {
    return this.getHandler(action) !== null;
  }

  /**
   * Execute an action using the appropriate handler.
   * @param {string} action - Action enum value
   * @param {Object} context - Execution context
   * @returns {Promise<{position: string, lastHash?: string}>}
   */
  async execute(action, context) {
    // Handle NO_ACTION specially
    if (action === Action.NO_ACTION) {
      console.log(`[ActionRegistry] No action to execute: ${action}`);
      const position = context.determinePosition();
      return { position };
    }

    // Find handler
    const handler = this.getHandler(action);
    if (!handler) {
      console.warn(`[ActionRegistry] No handler registered for action: ${action}`);
      const position = context.determinePosition();
      return { position };
    }

    // Execute
    return handler.execute(action, context);
  }

  /**
   * List all registered handlers.
   * @returns {Array<string>}
   */
  listHandlers() {
    return this.handlers.map(h => h.name);
  }

  /**
   * Get all actions that have registered handlers.
   * @returns {Array<string>}
   */
  listSupportedActions() {
    const actions = [];
    for (const action of Object.values(Action)) {
      if (this.hasHandler(action)) {
        actions.push(action);
      }
    }
    return actions;
  }
}

// Pre-configured registry with all handlers
import { LeverageHandler } from './LeverageHandler.js';
import { SupplyWithdrawHandler } from './SupplyWithdrawHandler.js';
import { ErrorFixHandler } from './ErrorFixHandler.js';

/**
 * Create a fully-configured action registry with all handlers.
 * @returns {ActionRegistry}
 */
export function createDefaultRegistry() {
  return new ActionRegistry()
    .register(new LeverageHandler())
    .register(new SupplyWithdrawHandler())
    .register(new ErrorFixHandler());
}

// Export singleton default registry
export const actionRegistry = createDefaultRegistry();
