/**
 * Configuration parsing and validation for CLI and CSV inputs.
 * Extracts, validates, and normalizes configuration for trading pairs.
 */

import path from "path";
import fs from "fs";
import os from "os";
import { JsonRpcProvider, Wallet, UnmanagedSubscriber } from "ethers";
import { rpcUrl, sendRpcUrl, wsUrl, uniswapSubgraphUrl } from "./urls.js";
import { address } from "./addresses.js";
import { wrapProviderSend } from "../services/rateLimiter.js";
import { parseWalletsFromEnv } from "../services/wallets.js";
import { createChainWss } from "../services/chainWss.js";

// ---- Required keys and CSV header mapping ----
// Always-required keys (must be provided for every pair regardless of mode)
export const REQUIRED_KEYS = [
  'chain','token0','token1','poolAddress','timeWindowDays','walletIndex',
  'requireLido','safetyMarginPercent','roundingMarginPercent','targetNumTrades','approveToken',
  'rollingRateLimitPeriodSec','rollingRateLimitNumRequest','logFile','flashLoan','estimateGas'
];

// All config keys in stable column order (for CSV compatibility).
// Explicit list — not [...REQUIRED_KEYS, ...] — so column positions don't shift
// when keys move between required and conditionally-required.
export const ALL_CONFIG_KEYS = [
  'chain','token0','token1','poolAddress','timeWindowDays',
  'highPercentile','lowPercentile','binSize',
  'walletIndex','requireLido','safetyMarginPercent','roundingMarginPercent',
  'targetNumTrades','approveToken','rollingRateLimitPeriodSec',
  'rollingRateLimitNumRequest','logFile','flashLoan','estimateGas',
  'thresholdMethod','signalBps','slippageMethod','executionSignalBpsDiff',
  'strategyType','windowBlocks','manualSignal','skipOutlierRemoval',
  'quoteNetGas',
  'mode','dcBpsValues','dcWindowBlocks','dcOutputFile','dcQuoteAmountsToken0','dcQuoteAmountsToken1','dcFetchQuotes',
  'dcQuoteBlocksDefault','dcQuoteBlocksOverrides',
  'dcSamplePeriodMinutes',
  'flashLoanExecutorAddress',
  'quoteIpIndices',
  'dex','detrend','borrowDirection'
];

// Valid flash loan options
export const VALID_FLASH_LOAN_OPTIONS = ['token0', 'token1', 'both', 'none'];

// Valid borrow direction options (which lending directions are expected/allowed)
export const VALID_BORROW_DIRECTION_OPTIONS = ['token0', 'token1', 'both'];

// Valid slippage method options (for swap execution)
export const VALID_SLIPPAGE_METHODS = ['adaptive', 'targetBps'];

// Valid threshold method options (for signal generation)
export const VALID_THRESHOLD_METHODS = ['percentile', 'bps'];

// Valid strategy type options
export const VALID_STRATEGY_TYPES = ['minuteBin', 'blockLastPrice'];

// Valid mode options
export const VALID_MODES = ['trade', 'dataCollection'];

// Valid DEX options
export const VALID_DEX_TYPES = ['uniswap-v3', 'curve', 'fluid-dex', 'aerodrome-slipstream', 'pancakeswap-v3'];

// Valid run type options (run-level, not per-pair)
export const VALID_RUN_TYPES = ['test', 'dc', 'live'];

// ---- CSV utilities / parsers ----
function parseBool(value, fieldName) {
  const v = String(value).trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  console.error(`[Main] ${fieldName} must be either true or false (got: ${value})`);
  process.exit(1);
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') { cur += '"'; i++; } else { inQuotes = false; }
      } else { cur += ch; }
    } else {
      if (ch === ',') { out.push(cur); cur = ''; }
      else if (ch === '"') { inQuotes = true; }
      else { cur += ch; }
    }
  }
  out.push(cur);
  return out.map(s => s.trim());
}

// ---- Per-pair enforcement helpers ----
// Each helper validates conditionally-required params and warns on unused params for a single pair.

/**
 * Enforce strategy type parameter rules for pair i.
 * minuteBin: requires binSize and timeWindowDays; warns if windowBlocks provided.
 * blockLastPrice: requires windowBlocks; warns if binSize or timeWindowDays provided.
 */
function enforceStrategyParams(config, i) {
  const strategy = config.strategyType[i];
  if (strategy === 'minuteBin') {
    if (config.binSize[i] == null || !Number.isFinite(config.binSize[i]) || config.binSize[i] <= 0) {
      console.error(`Error: binSize is required and must be > 0 for pair ${i} (strategyType=minuteBin)`);
      process.exit(1);
    }
    if (config.timeWindowDays[i] == null || !Number.isFinite(config.timeWindowDays[i]) || config.timeWindowDays[i] <= 0) {
      console.error(`Error: timeWindowDays is required and must be > 0 for pair ${i} (strategyType=minuteBin)`);
      process.exit(1);
    }
    if (config.windowBlocks[i] != null) {
      console.warn(`[Config] Warning: windowBlocks is ignored for pair ${i} (strategyType=minuteBin)`);
    }
  } else if (strategy === 'blockLastPrice') {
    if (config.windowBlocks[i] == null || !Number.isInteger(config.windowBlocks[i]) || config.windowBlocks[i] <= 0) {
      console.error(`Error: windowBlocks is required and must be a positive integer for pair ${i} (strategyType=blockLastPrice)`);
      process.exit(1);
    }
    if (config.binSize[i] != null) {
      console.warn(`[Config] Warning: binSize is ignored for pair ${i} (strategyType=blockLastPrice)`);
    }
    if (config.timeWindowDays[i] != null) {
      console.warn(`[Config] Warning: timeWindowDays is ignored for pair ${i} (strategyType=blockLastPrice)`);
    }
  }
}

/**
 * Enforce threshold method parameter rules for pair i.
 * percentile: requires highPercentile and lowPercentile; warns if signalBps provided.
 * bps: requires signalBps; warns if highPercentile or lowPercentile provided.
 */
function enforceThresholdParams(config, i) {
  const method = config.thresholdMethod[i];
  if (method === 'percentile') {
    if (config.highPercentile[i] == null || !Number.isFinite(config.highPercentile[i])) {
      console.error(`Error: highPercentile is required for pair ${i} (thresholdMethod=percentile)`);
      process.exit(1);
    }
    if (config.lowPercentile[i] == null || !Number.isFinite(config.lowPercentile[i])) {
      console.error(`Error: lowPercentile is required for pair ${i} (thresholdMethod=percentile)`);
      process.exit(1);
    }
    if (config.signalBps[i] != null) {
      console.warn(`[Config] Warning: signalBps is ignored for pair ${i} (thresholdMethod=percentile)`);
    }
  } else if (method === 'bps') {
    if (config.signalBps[i] == null || !Number.isFinite(config.signalBps[i]) || config.signalBps[i] <= 0) {
      console.error(`Error: signalBps is required and must be > 0 for pair ${i} (thresholdMethod=bps)`);
      process.exit(1);
    }
    if (config.highPercentile[i] != null) {
      console.warn(`[Config] Warning: highPercentile is ignored for pair ${i} (thresholdMethod=bps)`);
    }
    if (config.lowPercentile[i] != null) {
      console.warn(`[Config] Warning: lowPercentile is ignored for pair ${i} (thresholdMethod=bps)`);
    }
  }
}

/**
 * Enforce slippage method parameter rules for pair i.
 * adaptive: warns if executionSignalBpsDiff provided.
 * targetBps: requires executionSignalBpsDiff (can be negative, zero, or positive).
 */
function enforceSlippageParams(config, i) {
  const method = config.slippageMethod[i];
  if (method === 'adaptive') {
    if (config.executionSignalBpsDiff[i] != null) {
      console.warn(`[Config] Warning: executionSignalBpsDiff is ignored for pair ${i} (slippageMethod=adaptive)`);
    }
  } else if (method === 'targetBps') {
    if (config.executionSignalBpsDiff[i] == null || !Number.isFinite(config.executionSignalBpsDiff[i])) {
      console.error(`Error: executionSignalBpsDiff is required for pair ${i} (slippageMethod=targetBps)`);
      process.exit(1);
    }
  }
}

