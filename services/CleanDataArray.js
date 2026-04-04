/**
 * Memory-efficient struct-of-arrays container for clean data records.
 *
 * Replaces Array<{ blockNumber, timestamp, lastMidPrice, rate0, rate1 }> with
 * parallel TypedArrays. Reduces per-record overhead from ~140 bytes (JS objects)
 * to ~32 bytes (5 typed array elements).
 *
 * Sentinel: rate0/rate1 use 1.0 (identity for multiply/divide) instead of null.
 * This preserves the `midPrice * (rate1 ?? 1) / (rate0 ?? 1)` consumer pattern —
 * `1.0 * 1.0 / 1.0 = 1.0` is the correct no-op for non-detrended pairs.
 */

const GROWTH_FACTOR = 2;

export class CleanDataArray {
  /**
   * @param {number} capacity - Initial capacity (number of records)
   */
  constructor(capacity) {
    const cap = Math.max(capacity, 64);
    this._capacity = cap;
    this._length = 0;
    this.blockNumbers = new Uint32Array(cap);
    this.timestamps = new Uint32Array(cap);
    this.midPrices = new Float64Array(cap);
    this.rate0 = new Float64Array(cap).fill(1.0);
    this.rate1 = new Float64Array(cap).fill(1.0);
  }

  /** Logical length (number of records stored). */
  get length() {
    return this._length;
  }

  /**
   * Create a CleanDataArray from an array of plain objects.
   * Useful for tests and migration.
   * @param {Array<Object>} records - [{ blockNumber, timestamp, lastMidPrice, rate0, rate1 }]
   * @returns {CleanDataArray}
   */
  static from(records) {
    const arr = new CleanDataArray(records.length);
    for (const r of records) {
      arr.push(
        r.blockNumber ?? 0,
        r.timestamp ?? 0,
        r.lastMidPrice ?? 0,
        r.rate0 ?? 1.0,
        r.rate1 ?? 1.0,
      );
    }
    return arr;
  }

  /**
   * Append a record. Grows capacity if needed (2x reallocation).
   * @param {number} blockNumber
   * @param {number} timestamp
   * @param {number} midPrice
   * @param {number} [r0=1.0] - rate0 (1.0 = no detrend)
   * @param {number} [r1=1.0] - rate1 (1.0 = no detrend)
   */
  push(blockNumber, timestamp, midPrice, r0 = 1.0, r1 = 1.0) {
    if (this._length >= this._capacity) {
      this._grow(this._capacity * GROWTH_FACTOR);
    }
    const i = this._length;
    this.blockNumbers[i] = blockNumber;
    this.timestamps[i] = timestamp;
    this.midPrices[i] = midPrice;
    this.rate0[i] = r0;
    this.rate1[i] = r1;
    this._length++;
  }

  /**
   * Set a record at an existing index.
   * @param {number} i - Index (must be < length)
   * @param {number} blockNumber
   * @param {number} timestamp
   * @param {number} midPrice
   * @param {number} [r0=1.0]
   * @param {number} [r1=1.0]
   */
  set(i, blockNumber, timestamp, midPrice, r0 = 1.0, r1 = 1.0) {
    if (i < 0 || i >= this._length) throw new RangeError(`CleanDataArray.set: index ${i} out of bounds (length=${this._length})`);
    this.blockNumbers[i] = blockNumber;
    this.timestamps[i] = timestamp;
    this.midPrices[i] = midPrice;
    this.rate0[i] = r0;
    this.rate1[i] = r1;
  }

  /**
   * Get a record as a plain object (cold path — do NOT use in hot loops).
   * @param {number} i - Index
   * @returns {{ blockNumber: number, timestamp: number, lastMidPrice: number, rate0: number, rate1: number }}
   */
  get(i) {
    if (i < 0 || i >= this._length) return undefined;
    return {
      blockNumber: this.blockNumbers[i],
      timestamp: this.timestamps[i],
      lastMidPrice: this.midPrices[i],
      rate0: this.rate0[i],
      rate1: this.rate1[i],
    };
  }

