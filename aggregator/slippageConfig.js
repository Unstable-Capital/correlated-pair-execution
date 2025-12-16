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
export function loadSlippageConfig() {
  try {
    const content = fs.readFileSync(SLIPPAGE_CONFIG_PATH, 'utf-8');
    const lines = content.trim().split('\n');
    const config = new Map();

    // Skip header
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith('#')) continue;

      const parts = line.split(',');
      if (parts.length < 6) continue;

      const [chain, fromToken, toToken, fromSymbol, toSymbol, baselineSlippage] = parts;
      const key = makeSlippageKey(chain, fromToken.toLowerCase(), toToken.toLowerCase());

      config.set(key, {
        chain,
        fromToken: fromToken.toLowerCase(),
        toToken: toToken.toLowerCase(),
        fromSymbol,
        toSymbol,
        baselineSlippage: parseFloat(baselineSlippage)
      });
    }

    console.log(`[SlippageConfig] Loaded ${config.size} token pair configurations`);
    return config;
  } catch (error) {
    console.warn('[SlippageConfig] Failed to load config:', error.message);
    return new Map();
  }
}

/**
 * Get baseline slippage for a token pair
 * @param {string} chain - Chain identifier
 * @param {string} fromToken - From token address
 * @param {string} toToken - To token address
 * @param {number} fallback - Fallback slippage if not found
 * @returns {number} Baseline slippage percentage
 */
export function getBaselineSlippage(chain, fromToken, toToken, fallback = 0.5) {
  const config = loadSlippageConfig();
  const key = makeSlippageKey(chain, fromToken.toLowerCase(), toToken.toLowerCase());
  const entry = config.get(key);

  if (entry) {
    console.log(`[SlippageConfig] Using baseline ${entry.baselineSlippage}% for ${entry.fromSymbol}→${entry.toSymbol}`);
    return entry.baselineSlippage;
  }

  console.log(`[SlippageConfig] No config found for ${chain}:${fromToken}→${toToken}, using fallback ${fallback}%`);
  return fallback;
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

  // Append to CSV
  const line = `${chain},${fromToken},${toToken},${fromSymbol},${toSymbol},${baselineSlippage},${notes}`;
  fs.appendFileSync(SLIPPAGE_CONFIG_PATH, '\n' + line);

  console.log(`[SlippageConfig] Added ${fromSymbol}→${toSymbol} with baseline ${baselineSlippage}%`);
  return true;
}
