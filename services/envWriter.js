/**
 * Serialized .env file writer.
 *
 * All writes go through a single promise chain to prevent concurrent
 * read-modify-write corruption when multiple pairs deploy simultaneously.
 */

import fs from 'fs';
import path from 'path';

const ENV_PATH = path.resolve(process.cwd(), '.env');

let writeQueue = Promise.resolve();

/**
 * Write a key=value to .env (serialized — safe for concurrent callers).
 * If the key already exists, the old line is preserved as a timestamped comment.
 * Also sets process.env[key] so the current process sees the new value immediately.
 *
 * @param {string} key
 * @param {string} value
 * @param {string} [comment] - optional comment appended after the value line
 */
export function writeEnvVar(key, value, comment) {
  writeQueue = writeQueue.then(() => _doWrite(key, value, comment));
  return writeQueue;
}

function _doWrite(key, value, comment) {
  // Update in-process env immediately
  process.env[key] = value;

  // Read current .env
  let content = '';
  if (fs.existsSync(ENV_PATH)) {
    content = fs.readFileSync(ENV_PATH, 'utf8');
  }

  // If key exists, comment out the old line with timestamp
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`^(${escapedKey}=.*)$`, 'm');
  const match = content.match(regex);
  if (match) {
    const timestamp = new Date().toISOString();
    content = content.replace(regex, `# [${timestamp}] OLD: ${match[1]}\n${key}=${value}`);
  } else {
    content = content.trimEnd() + `\n${key}=${value}\n`;
  }

  // Append history comment if provided
  if (comment) {
    content = content.trimEnd() + `\n${comment}\n`;
  }

  fs.writeFileSync(ENV_PATH, content);
}