/**
 * Enforce flashLoan/borrowDirection compatibility for pair i.
 * When borrowDirection is directional (token0 or token1), flashLoan=both is auto-corrected
 * to match borrowDirection. flashLoan=<opposite token> is a hard error.
 */
export function enforceFlashLoanBorrowDirection(config, i) {
  const borrowDir = config.borrowDirection[i];
  const flashLoan = config.flashLoan[i];

  // No conflict when borrowDirection allows both directions
  if (borrowDir === 'both') return;

  // No conflict when flashLoan is 'none' or already matches borrowDirection
  if (flashLoan === 'none' || flashLoan === borrowDir) return;

  // flashLoan='both' with directional borrowDirection → auto-correct to borrowDirection
  if (flashLoan === 'both') {
    console.warn(`[Config] Warning: flashLoan=both is incompatible with borrowDirection=${borrowDir} for pair ${i} — auto-correcting to flashLoan=${borrowDir}`);
    config.flashLoan[i] = borrowDir;
    return;
  }

  // flashLoan=<opposite token> with directional borrowDirection → error
  console.error(`Error: flashLoan=${flashLoan} is incompatible with borrowDirection=${borrowDir} for pair ${i} — flashLoan must be '${borrowDir}' or 'none' when borrowDirection=${borrowDir}`);
  process.exit(1);
}

/**
 * Enforce mode parameter rules for pair i.
 * dataCollection: requires dcBpsValues, dcOutputFile; forces thresholdMethod=bps, strategyType=blockLastPrice.
 * trade: warns if dc* fields are set.
 */
function enforceModeParams(config, i) {
  const mode = config.mode[i];
  if (mode === 'dataCollection') {
    if (!config.dcBpsValues[i]) {
      console.error(`Error: dcBpsValues is required for pair ${i} (mode=dataCollection)`);
      process.exit(1);
    }
    // Validate dcBpsValues is a valid comma-separated list of positive numbers
    const bpsValues = config.dcBpsValues[i].split(',').map(s => Number(s.trim()));
    if (bpsValues.some(v => !Number.isFinite(v) || v <= 0)) {
      console.error(`Error: dcBpsValues must be comma-separated positive numbers for pair ${i} (got: ${config.dcBpsValues[i]})`);
      process.exit(1);
    }
    if (!config.dcOutputFile[i]) {
      console.error(`Error: dcOutputFile is required for pair ${i} (mode=dataCollection)`);
      process.exit(1);
    }
    if (config.thresholdMethod[i] !== 'bps') {
      console.warn(`[Config] Warning: forcing thresholdMethod=bps for pair ${i} (mode=dataCollection)`);
      config.thresholdMethod[i] = 'bps';
    }
    if (config.strategyType[i] !== 'blockLastPrice') {
      console.error(`Error: strategyType must be blockLastPrice for pair ${i} (mode=dataCollection, V1 supports windowBlocks only)`);
      process.exit(1);
    }
    // dcWindowBlocks is required for DC mode; windowBlocks should not be set
    if (config.windowBlocks[i]) {
      console.warn(`[Config] Warning: windowBlocks is ignored for pair ${i} (mode=dataCollection) — use dcWindowBlocks instead`);
    }
    if (!config.dcWindowBlocks[i]) {
      console.error(`Error: dcWindowBlocks is required for pair ${i} (mode=dataCollection)`);
      process.exit(1);
    }
    // Validate dcWindowBlocks
    const windowValues = config.dcWindowBlocks[i].split(',').map(s => Number(s.trim()));
    if (windowValues.some(v => !Number.isInteger(v) || v <= 0)) {
      console.error(`Error: dcWindowBlocks must be comma-separated positive integers for pair ${i} (got: ${config.dcWindowBlocks[i]})`);
      process.exit(1);
    }
    // Derive windowBlocks from max(dcWindowBlocks) for DataStore/historical fetch
    config.windowBlocks[i] = Math.max(...windowValues);

    // Validate dcQuoteAmountsToken0 / dcQuoteAmountsToken1 (human-readable decimal amounts, e.g. "0.0001,0.5")
    for (const field of ['dcQuoteAmountsToken0', 'dcQuoteAmountsToken1']) {
      if (config[field][i]) {
        const parts = config[field][i].split(',').map(s => s.trim());
        for (const part of parts) {
          const num = Number(part);
          if (!part || !Number.isFinite(num) || num <= 0) {
            console.error(`Error: ${field} must be comma-separated positive numeric amounts for pair ${i} (got: ${config[field][i]})`);
            process.exit(1);
          }
        }
      }
    }
    // If dcFetchQuotes=true but both amount arrays are empty → error
    if (config.dcFetchQuotes[i] !== false) {
      const hasToken0 = config.dcQuoteAmountsToken0[i] && config.dcQuoteAmountsToken0[i].split(',').some(s => s.trim());
      const hasToken1 = config.dcQuoteAmountsToken1[i] && config.dcQuoteAmountsToken1[i].split(',').some(s => s.trim());
      if (!hasToken0 && !hasToken1) {
        console.error(`Error: dcFetchQuotes=true but no quote amounts specified for pair ${i} — set dcQuoteAmountsToken0 and/or dcQuoteAmountsToken1`);
        process.exit(1);
      }
    }

    // Validate dcQuoteBlocksDefault
    if (config.dcQuoteBlocksDefault[i]) {
      const v = Number(config.dcQuoteBlocksDefault[i]);
      if (!Number.isInteger(v) || v <= 0) {
        console.error(`Error: dcQuoteBlocksDefault must be a positive integer for pair ${i} (got: ${config.dcQuoteBlocksDefault[i]})`);
        process.exit(1);
      }
    }

    // Validate dcQuoteBlocksOverrides
    if (config.dcQuoteBlocksOverrides[i]) {
      const bpsValuesArr = config.dcBpsValues[i].split(',').map(s => Number(s.trim()));
      const validCombos = new Set();
      for (const w of windowValues) {
        for (const b of bpsValuesArr) {
          validCombos.add(`${w}:${b}`);
        }
      }
      for (const entry of config.dcQuoteBlocksOverrides[i].split(',')) {
        const trimmed = entry.trim();
        // Parse windowBlocks:bps=numBlocks — split on structural chars, validate numbers individually
        const eqParts = trimmed.split('=');
        if (eqParts.length !== 2) {
          console.error(`Error: dcQuoteBlocksOverrides entry '${trimmed}' must match pattern windowBlocks:bps=numBlocks for pair ${i}`);
          process.exit(1);
        }
        const [comboKey, numBlocksStr] = eqParts;
        const colonParts = comboKey.split(':');
        if (colonParts.length !== 2) {
          console.error(`Error: dcQuoteBlocksOverrides entry '${trimmed}' must match pattern windowBlocks:bps=numBlocks for pair ${i}`);
          process.exit(1);
        }
        const [wStr, bpsStr] = colonParts;
        const wVal = Number(wStr);
        const bpsVal = Number(bpsStr);
        if (!Number.isFinite(wVal) || wVal <= 0 || !Number.isFinite(bpsVal) || bpsVal <= 0) {
          console.error(`Error: dcQuoteBlocksOverrides entry '${trimmed}' has invalid windowBlocks or bps for pair ${i}`);
          process.exit(1);
        }
        // Cross-product check uses the same string representation as validCombos
        if (!validCombos.has(`${wVal}:${bpsVal}`)) {
          console.error(`Error: dcQuoteBlocksOverrides references unknown combo '${comboKey}' for pair ${i} — must be in dcWindowBlocks×dcBpsValues cross-product`);
          process.exit(1);
        }
        const numBlocks = Number(numBlocksStr);
        if (!Number.isInteger(numBlocks) || numBlocks <= 0) {
          console.error(`Error: dcQuoteBlocksOverrides numBlocks must be a positive integer for pair ${i} (got: ${trimmed})`);
          process.exit(1);
        }
      }
    }

    // Validate dcSamplePeriodMinutes
    if (!Number.isFinite(config.dcSamplePeriodMinutes[i]) || config.dcSamplePeriodMinutes[i] <= 0) {
      console.error(`Error: dcSamplePeriodMinutes must be a positive number for pair ${i} (got: ${config.dcSamplePeriodMinutes[i]})`);
      process.exit(1);
    }
  } else {
    // mode=trade — warn if DC fields are set
    const dcFields = ['dcBpsValues', 'dcWindowBlocks', 'dcOutputFile', 'dcQuoteAmountsToken0', 'dcQuoteAmountsToken1'];
    for (const field of dcFields) {
      if (config[field][i]) {
        console.warn(`[Config] Warning: ${field} is ignored for pair ${i} (mode=trade)`);
      }
    }
  }
}

