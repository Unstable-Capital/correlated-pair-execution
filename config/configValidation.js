/**
 * Configuration validation helpers.
 * Shared between startup parsing and runtime config updates.
 */

// Valid option sets
export const VALID_FLASH_LOAN_OPTIONS = ['token0', 'token1', 'both', 'none'];
export const VALID_SLIPPAGE_METHODS = ['adaptive', 'targetBps'];
export const VALID_THRESHOLD_METHODS = ['percentile', 'bps'];

/**
 * Parse a boolean value from string.
 * @param {string|boolean} value - Value to parse
 * @returns {{ valid: boolean, value?: boolean, error?: string }}
 */
export function parseBoolean(value) {
  if (typeof value === 'boolean') {
    return { valid: true, value };
  }
  const v = String(value).trim().toLowerCase();
  if (v === 'true') return { valid: true, value: true };
  if (v === 'false') return { valid: true, value: false };
  return { valid: false, error: 'must be true or false' };
}

/**
 * Validate a number is finite.
 * @param {*} value - Value to validate
 * @returns {{ valid: boolean, value?: number, error?: string }}
 */
export function validateNumber(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return { valid: false, error: 'must be a valid number' };
  }
  return { valid: true, value: num };
}

/**
 * Validate a positive number.
 * @param {*} value - Value to validate
 * @returns {{ valid: boolean, value?: number, error?: string }}
 */
export function validatePositiveNumber(value) {
  const result = validateNumber(value);
  if (!result.valid) return result;
  if (result.value <= 0) {
    return { valid: false, error: 'must be a positive number' };
  }
  return result;
}

/**
 * Validate a positive integer.
 * @param {*} value - Value to validate
 * @returns {{ valid: boolean, value?: number, error?: string }}
 */
export function validatePositiveInteger(value) {
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) {
    return { valid: false, error: 'must be a positive integer' };
  }
  return { valid: true, value: num };
}

/**
 * Validate a percentage (0-100).
 * @param {*} value - Value to validate
 * @returns {{ valid: boolean, value?: number, error?: string }}
 */
export function validatePercentile(value) {
  const result = validateNumber(value);
  if (!result.valid) return result;
  if (result.value < 0 || result.value > 100) {
    return { valid: false, error: 'must be between 0 and 100' };
  }
  return result;
}

/**
 * Validate flash loan option.
 * @param {string} value - Value to validate
 * @returns {{ valid: boolean, value?: string, error?: string }}
 */
export function validateFlashLoan(value) {
  const v = String(value).trim().toLowerCase();
  if (!VALID_FLASH_LOAN_OPTIONS.includes(v)) {
    return { valid: false, error: `must be one of: ${VALID_FLASH_LOAN_OPTIONS.join(', ')}` };
  }
  return { valid: true, value: v };
}

/**
 * Validate slippage method.
 * @param {string} value - Value to validate
 * @returns {{ valid: boolean, value?: string, error?: string }}
 */
export function validateSlippageMethod(value) {
  const v = String(value).trim().toLowerCase();
  if (!VALID_SLIPPAGE_METHODS.includes(v)) {
    return { valid: false, error: `must be one of: ${VALID_SLIPPAGE_METHODS.join(', ')}` };
  }
  return { valid: true, value: v };
}

/**
 * Validate threshold method.
 * @param {string} value - Value to validate
 * @returns {{ valid: boolean, value?: string, error?: string }}
 */
export function validateThresholdMethod(value) {
  const v = String(value).trim().toLowerCase();
  if (!VALID_THRESHOLD_METHODS.includes(v)) {
    return { valid: false, error: `must be one of: ${VALID_THRESHOLD_METHODS.join(', ')}` };
  }
  return { valid: true, value: v };
}

/**
 * Configuration field definitions for runtime updates.
 * Each field has:
 *   - validate: validation function
 *   - modifiable: whether it can be changed at runtime
 *   - description: human-readable description
 *   - requiresCheck: optional function to validate dependencies
 */
