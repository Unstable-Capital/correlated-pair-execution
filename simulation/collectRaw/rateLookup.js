import fs from 'fs';

class RateLookup {
  /**
   * @param {Array<{blockNumber: number, rate: number}>} records
   */
  constructor(records) {
    if (!records || records.length === 0) {
      throw new Error('RateLookup requires at least one record');
    }

    const sorted = records.slice().sort((a, b) => a.blockNumber - b.blockNumber);
    const n = sorted.length;
    this.blocks = new Float64Array(n);
    this.rates = new Float64Array(n);

    for (let i = 0; i < n; i++) {
      this.blocks[i] = sorted[i].blockNumber;
      this.rates[i] = sorted[i].rate;
    }

    this.minBlock = this.blocks[0];
    this.maxBlock = this.blocks[n - 1];
  }

  /**
   * Look up the interpolated rate at a given block number.
   * @param {number} blockNumber
   * @returns {number}
   */
  getRate(blockNumber) {
    const { blocks, rates } = this;
    const n = blocks.length;

    if (blockNumber < blocks[0]) return rates[0];
    if (blockNumber >= blocks[n - 1]) return rates[n - 1];

    // Binary search for largest i where blocks[i] <= blockNumber
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (blocks[mid] <= blockNumber) lo = mid;
      else hi = mid - 1;
    }

    const i = lo;
    const blockDelta = blocks[i + 1] - blocks[i];
    const t = (blockNumber - blocks[i]) / blockDelta;
    const result = rates[i] + t * (rates[i + 1] - rates[i]);

    if (!(result > 0) || !Number.isFinite(result)) {
      throw new Error(`Invalid interpolated rate ${result} at block ${blockNumber}`);
    }

    return result;
  }

  /**
   * @param {Array<{blockNumber: number, rate: number}>} records
   * @returns {RateLookup}
   */
  static fromRecords(records) {
    return new RateLookup(records);
  }

  /**
   * @param {string} filePath
   * @returns {RateLookup}
   */
  static fromNdjson(filePath) {
    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split('\n');
    const records = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        console.warn(`[RateLookup] Skipping corrupt line ${i + 1} in ${filePath}`);
      }
    }

    return new RateLookup(records);
  }
}

export { RateLookup };