  /**
   * Binary search for the first index where blockNumbers[i] >= targetBlock.
   * Returns this._length if all blocks are less than targetBlock.
   * @param {number} targetBlock
   * @returns {number}
   */
  binarySearchBlock(targetBlock) {
    let lo = 0;
    let hi = this._length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.blockNumbers[mid] < targetBlock) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /**
   * Binary search for the first index where timestamps[i] >= targetTs.
   * @param {number} targetTs
   * @returns {number}
   */
  binarySearchTimestamp(targetTs) {
    let lo = 0;
    let hi = this._length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.timestamps[mid] < targetTs) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /**
   * Trim records with blockNumber < cutoffBlock.
   * Uses copyWithin to shift data left, then adjusts length.
   * @param {number} cutoffBlock
   * @returns {number} Number of records removed
   */
  trimBefore(cutoffBlock) {
    const firstKeep = this.binarySearchBlock(cutoffBlock);
    if (firstKeep <= 0) return 0;
    return this._removePrefix(firstKeep);
  }

  /**
   * Trim records with timestamp < cutoffTs.
   * @param {number} cutoffTs
   * @returns {number} Number of records removed
   */
  trimBeforeTimestamp(cutoffTs) {
    const firstKeep = this.binarySearchTimestamp(cutoffTs);
    if (firstKeep <= 0) return 0;
    return this._removePrefix(firstKeep);
  }

  /**
   * Return a new CleanDataArray containing records from startIdx to endIdx (exclusive).
   * COPIES data — safe from parent mutation.
   * @param {number} startIdx
   * @param {number} [endIdx] - Defaults to this._length
   * @returns {CleanDataArray}
   */
  slice(startIdx, endIdx) {
    const start = Math.max(0, startIdx);
    const end = endIdx !== undefined ? Math.min(endIdx, this._length) : this._length;
    const len = Math.max(0, end - start);
    const result = new CleanDataArray(len || 1);
    if (len > 0) {
      result.blockNumbers.set(this.blockNumbers.subarray(start, end));
      result.timestamps.set(this.timestamps.subarray(start, end));
      result.midPrices.set(this.midPrices.subarray(start, end));
      result.rate0.set(this.rate0.subarray(start, end));
      result.rate1.set(this.rate1.subarray(start, end));
      result._length = len;
    }
    return result;
  }

  /**
   * Iterator yielding plain objects (for `for...of`, `persistCleanData`, etc.).
   * Cold path — allocates an object per iteration.
   */
  *[Symbol.iterator]() {
    for (let i = 0; i < this._length; i++) {
      yield this.get(i);
    }
  }

  // --- Internal ---

  /** Remove the first `count` records by shifting remaining data left. */
  _removePrefix(count) {
    if (count <= 0) return 0;
    if (count >= this._length) {
      const removed = this._length;
      this._length = 0;
      return removed;
    }
    const remaining = this._length - count;
    this.blockNumbers.copyWithin(0, count, this._length);
    this.timestamps.copyWithin(0, count, this._length);
    this.midPrices.copyWithin(0, count, this._length);
    this.rate0.copyWithin(0, count, this._length);
    this.rate1.copyWithin(0, count, this._length);
    this._length = remaining;
    return count;
  }

  /** Grow all typed arrays to newCapacity. */
  _grow(newCapacity) {
    const cap = Math.max(newCapacity, this._length + 1);
    this._capacity = cap;

    const newBlockNumbers = new Uint32Array(cap);
    newBlockNumbers.set(this.blockNumbers.subarray(0, this._length));
    this.blockNumbers = newBlockNumbers;

    const newTimestamps = new Uint32Array(cap);
    newTimestamps.set(this.timestamps.subarray(0, this._length));
    this.timestamps = newTimestamps;

    const newMidPrices = new Float64Array(cap);
    newMidPrices.set(this.midPrices.subarray(0, this._length));
    this.midPrices = newMidPrices;

    const newRate0 = new Float64Array(cap);
    newRate0.fill(1.0);
    newRate0.set(this.rate0.subarray(0, this._length));
    this.rate0 = newRate0;

    const newRate1 = new Float64Array(cap);
    newRate1.fill(1.0);
    newRate1.set(this.rate1.subarray(0, this._length));
    this.rate1 = newRate1;
  }
}