export const CONFIG_FIELDS = {
  // Modifiable configs
  highPercentile: {
    validate: validatePercentile,
    modifiable: true,
    description: 'High percentile threshold (0-100)',
  },
  lowPercentile: {
    validate: validatePercentile,
    modifiable: true,
    description: 'Low percentile threshold (0-100)',
  },
  signalBps: {
    validate: validatePositiveNumber,
    modifiable: true,
    description: 'Signal BPS deviation from mean (required for thresholdMethod=bps)',
  },
  executionSignalBpsDiff: {
    validate: validateNumber,
    modifiable: true,
    description: 'BPS adjustment from signal price (positive=stricter, negative=looser, required for slippageMethod=targetBps)',
  },
  thresholdMethod: {
    validate: validateThresholdMethod,
    modifiable: true,
    description: 'Signal threshold method (percentile or bps)',
    requiresCheck: (value, config) => {
      if (value === 'bps' && (!config.signalBps || config.signalBps <= 0)) {
        return { valid: false, error: 'signalBps must be set when using thresholdMethod=bps' };
      }
      return { valid: true };
    },
  },
  slippageMethod: {
    validate: validateSlippageMethod,
    modifiable: true,
    description: 'Swap slippage method (adaptive or targetBps)',
    requiresCheck: (value, config) => {
      if (value === 'targetBps' && config.executionSignalBpsDiff == null) {
        return { valid: false, error: 'executionSignalBpsDiff must be set when using slippageMethod=targetBps' };
      }
      return { valid: true };
    },
  },
  dryRun: {
    validate: parseBoolean,
    modifiable: true,
    description: 'Dry run mode (true/false)',
  },
  flashLoan: {
    validate: validateFlashLoan,
    modifiable: true,
    description: 'Flash loan mode (token0, token1, both, none)',
    requiresCheck: (value, config) => {
      // Can only enable flash loans if executor was initialized at startup
      if (value !== 'none' && !config.flashLoanExecutor) {
        return { valid: false, error: 'Cannot enable flash loans - executor not initialized at startup' };
      }
      return { valid: true };
    },
  },
  approveToken: {
    validate: parseBoolean,
    modifiable: true,
    description: 'Approve tokens per-swap (true/false)',
  },

  // Non-modifiable configs (for display and restore reference)
  chain: {
    modifiable: false,
    description: 'Chain (set at startup)',
  },
  token0: {
    modifiable: false,
    description: 'Token0 address (set at startup)',
  },
  token1: {
    modifiable: false,
    description: 'Token1 address (set at startup)',
  },
  poolAddress: {
    modifiable: false,
    description: 'Uniswap pool address (set at startup)',
  },
  walletIndex: {
    modifiable: false,
    description: 'Wallet index (set at startup)',
  },
  strategyType: {
    modifiable: false,
    description: 'Aggregation strategy type (set at startup)',
  },
  windowBlocks: {
    modifiable: false,
    description: 'Block window for lookback (set at startup)',
  },
  timeWindowDays: {
    modifiable: false,
    description: 'Time window in days (set at startup)',
  },
  binSize: {
    modifiable: false,
    description: 'Bin size in seconds (set at startup)',
  },
  requireLido: {
    modifiable: false,
    description: 'Require Lido data (set at startup)',
  },
  safetyMarginPercent: {
    modifiable: false,
    description: 'Safety margin percent (set at startup)',
  },
  roundingMarginPercent: {
    modifiable: false,
    description: 'Rounding margin percent (set at startup)',
  },
  targetNumTrades: {
    modifiable: false,
    description: 'Target number of trades (set at startup)',
  },
  logFile: {
    modifiable: false,
    description: 'Log to file (set at startup)',
  },
  manualSignal: {
    modifiable: false,
    description: 'Manual signal mode (use pause/resume commands instead)',
  },
  quoteIpIndices: {
    modifiable: false,
    description: 'Quote IP pool indices (use ip command instead)',
  },
};

/**
 * Get list of modifiable config keys.
 * @returns {string[]}
 */
export function getModifiableConfigs() {
  return Object.entries(CONFIG_FIELDS)
    .filter(([_, field]) => field.modifiable)
    .map(([key]) => key);
}

/**
 * Get list of non-modifiable config keys.
 * @returns {string[]}
 */
export function getNonModifiableConfigs() {
  return Object.entries(CONFIG_FIELDS)
    .filter(([_, field]) => !field.modifiable)
    .map(([key]) => key);
}

/**
 * Validate and parse a config value for update.
 * @param {string} key - Config key
 * @param {string} value - New value
 * @param {Object} currentConfig - Current config object
 * @returns {{ valid: boolean, value?: any, error?: string }}
 */
export function validateConfigUpdate(key, value, currentConfig) {
  const field = CONFIG_FIELDS[key];

  if (!field) {
    return { valid: false, error: `Unknown config: ${key}` };
  }

  if (!field.modifiable) {
    return { valid: false, error: `${key} cannot be modified at runtime - ${field.description}` };
  }

  // Validate the value
  const validation = field.validate(value);
  if (!validation.valid) {
    return { valid: false, error: `${key}: ${validation.error}` };
  }

  // Check dependencies
  if (field.requiresCheck) {
    const depCheck = field.requiresCheck(validation.value, currentConfig);
    if (!depCheck.valid) {
      return { valid: false, error: depCheck.error };
    }
  }

  return { valid: true, value: validation.value };
}
