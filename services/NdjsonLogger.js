/**
 * NdjsonLogger
 *
 * Appends newline-delimited JSON records to a file for data collection.
 * Uses async fire-and-forget pattern (same as CleanDataManager) to avoid
 * blocking the signal pipeline.
 */

import fs from 'fs';
import path from 'path';

export class NdjsonLogger {
  /**
   * @param {string} outputPath - Path to the NDJSON output file
   */
  constructor(outputPath) {
    this.outputPath = outputPath;
    this._pendingWrite = null;

    // Ensure parent directory exists
    const dir = path.dirname(outputPath);
    fs.mkdirSync(dir, { recursive: true });
  }

  /**
   * Log a data collection observation.
   * Fire-and-forget: does not block the caller.
   * Writes are chained so rapid log() calls don't lose references.
   * @param {Object} record - Data collection record to log
   */
  log(record) {
    let line;
    try {
      line = JSON.stringify(record) + '\n';
    } catch (err) {
      console.error('[NdjsonLogger] Serialization failed:', err.message);
      return;
    }
    const prev = this._pendingWrite ?? Promise.resolve();
    const thisWrite = prev.then(() =>
      fs.promises.appendFile(this.outputPath, line, 'utf8')
    ).catch(err => console.error('[NdjsonLogger] Write failed:', err.message))
      .finally(() => { if (this._pendingWrite === thisWrite) this._pendingWrite = null; });
    this._pendingWrite = thisWrite;
  }

  /**
   * Await any pending write (for clean shutdown).
   */
  async flush() {
    if (this._pendingWrite) await this._pendingWrite;
  }
}
