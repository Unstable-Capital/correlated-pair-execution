/**
 * VirtualPositionTracker
 *
 * Tracks virtual position state per (windowBlocks, BPS) combination for data collection.
 * Wraps the production PositionStateMachine to ensure identical signal-to-action logic.
 *
 * Virtual positions prevent re-logging the same signal zone. A signal is only
 * "interesting" when it causes a virtual position change (e.g., NEUTRAL -> TOKEN0).
 */

import { PositionStateMachine } from '../positionStateMachine.js';
import { Position, Action } from '../constants.js';

/**
 * Map action → resulting position for virtual tracking.
 * Mirrors production positions: SUPPLY states are distinct from NEUTRAL so the
 * first entry into a mean-revert zone is logged, then suppressed while staying
 * in that zone (production PositionStateMachine returns NO_ACTION for
 * TOKEN0_MEAN_REVERT + TOKEN0_SUPPLY, which keeps the position unchanged).
 */
const ACTION_TO_POSITION = {
  [Action.LONG_TOKEN0]: Position.TOKEN0,
  [Action.LONG_TOKEN1]: Position.TOKEN1,
  [Action.CLOSE_LONG_TOKEN0]: Position.NEUTRAL,
  [Action.CLOSE_LONG_TOKEN1]: Position.NEUTRAL,
  [Action.WITHDRAW_AND_LONG_TOKEN0]: Position.TOKEN0,
  [Action.WITHDRAW_AND_LONG_TOKEN1]: Position.TOKEN1,
  [Action.CLOSE_LONG_TOKEN0_AND_SUPPLY]: Position.TOKEN0_SUPPLY,
  [Action.CLOSE_LONG_TOKEN1_AND_SUPPLY]: Position.TOKEN1_SUPPLY,
  [Action.TOKEN0_SUPPLY]: Position.TOKEN0_SUPPLY,
  [Action.TOKEN1_SUPPLY]: Position.TOKEN1_SUPPLY,
  [Action.TOKEN0_WITHDRAW]: Position.NEUTRAL,
  [Action.TOKEN1_WITHDRAW]: Position.NEUTRAL,
};

export class VirtualPositionTracker {
  constructor() {
    // Use flashLoanMode so combined actions (WITHDRAW_AND_LONG, CLOSE_LONG_AND_SUPPLY)
    // skip intermediate NEUTRAL — matching production behavior where these are single-step.
    this.stateMachine = new PositionStateMachine({ flashLoanMode: true });
    // Map: "windowBlocks|bps" -> { position, lastSignal, lastSignalBlock }
    this.positions = new Map();
  }

  /**
   * Process a signal and return whether it triggers a position change.
   * Uses the production PositionStateMachine.determineAction() for identical logic.
   *
   * @param {string|number} windowBlocksKey - Window blocks value for keying
   * @param {number} bps - Signal BPS value
   * @param {string} signal - Computed signal (TOKEN0_BUY, TOKEN1_BUY, etc.)
   * @param {number} blockNumber - Current block number
   * @returns {{ triggered: boolean, action: string, previousPosition: string, newPosition: string }}
   */
  processSignal(windowBlocksKey, bps, signal, blockNumber) {
    const key = `${windowBlocksKey}|${bps}`;
    let state = this.positions.get(key);
    if (!state) {
      state = { position: Position.NEUTRAL, lastSignal: null, lastSignalBlock: null };
      this.positions.set(key, state);
    }

    const previousPosition = state.position;

    // Use production state machine's action lookup
    const action = this.stateMachine.determineAction(previousPosition, signal);

    // Derive new position from action
    const newPosition = (action === Action.NO_ACTION)
      ? previousPosition
      : (ACTION_TO_POSITION[action] ?? Position.NEUTRAL);

    // Only "triggered" if virtual position actually changed.
    // e.g., TOKEN0_BUY from TOKEN0 → LONG_TOKEN0 → TOKEN0 (no change, not triggered)
    // e.g., TOKEN0_MEAN_REVERT from NEUTRAL → TOKEN0_SUPPLY → NEUTRAL (no change, not triggered)
    if (newPosition === previousPosition) {
      return { triggered: false, action, previousPosition, newPosition };
    }

    state.position = newPosition;
    state.lastSignal = signal;
    state.lastSignalBlock = blockNumber;

    return { triggered: true, action, previousPosition, newPosition };
  }

  /**
   * Get current virtual position for a (windowBlocks, BPS) combination.
   * @param {string|number} windowBlocksKey
   * @param {number} bps
   * @returns {{ position: string, lastSignal: string|null, lastSignalBlock: number|null }}
   */
  getPosition(windowBlocksKey, bps) {
    const key = `${windowBlocksKey}|${bps}`;
    return this.positions.get(key) ?? { position: Position.NEUTRAL, lastSignal: null, lastSignalBlock: null };
  }

  /**
   * Serialize positions to a plain object for JSON persistence.
   * @returns {Object} Map entries as { key: value } pairs
   */
  serialize() {
    return Object.fromEntries(this.positions);
  }

  /**
   * Restore positions from a serialized object (from loadState).
   * @param {Object} obj - Serialized positions from serialize()
   */
  deserialize(obj) {
    this.positions = new Map(Object.entries(obj));
  }

  /**
   * Reset all virtual positions to NEUTRAL.
   */
  reset() {
    this.positions.clear();
  }
}