// Convert CSV file into the provided config arrays (parse only; validation is in parseConfig)
function csvToConfig(config, csvPath) {
  const full = path.resolve(process.cwd(), csvPath || 'config.csv');
  if (!fs.existsSync(full)) {
    console.error(`[Main] --config-csv enabled but file not found: ${full}`);
    process.exit(1);
  }
  const content = fs.readFileSync(full, 'utf8');
  const lines = content.split(/\r?\n/).filter(l => l.trim() !== '');
  if (lines.length === 0) { console.error('[Main] config.csv is empty'); process.exit(1); }
  const header = parseCsvLine(lines[0]).map(h => h.trim());
  const rows = lines.slice(1).map(parseCsvLine);
  // Normalize row widths
  const width = header.length;
  for (const r of rows) { if (r.length !== width) { console.error('[Main] config.csv rows must match header width'); process.exit(1); } }

  // Supported columns map to CLI names
  const colIdx = Object.fromEntries(header.map((h, i) => [h, i]));
  function col(name) {
    const idx = (colIdx[name] ?? -1);
    if (idx === -1) {
      console.error(`[Main] config.csv missing required column: ${name}`);
      process.exit(1);
    }
    return idx;
  }

  // push directly into provided config arrays (mirrors CLI route)
  for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
    const r = rows[rowIdx];
    config.chain.push(r[col('chain')]);
    config.token0.push(r[col('token0')]);
    config.token1.push(r[col('token1')]);
    config.poolAddress.push(r[col('poolAddress')]);
    // timeWindowDays is optional when windowBlocks is set
    const rawTimeWindow = r[col('timeWindowDays')]?.trim();
    config.timeWindowDays.push(rawTimeWindow ? Number(rawTimeWindow) : null);
    // highPercentile, lowPercentile, binSize are conditionally required (see enforceThresholdParams/enforceStrategyParams)
    const highPercentileCol = colIdx['highPercentile'];
    if (highPercentileCol !== undefined && highPercentileCol !== -1) {
      const rawHighPercentile = r[highPercentileCol]?.trim();
      config.highPercentile.push(rawHighPercentile ? Number(rawHighPercentile) : null);
    } else {
      config.highPercentile.push(null);
    }
    const lowPercentileCol = colIdx['lowPercentile'];
    if (lowPercentileCol !== undefined && lowPercentileCol !== -1) {
      const rawLowPercentile = r[lowPercentileCol]?.trim();
      config.lowPercentile.push(rawLowPercentile ? Number(rawLowPercentile) : null);
    } else {
      config.lowPercentile.push(null);
    }
    const binSizeCol = colIdx['binSize'];
    if (binSizeCol !== undefined && binSizeCol !== -1) {
      const rawBinSize = r[binSizeCol]?.trim();
      config.binSize.push(rawBinSize ? Number(rawBinSize) : null);
    } else {
      config.binSize.push(null);
    }
    config.walletIndex.push(Number(r[col('walletIndex')]));
    try { config.requireLido.push(parseBool(r[col('requireLido')], 'requireLido')); } catch { console.error(`[Main] Invalid boolean at row ${rowIdx + 2} for require-lido`); process.exit(1); }
    config.safetyMarginPercent.push(Number(r[col('safetyMarginPercent')]));
    config.roundingMarginPercent.push(Number(r[col('roundingMarginPercent')]));
    config.targetNumTrades.push(Number(r[col('targetNumTrades')]));
    try { config.approveToken.push(parseBool(r[col('approveToken')], 'approveToken')); } catch { console.error(`[Main] Invalid boolean at row ${rowIdx + 2} for approve-token`); process.exit(1); }
    config.rollingRateLimitPeriodSec.push(Number(r[col('rollingRateLimitPeriodSec')]));
    config.rollingRateLimitNumRequest.push(Number(r[col('rollingRateLimitNumRequest')]));
    try { config.logFile.push(parseBool(r[col('logFile')], 'logFile')); } catch { console.error(`[Main] Invalid boolean at row ${rowIdx + 2} for log-file`); process.exit(1); }
    // Parse flashLoan (token0/token1/both/none)
    const rawFlashLoan = r[col('flashLoan')];
    if (rawFlashLoan == null) {
      console.error(`[Main] Missing flashLoan at row ${rowIdx + 2}: must be token0/token1/both/none`);
      process.exit(1);
    }
    const flashLoanVal = rawFlashLoan.toLowerCase().trim();
    if (!VALID_FLASH_LOAN_OPTIONS.includes(flashLoanVal)) {
      console.error(`[Main] Invalid flashLoan '${flashLoanVal}' at row ${rowIdx + 2}: must be token0/token1/both/none`);
      process.exit(1);
    }
    config.flashLoan.push(flashLoanVal);

    // Parse estimateGas (required - defaults to false, meaning use fixed gas limits)
    const rawEstimateGas = r[col('estimateGas')];
    if (rawEstimateGas == null) {
      config.estimateGas.push(false);
    } else {
      try {
        config.estimateGas.push(parseBool(rawEstimateGas, 'estimateGas'));
      } catch {
        console.error(`[Main] Invalid boolean at row ${rowIdx + 2} for estimateGas`);
        process.exit(1);
      }
    }

    // Parse quoteNetGas (optional - defaults to false, meaning skip gas cost estimation in quote ranking)
    const quoteNetGasCol = colIdx['quoteNetGas'];
    if (quoteNetGasCol !== undefined && quoteNetGasCol !== -1) {
      const rawQuoteNetGas = r[quoteNetGasCol]?.trim();
      if (!rawQuoteNetGas) {
        config.quoteNetGas.push(false);
      } else {
        try {
          config.quoteNetGas.push(parseBool(rawQuoteNetGas, 'quoteNetGas'));
        } catch {
          console.error(`[Main] Invalid boolean at row ${rowIdx + 2} for quoteNetGas`);
          process.exit(1);
        }
      }
    } else {
      config.quoteNetGas.push(false);
    }

    // Parse thresholdMethod (optional - defaults to 'percentile')
    const thresholdMethodCol = colIdx['thresholdMethod'];
    if (thresholdMethodCol !== undefined && thresholdMethodCol !== -1) {
      const rawThresholdMethod = r[thresholdMethodCol]?.toLowerCase().trim() || 'percentile';
      if (!VALID_THRESHOLD_METHODS.includes(rawThresholdMethod)) {
        console.error(`[Main] Invalid thresholdMethod '${rawThresholdMethod}' at row ${rowIdx + 2}: must be percentile/bps`);
        process.exit(1);
      }
      config.thresholdMethod.push(rawThresholdMethod);
    } else {
      config.thresholdMethod.push('percentile');
    }

    // Parse signalBps (optional - required only for thresholdMethod='bps')
    const signalBpsCol = colIdx['signalBps'];
    if (signalBpsCol !== undefined && signalBpsCol !== -1) {
      const rawSignalBps = r[signalBpsCol]?.trim();
      config.signalBps.push(rawSignalBps ? Number(rawSignalBps) : null);
    } else {
      config.signalBps.push(null);
    }

    // Parse slippageMethod (optional - defaults to 'adaptive')
    const slippageMethodCol = colIdx['slippageMethod'];
    if (slippageMethodCol !== undefined && slippageMethodCol !== -1) {
      const rawSlippageMethod = r[slippageMethodCol]?.trim() || 'adaptive';
      if (!VALID_SLIPPAGE_METHODS.includes(rawSlippageMethod)) {
        console.error(`[Main] Invalid slippageMethod '${rawSlippageMethod}' at row ${rowIdx + 2}: must be adaptive/targetBps`);
        process.exit(1);
      }
      config.slippageMethod.push(rawSlippageMethod);
    } else {
      config.slippageMethod.push('adaptive');
    }

    // Parse executionSignalBpsDiff (optional - required only for slippageMethod='targetBps')
    const executionBpsDiffCol = colIdx['executionSignalBpsDiff'];
    if (executionBpsDiffCol !== undefined && executionBpsDiffCol !== -1) {
      const rawExecutionBpsDiff = r[executionBpsDiffCol]?.trim();
      config.executionSignalBpsDiff.push(rawExecutionBpsDiff !== '' ? Number(rawExecutionBpsDiff) : null);
    } else {
      config.executionSignalBpsDiff.push(null);
    }

    // Parse strategyType (optional - defaults to 'minuteBin')
    const strategyTypeCol = colIdx['strategyType'];
    if (strategyTypeCol !== undefined && strategyTypeCol !== -1) {
      const rawStrategyType = r[strategyTypeCol]?.trim() || 'minuteBin';
      if (!VALID_STRATEGY_TYPES.includes(rawStrategyType)) {
        console.error(`[Main] Invalid strategyType '${rawStrategyType}' at row ${rowIdx + 2}: must be minuteBin/blockLastPrice`);
        process.exit(1);
      }
      config.strategyType.push(rawStrategyType);
    } else {
      config.strategyType.push('minuteBin');
    }

    // Parse windowBlocks (optional - required only for blockLastPrice strategy)
    const windowBlocksCol = colIdx['windowBlocks'];
    if (windowBlocksCol !== undefined && windowBlocksCol !== -1) {
      const rawWindowBlocks = r[windowBlocksCol]?.trim();
      config.windowBlocks.push(rawWindowBlocks ? Number(rawWindowBlocks) : null);
    } else {
      config.windowBlocks.push(null);
    }

    // Parse manualSignal (optional - defaults to false)
    const manualSignalCol = colIdx['manualSignal'];
    if (manualSignalCol !== undefined && manualSignalCol !== -1) {
      const rawManualSignal = r[manualSignalCol]?.trim().toLowerCase();
      config.manualSignal.push(rawManualSignal === 'true');
    } else {
      config.manualSignal.push(false);
    }

    // Parse skipOutlierRemoval (optional - defaults to false)
    const skipOutlierRemovalCol = colIdx['skipOutlierRemoval'];
    if (skipOutlierRemovalCol !== undefined && skipOutlierRemovalCol !== -1) {
      const rawSkipOutlierRemoval = r[skipOutlierRemovalCol]?.trim().toLowerCase();
      config.skipOutlierRemoval.push(rawSkipOutlierRemoval === 'true');
    } else {
      config.skipOutlierRemoval.push(false);
    }

    // Parse mode (optional - defaults to 'trade')
    const modeCol = colIdx['mode'];
    if (modeCol !== undefined && modeCol !== -1) {
      const rawMode = r[modeCol]?.trim() || 'trade';
      if (!VALID_MODES.includes(rawMode)) {
        console.error(`[Main] Invalid mode '${rawMode}' at row ${rowIdx + 2}: must be trade/dataCollection`);
        process.exit(1);
      }
      config.mode.push(rawMode);
    } else {
      config.mode.push('trade');
    }

    // Parse dcBpsValues (optional - comma-separated BPS values, e.g. "50,100,150")
    const dcBpsValuesCol = colIdx['dcBpsValues'];
    if (dcBpsValuesCol !== undefined && dcBpsValuesCol !== -1) {
      const raw = r[dcBpsValuesCol]?.trim();
      config.dcBpsValues.push(raw || null);
    } else {
      config.dcBpsValues.push(null);
    }

    // Parse dcWindowBlocks (optional - comma-separated block counts, e.g. "300000,600000")
    const dcWindowBlocksCol = colIdx['dcWindowBlocks'];
    if (dcWindowBlocksCol !== undefined && dcWindowBlocksCol !== -1) {
      const raw = r[dcWindowBlocksCol]?.trim();
      config.dcWindowBlocks.push(raw || null);
    } else {
      config.dcWindowBlocks.push(null);
    }

    // Parse dcOutputFile (optional - NDJSON output path)
    const dcOutputFileCol = colIdx['dcOutputFile'];
    if (dcOutputFileCol !== undefined && dcOutputFileCol !== -1) {
      const raw = r[dcOutputFileCol]?.trim();
      config.dcOutputFile.push(raw || null);
    } else {
      config.dcOutputFile.push(null);
    }

    // Deprecation: warn if old dcQuoteAmount column exists
    if (colIdx['dcQuoteAmount'] !== undefined) {
      if (rowIdx === 0) {
        console.warn('[Config] dcQuoteAmount is deprecated — use dcQuoteAmountsToken0 and dcQuoteAmountsToken1');
      }
    }

    // Parse dcQuoteAmountsToken0 (optional - comma-separated wei amounts when token0 is INPUT)
    const dcQuoteAmountsToken0Col = colIdx['dcQuoteAmountsToken0'];
    if (dcQuoteAmountsToken0Col !== undefined && dcQuoteAmountsToken0Col !== -1) {
      const raw = r[dcQuoteAmountsToken0Col]?.trim();
      config.dcQuoteAmountsToken0.push(raw || null);
    } else {
      config.dcQuoteAmountsToken0.push(null);
    }

    // Parse dcQuoteAmountsToken1 (optional - comma-separated wei amounts when token1 is INPUT)
    const dcQuoteAmountsToken1Col = colIdx['dcQuoteAmountsToken1'];
    if (dcQuoteAmountsToken1Col !== undefined && dcQuoteAmountsToken1Col !== -1) {
      const raw = r[dcQuoteAmountsToken1Col]?.trim();
      config.dcQuoteAmountsToken1.push(raw || null);
    } else {
      config.dcQuoteAmountsToken1.push(null);
    }

    // Parse dcFetchQuotes (optional - whether to fetch aggregator quotes, defaults to true)
    const dcFetchQuotesCol = colIdx['dcFetchQuotes'];
    if (dcFetchQuotesCol !== undefined && dcFetchQuotesCol !== -1) {
      const raw = r[dcFetchQuotesCol]?.trim().toLowerCase();
      config.dcFetchQuotes.push(raw === 'false' ? false : true);
    } else {
      config.dcFetchQuotes.push(true);
    }

    // Parse dcQuoteBlocksDefault (optional - positive integer, default blocks to quote per signal)
    // Use ?? null (not || null) to preserve "0" for proper validation in enforceModeParams
    const dcQuoteBlocksDefaultCol = colIdx['dcQuoteBlocksDefault'];
    if (dcQuoteBlocksDefaultCol !== undefined && dcQuoteBlocksDefaultCol !== -1) {
      const raw = r[dcQuoteBlocksDefaultCol]?.trim();
      config.dcQuoteBlocksDefault.push(raw?.length ? raw : null);
    } else {
      config.dcQuoteBlocksDefault.push(null);
    }

    // Parse dcQuoteBlocksOverrides (optional - compact map "windowBlocks:bps=numBlocks,...")
    const dcQuoteBlocksOverridesCol = colIdx['dcQuoteBlocksOverrides'];
    if (dcQuoteBlocksOverridesCol !== undefined && dcQuoteBlocksOverridesCol !== -1) {
      const raw = r[dcQuoteBlocksOverridesCol]?.trim();
      config.dcQuoteBlocksOverrides.push(raw?.length ? raw : null);
    } else {
      config.dcQuoteBlocksOverrides.push(null);
    }

    // Parse dcSamplePeriodMinutes (optional - positive number, periodic sample interval in minutes, default 30)
    const dcSamplePeriodMinutesCol = colIdx['dcSamplePeriodMinutes'];
    if (dcSamplePeriodMinutesCol !== undefined && dcSamplePeriodMinutesCol !== -1) {
      const raw = r[dcSamplePeriodMinutesCol]?.trim();
      config.dcSamplePeriodMinutes.push(raw?.length ? Number(raw) : 30);
    } else {
      config.dcSamplePeriodMinutes.push(30);
    }

    // Parse flashLoanExecutorAddress (optional - defaults to '' which triggers chain-based fallback)
    const flashLoanExecutorAddressCol = colIdx['flashLoanExecutorAddress'];
    if (flashLoanExecutorAddressCol !== undefined && flashLoanExecutorAddressCol !== -1) {
      config.flashLoanExecutorAddress.push(r[flashLoanExecutorAddressCol]?.trim() || '');
    } else {
      config.flashLoanExecutorAddress.push('');
    }

    // Parse quoteIpIndices (optional - comma-separated pool indices, empty = all)
    const quoteIpIndicesCol = colIdx['quoteIpIndices'];
    if (quoteIpIndicesCol !== undefined && quoteIpIndicesCol !== -1) {
      const raw = r[quoteIpIndicesCol]?.trim();
      if (raw?.length) {
        config.quoteIpIndices.push(raw.split(',').map(s => parseInt(s.trim(), 10)).filter(n => Number.isFinite(n)));
      } else {
        config.quoteIpIndices.push([]);
      }
    } else {
      config.quoteIpIndices.push([]);
    }

    // Parse dex (optional - defaults to 'uniswap-v3')
    const dexCol = colIdx['dex'];
    if (dexCol !== undefined && dexCol !== -1) {
      const raw = r[dexCol]?.trim()?.toLowerCase();
      config.dex.push(raw || 'uniswap-v3');
    } else {
      config.dex.push('uniswap-v3');
    }

    // Parse detrend (optional - comma-separated yield token symbols, e.g., 'wstETH' or 'wstETH,rsETH')
    const detrendCol = colIdx['detrend'];
    if (detrendCol !== undefined && detrendCol !== -1) {
      const raw = r[detrendCol]?.trim();
      config.detrend.push(raw || '');
    } else {
      config.detrend.push('');
    }

    // Parse borrowDirection (optional - defaults to 'both')
    const borrowDirCol = colIdx['borrowDirection'];
    if (borrowDirCol !== undefined && borrowDirCol !== -1) {
      const raw = r[borrowDirCol]?.trim()?.toLowerCase();
      config.borrowDirection.push(raw || 'both');
    } else {
      config.borrowDirection.push('both');
    }
  }
}

