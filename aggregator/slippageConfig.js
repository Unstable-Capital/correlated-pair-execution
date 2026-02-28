import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SLIPPAGE_CONFIG_PATH = path.join(__dirname, '../config/slippageConfig.csv');

/**
 * Load slippage configuration from CSV
 * @returns {Map<string, number>} Map of "chain:fromToken:toToken" -> baselineSlippage
 */
/** @type {Map|null} Module-level cache — CSV is immutable at runtime */
let _configCache = null;

export function loadSlippageConfig() {
  if (_configCache) return _configCache;

  const content = fs.readFileSync(SLIPPAGE_CONFIG_PATH, 'utf-8');
  const lines = content.trim().split('\n');
  const config = new Map();

  // Skip header
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;

    const parts = line.split(',');
    if (parts.length < 6) continue;

    const [chain, fromToken, toToken, fromSymbol, toSymbol, baselineSlippageStr] = parts;
    const baselineSlippage = parseFloat(baselineSlippageStr);
    if (!Number.isFinite(baselineSlippage)) {
      throw new Error(`[SlippageConfig] Invalid baselineSlippage "${baselineSlippageStr}" on line ${i + 1}`);
    }
    const key = makeSlippageKey(chain, fromToken.toLowerCase(), toToken.toLowerCase());

    config.set(key, {
      chain,
      fromToken: fromToken.toLowerCase(),
      toToken: toToken.toLowerCase(),
      fromSymbol,
      toSymbol,
      baselineSlippage,
    });
  }

  console.log(`[SlippageConfig] Loaded ${config.size} token pair configurations`);
  _configCache = config;
  return config;
}

/**
 * Get baseline slippage for a token pair.
 * Throws if no config entry exists — all traded pairs must have explicit slippage config.
 *
 * @param {string} chain - Chain identifier
 * @param {string} fromToken - From token address
 * @param {string} toToken - To token address
 * @returns {number} Baseline slippage percentage
 */
export function getBaselineSlippage(chain, fromToken, toToken) {
  const config = loadSlippageConfig();
  const key = makeSlippageKey(chain, fromToken.toLowerCase(), toToken.toLowerCase());
  const entry = config.get(key);

  if (entry) {
    console.log(`[SlippageConfig] Using baseline ${entry.baselineSlippage}% for ${entry.fromSymbol}→${entry.toSymbol}`);
    return entry.baselineSlippage;
  }

  throw new Error(`[SlippageConfig] No slippage config for ${chain}:${fromToken}→${toToken}. Add an entry to config/slippageConfig.csv`);
}

/**
 * Create a unique key for token pair
 */
export function makeSlippageKey(chain, fromToken, toToken) {
  return `${chain}:${fromToken.toLowerCase()}:${toToken.toLowerCase()}`;
}

/**
 * Add a new token pair to config
 * @param {Object} params
 */
export function addTokenPairToConfig({ chain, fromToken, toToken, fromSymbol, toSymbol, baselineSlippage, notes = '' }) {
  const config = loadSlippageConfig();
  const key = makeSlippageKey(chain, fromToken, toToken);

  if (config.has(key)) {
    console.log(`[SlippageConfig] Token pair already exists: ${fromSymbol}→${toSymbol}`);
    return false;
  }

  // Append to CSV and invalidate cache
  const line = `${chain},${fromToken},${toToken},${fromSymbol},${toSymbol},${baselineSlippage},${notes}`;
  fs.appendFileSync(SLIPPAGE_CONFIG_PATH, '\n' + line);
  _configCache = null;

  console.log(`[SlippageConfig] Added ${fromSymbol}→${toSymbol} with baseline ${baselineSlippage}%`);
  return true;
}
