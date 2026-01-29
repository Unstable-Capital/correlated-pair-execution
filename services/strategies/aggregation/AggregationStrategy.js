/**
 * Base class for data aggregation strategies.
 *
 * Aggregation strategies are responsible for grouping raw swap events into
 * clean aggregated records. Different strategies may group by time bins,
 * blocks, or other units.
 *
 * Each strategy must implement:
 * - getUnitKey(swap): Get the aggregation unit key for a swap
 * - aggregate(unitKey, swaps, prevRecord): Aggregate swaps into a single record
 * - aggregateLido(unitKey, lidoRecords, prevRecord): Aggregate Lido records
 * - generateUnitRange(startKey, endKey): Generate all unit keys in a range
 * - isFinalized(unitKey, currentKey): Check if a unit can no longer change
 * - getCurrentUnitKey(): Get the current unit key
 * - buildCleanData(swaps, lido): Build clean data from raw data
 *
 * This is a minimal interface - each strategy implements its own logic.
 */
export class AggregationStrategy {
  /**
   * @param {Object} config - Strategy configuration
   * @param {boolean} config.requireLido - Whether Lido price data is required
   */
  constructor(config) {
    if (new.target === AggregationStrategy) {
      throw new Error('AggregationStrategy is abstract and cannot be instantiated directly');
    }
    this.config = config;
    this.requireLido = config.requireLido ?? false;
  }

  /**
   * Get the unit key for a swap (e.g., bin timestamp or block number).
   * @param {Object} swap - Raw swap with timestamp, blockNumber, logIndex, midPrice
   * @returns {number|string} - Unit identifier
   */
  getUnitKey(swap) {
    throw new Error('getUnitKey must be implemented by subclass');
  }

  /**
   * Get the unit key from an aggregated record.
   * This is the inverse of getUnitKey - extracts the key from the output record.
   * @param {Object} record - Aggregated clean data record
   * @returns {number|string} - Unit identifier (blockNumber or timestamp depending on strategy)
   */
  getRecordKey(record) {
    throw new Error('getRecordKey must be implemented by subclass');
  }

  /**
   * Aggregate swaps within a unit into a single record.
   * @param {number|string} unitKey - The unit identifier
   * @param {Array<Object>} swaps - Swaps in this unit (may be empty)
   * @param {Object|null} prevRecord - Previous clean record for carry-forward
   * @returns {Object} - Aggregated record with at minimum: timestamp, lastMidPrice
   */
  aggregate(unitKey, swaps, prevRecord) {
    throw new Error('aggregate must be implemented by subclass');
  }

  /**
   * Aggregate Lido records within a unit.
   * @param {number|string} unitKey - The unit identifier
   * @param {Array<Object>} lidoRecords - Lido records in this unit
   * @param {Object|null} prevRecord - Previous record for carry-forward
   * @returns {Object} - Aggregated Lido record with lidoPrice, totalPooledEther, totalShares
   */
  aggregateLido(unitKey, lidoRecords, prevRecord) {
    throw new Error('aggregateLido must be implemented by subclass');
  }

  /**
   * Generate all unit keys between start and end (inclusive).
   * Used for filling gaps when no swaps occurred in a unit.
   * @param {number|string} startKey - First unit key
   * @param {number|string} endKey - Last unit key
   * @returns {Array<number|string>} - All unit keys in range
   */
  generateUnitRange(startKey, endKey) {
    throw new Error('generateUnitRange must be implemented by subclass');
  }

  /**
   * Check if a unit is finalized (can no longer receive new data).
   * @param {number|string} unitKey - The unit to check
   * @param {number|string} currentKey - Current unit key
   * @returns {boolean} - True if unit is finalized
   */
  isFinalized(unitKey, currentKey) {
    throw new Error('isFinalized must be implemented by subclass');
  }

  /**
   * Get the current unit key (representing "now").
   * @returns {number|string} - Current unit key
   */
  getCurrentUnitKey() {
    throw new Error('getCurrentUnitKey must be implemented by subclass');
  }

  /**
   * Build clean data from historical swaps and Lido records.
   * Each strategy implements its own aggregation logic.
   * @param {Array<Object>} swaps - Raw swap history
   * @param {Array<Object>} lido - Lido price history (can be empty if not required)
   * @returns {Array<Object>} - Aggregated clean data records
   */
  buildCleanData(swaps, lido) {
    throw new Error('buildCleanData must be implemented by subclass');
  }
}