/**
 * Convert config arrays to CSV string for persistence.
 * Includes all config keys (required and optional) for complete reproducibility.
 * @param {object} resolved - The resolved configuration object with arrays
 * @returns {string} CSV formatted string
 */
export function configToCsv(resolved) {
  const header = ALL_CONFIG_KEYS;
  const lines = [header.join(',')];
  const n = resolved.chain.length;
  for (let i = 0; i < n; i++) {
    const row = ALL_CONFIG_KEYS.map(k => {
      const val = resolved[k]?.[i];
      if (val == null) return '';
      const str = String(val);
      // Quote values containing commas to avoid malformed CSV
      return str.includes(',') ? `"${str}"` : str;
    });
    lines.push(row.join(','));
  }
  return lines.join(os.EOL) + os.EOL;
}

/**
 * Parse and validate command-line arguments or CSV configuration.
 * @returns {object} Validated configuration object with arrays for each setting
 */
export function parseConfig() {
  const args = process.argv.slice(2);
  const config = {
    chain: [], token0: [], token1: [], poolAddress: [],
    timeWindowDays: [], highPercentile: [], lowPercentile: [], binSize: [], walletIndex: [],
    requireLido: [], safetyMarginPercent: [], roundingMarginPercent: [], targetNumTrades: [],
    approveToken: [], rollingRateLimitPeriodSec: [], rollingRateLimitNumRequest: [], logFile: [],
    flashLoan: [], estimateGas: [],
    // Threshold configuration (for signal generation - defaults to percentile mode)
    thresholdMethod: [], signalBps: [],
    // Slippage configuration (for swap execution - defaults to adaptive mode)
    slippageMethod: [], executionSignalBpsDiff: [],
    // Strategy configuration (optional - defaults to minuteBin)
    strategyType: [], windowBlocks: [],
    // Manual signal mode (optional - defaults to false, meaning auto signals)
    manualSignal: [],
    // Skip outlier removal in mean calculation (optional - defaults to false)
    skipOutlierRemoval: [],
    // Net-of-gas quote ranking (optional - defaults to false)
    quoteNetGas: [],
    // Data collection mode (optional - defaults to trade)
    mode: [],
    dcBpsValues: [], dcWindowBlocks: [], dcOutputFile: [],
    dcQuoteAmountsToken0: [], dcQuoteAmountsToken1: [], dcFetchQuotes: [],
    dcQuoteBlocksDefault: [], dcQuoteBlocksOverrides: [],
    dcSamplePeriodMinutes: [],
    flashLoanExecutorAddress: [],
    quoteIpIndices: [],
    dex: [],       // DEX type: 'uniswap-v3' (default), 'curve', 'fluid-dex'
    detrend: [],   // Yield-token detrending: comma-separated symbols (e.g., 'wstETH' or 'wstETH,rsETH')
    borrowDirection: [], // Which borrow directions are expected: 'token0', 'token1', 'both' (default)
    // read config from CSV file (global)
    configCsv: false,
    configCsvPath: 'config.csv',
    // run-level type (global, not per-pair; defaults to 'test')
    runType: 'test',
    // command file for automated test runs (global)
    commandFile: null,
    // command file filters (global, optional)
    testChain: null,        // filter commands to this chain only
    testWalletIndex: null,  // filter commands to this wallet index only
    testPairIndices: null,  // filter commands to these CSV pair indices only (array of numbers)
    // skip DC state resume (global, not per-pair)
    dcNoResume: false,
    // resume into latest_<runType> folder instead of creating new one
    resume: false,
    // session tracking (set by index.js after folder resolution, not CLI args)
    sessionIndex: 0,
    isResuming: false,
    // derived values
    provider: [], wallet: [],
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--config-csv':
        config.configCsv = true;
        // Optional custom path: --config-csv <path>
        if (args[i + 1] && !args[i + 1].startsWith('--')) { config.configCsvPath = args[++i]; }
        break;
      case '--chain':
        config.chain.push(args[++i]);
        break;
      case '--token0':
        config.token0.push(args[++i]);
        break;
      case '--token1':
        config.token1.push(args[++i]);
        break;
      case '--require-lido':
        {
          const v = args[++i];
          config.requireLido.push(parseBool(v, '--require-lido'));
        }
        break;
      case '--pool-address':
    config.poolAddress.push(args[++i]);
        break;
      case '--time-window-days':
        config.timeWindowDays.push(Number(args[++i]));
        break;
      case '--high-percentile':
        config.highPercentile.push(Number(args[++i]));
        break;
      case '--low-percentile':
        config.lowPercentile.push(Number(args[++i]));
        break;
      case '--safety-margin-percent':
        config.safetyMarginPercent.push(Number(args[++i]));
        break;
      case '--rounding-margin-percent':
        config.roundingMarginPercent.push(Number(args[++i]));
        break;
      case '--target-num-trades':
        config.targetNumTrades.push(Number(args[++i]));
        break;
      case '--approve-token':
        {
          const v = args[++i];
          config.approveToken.push(parseBool(v, '--approve-token'));
        }
        break;
      case '--rolling-rate-limit-period-sec':
        config.rollingRateLimitPeriodSec.push(Number(args[++i]));
        break;
      case '--rolling-rate-limit-num-request':
        config.rollingRateLimitNumRequest.push(Number(args[++i]));
        break;
      case '--bin-size':
        config.binSize.push(Number(args[++i]));
        break;
      case '--log-file':
        {
          const v = args[++i];
          config.logFile.push(parseBool(v, '--log-file'));
        }
        break;
      case '--flash-loan':
        {
          const v = args[++i].toLowerCase().trim();
          if (!VALID_FLASH_LOAN_OPTIONS.includes(v)) {
            console.error(`[Main] Invalid --flash-loan value: must be token0/token1/both/none`);
            process.exit(1);
          }
          config.flashLoan.push(v);
        }
        break;
      case '--estimate-gas':
        {
          const v = args[++i];
          config.estimateGas.push(parseBool(v, '--estimate-gas'));
        }
        break;
      case '--quote-net-gas':
        {
          const v = args[++i];
          config.quoteNetGas.push(parseBool(v, '--quote-net-gas'));
        }
        break;
      case '--wallet-index':
        config.walletIndex.push(Number(args[++i]));
        break;
      case '--threshold-method':
        {
          const v = args[++i].toLowerCase().trim();
          if (!VALID_THRESHOLD_METHODS.includes(v)) {
            console.error(`[Main] Invalid --threshold-method value: must be percentile/bps`);
            process.exit(1);
          }
          config.thresholdMethod.push(v);
        }
        break;
      case '--signal-bps':
        config.signalBps.push(Number(args[++i]));
        break;
      case '--slippage-method':
        {
          const v = args[++i].trim();
          if (!VALID_SLIPPAGE_METHODS.includes(v)) {
            console.error(`[Main] Invalid --slippage-method value: must be adaptive/targetBps`);
            process.exit(1);
          }
          config.slippageMethod.push(v);
        }
        break;
      case '--execution-signal-bps-diff':
        config.executionSignalBpsDiff.push(Number(args[++i]));
        break;
      case '--strategy-type':
        {
          const v = args[++i].trim();
          if (!VALID_STRATEGY_TYPES.includes(v)) {
            console.error(`[Main] Invalid --strategy-type value: must be minuteBin/blockLastPrice`);
            process.exit(1);
          }
          config.strategyType.push(v);
        }
        break;
      case '--window-blocks':
        config.windowBlocks.push(Number(args[++i]));
        break;
      case '--manual-signal':
        {
          const v = args[++i];
          config.manualSignal.push(parseBool(v, '--manual-signal'));
        }
        break;
      case '--run-type':
        {
          const v = args[++i];
          if (v == null || v.startsWith('--')) {
            console.error('[Main] --run-type requires a value: test, dc, or live');
            process.exit(1);
          }
          if (!VALID_RUN_TYPES.includes(v)) {
            console.error(`[Main] Invalid --run-type value: must be ${VALID_RUN_TYPES.join('/')}`);
            process.exit(1);
          }
          config.runType = v;
        }
        break;
      case '--command-file':
        {
          const v = args[++i];
          if (v == null || v.startsWith('--')) {
            console.error('[Main] --command-file requires a file path');
            process.exit(1);
          }
          config.commandFile = v;
        }
        break;
      case '--command-chain':
        config.testChain = args[++i];
        break;
      case '--command-wallet': {
        const walletIdx = parseInt(args[++i], 10);
        if (!Number.isFinite(walletIdx) || walletIdx < 0) {
          console.error(`Invalid --command-wallet value: ${args[i]}`);
          process.exit(1);
        }
        config.testWalletIndex = walletIdx;
        break;
      }
      case '--command-pairs': {
        // Comma-separated CSV pair indices, e.g., "0,2,4" or single "12"
        const raw = args[++i];
        const indices = raw.split(',').map(s => parseInt(s.trim(), 10));
        if (indices.some(n => !Number.isFinite(n) || n < 0)) {
          console.error(`Invalid --command-pairs value: ${raw} (must be comma-separated non-negative integers)`);
          process.exit(1);
        }
        config.testPairIndices = new Set(indices);
        break;
      }
      case '--dc-no-resume':
        config.dcNoResume = true;
        break;
      case '--resume':
        config.resume = true;
        break;
      case '--help':
        console.log(`
Usage: node index.js [options]

Options:
  --chain <chain>                               Chain to use (repeat per pair)
  --token0 <address>                            First token address (repeat per pair)
  --token1 <address>                            Second token address (repeat per pair)
  --pool-address <address>                      Uniswap pool address (repeat per pair)
  --time-window-days <days>                     Time window for signal calculation (required for strategy-type=minuteBin)
  --high-percentile <number>                    High percentile threshold (required for threshold-method=percentile)
  --low-percentile <number>                     Lower percentile threshold (required for threshold-method=percentile)
  --safety-margin-percent <percent>             Safety buffer below liquidation LTV (repeat per pair)
  --rounding-margin-percent <percent>           Rounding buffer below collateral LTV (repeat per pair)
  --target-num-trades <int>                     Leverage cycles to derive target LTV (repeat per pair)
  --approve-token <true|false>                  Approve per-swap (repeat per pair)
  --require-lido <true|false>                   Require Lido functionality (repeat per pair)
  --rolling-rate-limit-period-sec <sec>         RPC limiter window (repeat per pair; must all match)
  --rolling-rate-limit-num-request <n>          RPC limiter max requests (repeat per pair; must all match)
  --bin-size <sec>                              Bin size in seconds (required for strategy-type=minuteBin)
  --wallet-index <int>                          Wallet index from WALLETS_JSON (repeat per pair)
  --log-file <true|false>                       Enable per-pair log file (repeat per pair)
  --flash-loan <token0|token1|both|none>        Flash loan mode for leverage/deleverage (repeat per pair)
  --estimate-gas <true|false>                   Use gas estimation RPC calls (repeat per pair, default: false - uses fixed limits)
  --quote-net-gas <true|false>                  Rank quotes by net-of-gas USD value via Chainlink ETH/USD (default: false)
  --threshold-method <percentile|bps>           Signal threshold calculation method (repeat per pair, default: percentile)
  --signal-bps <number>                         BPS deviation from mean for signal thresholds (repeat per pair, required for threshold-method=bps)
  --slippage-method <adaptive|targetBps>        Swap slippage calculation method (repeat per pair, default: adaptive)
  --execution-signal-bps-diff <number>          BPS adjustment from signal price (repeat per pair, required for slippage-method=targetBps)
                                                Positive=stricter, Negative=looser, Zero=at signal price
  --strategy-type <minuteBin|blockLastPrice>    Aggregation strategy (repeat per pair, default: minuteBin)
  --window-blocks <number>                      Number of blocks for lookback (repeat per pair, required for blockLastPrice)
  --manual-signal <true|false>                  Start in manual signal mode (repeat per pair, default: false)
  --run-type <test|dc|live>     Run type; appended to folder name, creates latest_<type> symlink (default: test)
  --command-file <path>        JSON file with commands to execute automatically (exits when done)
  --command-chain <chain>      Filter command file to pairs on this chain only
  --command-wallet <index>     Filter command file to pairs with this wallet index only
  --command-pairs <indices>    Filter command file to these CSV pair indices only (comma-separated, e.g., "0,2,4")
  --resume                     Resume into latest_<runType> folder instead of creating a new one
  --dc-no-resume               Start DC pairs fresh, ignoring any saved state
  --config-csv [path]          Read pairs from CSV (default: ./config.csv); no other args allowed
  --help                       Show this help message

Environment Variables:
  DRY_RUN=true                 Compute signals but skip execution
  SINGLE_CYCLE=true            Run one signal cycle and exit
  DURATION_SECONDS=N           Auto-stop after N seconds

Examples:
  # Base WETH/wstETH pair (mirrors config.csv values)
  node index.js --chain base --wallet-index 0 --token0 0x4200000000000000000000000000000000000006 --token1 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 --pool-address 0x20E068D76f9E90b90604500B84c7e19dCB923e7e --time-window-days 7 --high-percentile 85 --low-percentile 15 --bin-size 120 --require-lido true --safety-margin-percent 1.5 --rounding-margin-percent 0.1 --target-num-trades 10 --approve-token false --rolling-rate-limit-period-sec 1 --rolling-rate-limit-num-request 15 --log-file true --flash-loan both

  # Arbitrum USDC/USDT pair (mirrors config.csv values, no Lido)
  node index.js --chain arbitrum --wallet-index 0 --token0 0xaf88d065e77c8cC2239327C5EDb3A432268e5831 --token1 0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9 --pool-address 0xbE3aD6a5669Dc0B8b12FeBC03608860C31E2eef6 --time-window-days 7 --high-percentile 85 --low-percentile 15 --bin-size 120 --require-lido false --safety-margin-percent 1.5 --rounding-margin-percent 0.1 --target-num-trades 10 --approve-token false --rolling-rate-limit-period-sec 1 --rolling-rate-limit-num-request 15 --log-file true --flash-loan none

  # Two pairs, same wallet different chains
  node index.js --chain arbitrum --wallet-index 0 --token0 0xaf88d065e77c8cC2239327C5EDb3A432268e5831 --token1 0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9 --pool-address 0xbE3aD6a5669Dc0B8b12FeBC03608860C31E2eef6 --time-window-days 7 --high-percentile 85 --low-percentile 15 --bin-size 120 --require-lido false --safety-margin-percent 1.5 --rounding-margin-percent 0.1 --target-num-trades 10 --approve-token false --rolling-rate-limit-period-sec 1 --rolling-rate-limit-num-request 15 --log-file true --flash-loan none \\
                --chain base     --wallet-index 0 --token0 0x4200000000000000000000000000000000000006 --token1 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 --pool-address 0x20E068D76f9E90b90604500B84c7e19dCB923e7e --time-window-days 7 --high-percentile 85 --low-percentile 15 --bin-size 120 --require-lido true --safety-margin-percent 1.5 --rounding-margin-percent 0.1 --target-num-trades 10 --approve-token false --rolling-rate-limit-period-sec 1 --rolling-rate-limit-num-request 15 --log-file true --flash-loan both
        `);
        process.exit(0);
    }
  }

  // Validate required arguments
  if (config.configCsv) {
    // Guard: no other args should be provided with --config-csv
    const otherProvided = REQUIRED_KEYS.some(k => Array.isArray(config[k]) && config[k].length > 0);
    if (otherProvided) {
      console.error('Error: When using --config-csv, no other configuration flags may be provided.');
      process.exit(1);
    }
    csvToConfig(config, config.configCsvPath);
  }

  // Common required arrays check (applies to both CLI and CSV)
  const commonLength = config[REQUIRED_KEYS[0]].length;
  for (const k of REQUIRED_KEYS) {
    const arr = config[k];
    if (!Array.isArray(arr) || arr.length === 0) {
      console.error(`Error: --${k} is required and must be provided per pair`); process.exit(1);
    }
    if (arr.length !== commonLength) {
      console.error('Error: All repeated arguments must have the same number of entries'); process.exit(1);
    }
  }

  // Numeric and boolean validations
  function ensureAll(arr, pred, msg) { if (!arr.every(pred)) { console.error(msg); process.exit(1); } }
  // highPercentile, lowPercentile, binSize validation is deferred to per-pair enforcement helpers
  ensureAll(config.walletIndex, v => Number.isInteger(v) && v >= 0, 'Error: wallet-index must be non-negative integers');
  ensureAll(config.safetyMarginPercent, v => Number.isFinite(v), 'Error: safety-margin must be numbers');
  ensureAll(config.roundingMarginPercent, v => Number.isFinite(v), 'Error: rounding-margin must be numbers');
  ensureAll(config.targetNumTrades, v => Number.isInteger(v) && v > 0, 'Error: target-num-trades must be positive integers');
  ensureAll(config.rollingRateLimitPeriodSec, v => Number.isFinite(v) && v > 0, 'Error: rolling-rate-limit-period must be positive numbers');
  ensureAll(config.rollingRateLimitNumRequest, v => Number.isInteger(v) && v > 0, 'Error: rolling-rate-limit-num-request must be positive integers');
  ensureAll(config.requireLido, v => typeof v === 'boolean', 'Error: require-lido must be true/false');
  ensureAll(config.approveToken, v => typeof v === 'boolean', 'Error: approve-token must be true/false');
  ensureAll(config.logFile, v => typeof v === 'boolean', 'Error: log-file must be true/false');
  ensureAll(config.flashLoan, v => VALID_FLASH_LOAN_OPTIONS.includes(v), 'Error: flash-loan must be token0/token1/both/none');

  // Fill in defaults for estimateGas (defaults to false - use fixed gas limits)
  while (config.estimateGas.length < commonLength) {
    config.estimateGas.push(false);
  }
  ensureAll(config.estimateGas, v => typeof v === 'boolean', 'Error: estimate-gas must be true/false');

  // Enforce estimateGas identical across pairs (like rate limiter settings)
  if (!config.estimateGas.every(v => v === config.estimateGas[0])) {
    console.error('Error: estimate-gas must be identical across all pairs');
    process.exit(1);
  }

  // Fill in defaults for quoteNetGas (defaults to false - skip gas cost estimation in quote ranking)
  while (config.quoteNetGas.length < commonLength) { config.quoteNetGas.push(false); }
  ensureAll(config.quoteNetGas, v => typeof v === 'boolean', 'Error: quote-net-gas must be true/false');

  // Fill in defaults for conditionally-required params (for CLI mode without explicit values)
  while (config.highPercentile.length < commonLength) { config.highPercentile.push(null); }
  while (config.lowPercentile.length < commonLength) { config.lowPercentile.push(null); }
  while (config.binSize.length < commonLength) { config.binSize.push(null); }

  // Fill in defaults for optional configuration (for CLI mode without explicit values)
  while (config.thresholdMethod.length < commonLength) { config.thresholdMethod.push('percentile'); }
  while (config.signalBps.length < commonLength) { config.signalBps.push(null); }
  while (config.slippageMethod.length < commonLength) { config.slippageMethod.push('adaptive'); }
  while (config.executionSignalBpsDiff.length < commonLength) { config.executionSignalBpsDiff.push(null); }
  while (config.strategyType.length < commonLength) { config.strategyType.push('minuteBin'); }
  while (config.windowBlocks.length < commonLength) { config.windowBlocks.push(null); }
  while (config.manualSignal.length < commonLength) { config.manualSignal.push(false); }
  while (config.skipOutlierRemoval.length < commonLength) { config.skipOutlierRemoval.push(false); }
  while (config.mode.length < commonLength) { config.mode.push('trade'); }
  while (config.dcBpsValues.length < commonLength) { config.dcBpsValues.push(null); }
  while (config.dcWindowBlocks.length < commonLength) { config.dcWindowBlocks.push(null); }
  while (config.dcOutputFile.length < commonLength) { config.dcOutputFile.push(null); }
  while (config.dcQuoteAmountsToken0.length < commonLength) { config.dcQuoteAmountsToken0.push(null); }
  while (config.dcQuoteAmountsToken1.length < commonLength) { config.dcQuoteAmountsToken1.push(null); }
  while (config.dcFetchQuotes.length < commonLength) { config.dcFetchQuotes.push(true); }
  while (config.dcQuoteBlocksDefault.length < commonLength) { config.dcQuoteBlocksDefault.push(null); }
  while (config.dcQuoteBlocksOverrides.length < commonLength) { config.dcQuoteBlocksOverrides.push(null); }
  while (config.dcSamplePeriodMinutes.length < commonLength) { config.dcSamplePeriodMinutes.push(30); }
  while (config.quoteIpIndices.length < commonLength) { config.quoteIpIndices.push([]); }
  while (config.dex.length < commonLength) { config.dex.push('uniswap-v3'); }
  while (config.detrend.length < commonLength) { config.detrend.push(''); }
  while (config.borrowDirection.length < commonLength) { config.borrowDirection.push('both'); }

  // Backward compat: auto-map requireLido=true to detrend='wstETH' when detrend is empty
  for (let i = 0; i < commonLength; i++) {
    if (config.requireLido[i] && !config.detrend[i]) {
      config.detrend[i] = 'wstETH';
    }
    if (config.requireLido[i]) {
      console.warn('[Config] Warning: requireLido is deprecated for pair ' + (i + 1) + ' — use detrend=wstETH instead');
    }
  }

  // Validate optional enum/boolean types
  ensureAll(config.thresholdMethod, v => VALID_THRESHOLD_METHODS.includes(v), 'Error: threshold-method must be percentile/bps');
  ensureAll(config.slippageMethod, v => VALID_SLIPPAGE_METHODS.includes(v), 'Error: slippage-method must be adaptive/targetBps');
  ensureAll(config.strategyType, v => VALID_STRATEGY_TYPES.includes(v), 'Error: strategy-type must be minuteBin/blockLastPrice');
  ensureAll(config.manualSignal, v => typeof v === 'boolean', 'Error: manual-signal must be true/false');
  ensureAll(config.skipOutlierRemoval, v => typeof v === 'boolean', 'Error: skip-outlier-removal must be true/false');
  ensureAll(config.mode, v => VALID_MODES.includes(v), 'Error: mode must be trade/dataCollection');
  ensureAll(config.dex, v => VALID_DEX_TYPES.includes(v), `Error: dex must be one of: ${VALID_DEX_TYPES.join(', ')}`);
  ensureAll(config.borrowDirection, v => VALID_BORROW_DIRECTION_OPTIONS.includes(v), `Error: borrowDirection must be one of: ${VALID_BORROW_DIRECTION_OPTIONS.join(', ')}`);

  // Per-pair enforcement of conditionally-required params and warnings for unused params
  for (let i = 0; i < commonLength; i++) {
    enforceModeParams(config, i);
    enforceStrategyParams(config, i);
    enforceThresholdParams(config, i);
    enforceSlippageParams(config, i);
    enforceFlashLoanBorrowDirection(config, i);
  }

  // Enforce rolling rate limiter identical across pairs
  const rlPeriodArrPA = config.rollingRateLimitPeriodSec.map(Number);
  const rlMaxArrPA = config.rollingRateLimitNumRequest.map(Number);
  if (!rlPeriodArrPA.every(v => v === rlPeriodArrPA[0]) || !rlMaxArrPA.every(v => v === rlMaxArrPA[0])) {
    console.error('Error: rolling-rate-limit-period and rolling-rate-limit-num-request must be identical across all pairs');
    process.exit(1);
  }

  // Resolve URLs and addresses for all chains
  for (let i = 0; i < config.chain.length; i++) {
    const chain = config.chain[i];
    if (!rpcUrl[chain]) {
      console.error(`[Main] Missing RPC URL for chain ${chain}`);
      process.exit(1);
    }
    if (!wsUrl[chain]) {
      console.error(`[Main] Missing WebSocket URL for chain ${chain}`);
      process.exit(1);
    }
    if (!uniswapSubgraphUrl[chain]) {
      console.error(`[Main] Missing Uniswap Subgraph URL for chain ${chain}`);
      process.exit(1);
    }
    if (!address[chain] || !address[chain].aave || !address[chain].aave.poolProxy) {
      console.error(`[Main] Missing Aave pool proxy address for chain ${chain}`);
      process.exit(1);
    }
  }

  // Provider array for all pairs (shared rate limiting queue)
  // Uses HTTP for RPC calls + WebSocket for instant block events (hybrid approach for blockLastPrice mode)
  config.provider = config.chain.map(chain => new JsonRpcProvider(rpcUrl[chain]));
  config.provider.forEach((provider, i) => {
    const chain = config.chain[i];
    wrapProviderSend(provider, { queueName: "default", sendUrl: sendRpcUrl[chain] });
  });

  // Unified WSS: one WebSocket per chain for both blocks and swap events.
  // Halves connection count, eliminates thundering herd on reconnect,
  // and uses exponential backoff + jitter to prevent rate-limit bursts.
  const chainWssSubs = new Map(); // chain → { chainWss, blockProviders }
  config.wsBlockSubscriptions = new Array(config.chain.length).fill(null);
  config.swapSubscriptions = new Array(config.chain.length).fill(null);

  for (let i = 0; i < config.chain.length; i++) {
    const chain = config.chain[i];

    if (!wsUrl[chain]) {
      console.warn(`[Config] No WebSocket URL for chain ${chain}, block timestamp cache unavailable`);
      continue;
    }

    if (!chainWssSubs.has(chain)) {
      try {
        // blockProviders: httpProviders that need block event forwarding (blockLastPrice only)
        const blockProviders = [];
        const chainWss = createChainWss(chain, {
          onBlock: (blockNumber) => {
            for (const hp of blockProviders) {
              hp.emit("block", blockNumber);
              if (hp.setCachedBlockNumber) hp.setCachedBlockNumber(blockNumber);
            }
          },
          silent: true,
          onError: () => {
            for (const hp of blockProviders) {
              if (hp.clearCachedBlockNumber) hp.clearCachedBlockNumber();
            }
          },
          onDisconnect: () => {
            for (const hp of blockProviders) {
              if (hp.clearCachedBlockNumber) hp.clearCachedBlockNumber();
            }
          },
        });
        chainWssSubs.set(chain, { chainWss, blockProviders });
        console.log(`[Config] Unified WebSocket for ${chain}: blocks + swaps`);
      } catch (err) {
        console.warn(`[Config] Failed to set up WebSocket for ${chain}: ${err.message}`);
        continue;
      }
    }

    const { chainWss, blockProviders } = chainWssSubs.get(chain);

    // blockLastPrice pairs need block events forwarded to their per-pair HTTP JsonRpcProvider
    if (config.strategyType[i] === 'blockLastPrice') {
      const provider = config.provider[i];
      blockProviders.push(provider);

      // Prevent ethers from starting its internal PollingBlockSubscriber when
      // provider.on("block", ...) is called later (in pairInitializer). Blocks are
      // already forwarded from WebSocket via hp.emit("block"), so polling would
      // cause duplicate block events reaching the executor.
      const origGetSubscriber = provider._getSubscriber.bind(provider);
      provider._getSubscriber = (sub) => {
        if (sub.type === 'block') return new UnmanagedSubscriber('block');
        return origGetSubscriber(sub);
      };
    }

    // All pairs on the same chain share one chainWss (same blockTimestampCache, structuredLoggers)
    config.wsBlockSubscriptions[i] = chainWss;

    // Swap subscriptions are all deferred to pairInitializer/initializeDCPair
    // (adapter creation needs token decimals from TokenService for non-Uniswap pools,
    // and we keep it consistent by deferring all DEX types to the same stage)
  }

  // Validate wallet index
  let wallets;
  try {
    wallets = parseWalletsFromEnv();
  } catch (err) {
    console.error(err.message || err);
    process.exit(1);
  }
  if (config.walletIndex.some(idx => !Number.isInteger(idx) || idx < 0)) {
    console.error('[Main] Invalid --wallet-index: must be non-negative integers');
    process.exit(1);
  }
  const maxWalletIndex = Math.max(...config.walletIndex);
  if (Number.isFinite(maxWalletIndex) && (maxWalletIndex + 1 > wallets.length)) {
    console.error(`[Main] Wallet index out of range: max index ${maxWalletIndex}, available wallets ${wallets.length}`);
    process.exit(1);
  }

  // Ensure no duplicate (chain, index) combinations (trade pairs only — DC pairs don't use wallets)
  const seenCombo = new Set();
  for (let i = 0; i < config.chain.length; i++) {
    if (config.mode[i] === 'dataCollection') continue;
    const key = `${config.chain[i]}|${config.walletIndex[i]}`;
    if (seenCombo.has(key)) {
      console.error(`[Main] Duplicate (chain, walletIndex) not allowed: ${key}`);
      process.exit(1);
    }
    seenCombo.add(key);
  }

  // After validating wallet index, construct and save Wallet objects
  config.wallet = config.walletIndex.map((wIdx, i) => new Wallet(wallets[wIdx].sk, config.provider[i]));

  return config;
}
