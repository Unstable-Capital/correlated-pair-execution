/**
 * Action Handler Base Class
 *
 * Defines the interface for action handlers in the trading execution system.
 * Each handler is responsible for executing a specific set of related actions.
 *
 * Subclasses must implement:
 * - canHandle(action): Check if this handler can execute the action
 * - execute(action, context): Execute the action and return result
 */

/**
 * @typedef {import('./ActionContext.js').ActionContext} ActionContext
 */

export class ActionHandler {
  /**
   * @param {Object} [config]
   * @param {string} [config.name] - Handler name for logging
   */
  constructor(config = {}) {
    if (new.target === ActionHandler) {
      throw new Error('ActionHandler is abstract and cannot be instantiated directly');
    }
    this.name = config.name ?? this.constructor.name;
  }

  /**
   * Check if this handler can process the given action.
   * @param {string} action - Action enum value
   * @returns {boolean}
   */
  canHandle(action) {
    throw new Error(`${this.name}.canHandle() must be implemented by subclass`);
  }

  /**
   * Execute the action.
   * @param {string} action - Action enum value
   * @param {ActionContext} context - Execution context
   * @returns {Promise<ActionResult>}
   */
  async execute(action, context) {
    throw new Error(`${this.name}.execute() must be implemented by subclass`);
  }

  /**
   * Log action start.
   * @protected
   */
  _logStart(action, description) {
    console.log(`[${this.name}] ${description || action}`);
  }

}


/**
 * Action execution result.
 * @typedef {Object} ActionResult
 * @property {string} position - Updated position enum value
 * @property {string} [lastHash] - Transaction hash (if applicable)
 */
