/**
 * Data Collection Pair Initializer
 *
 * Mirrors pairInitializer.initializePair() but creates a DataCollectionExecutor.
 * Skips wallet, signer, lending providers, token approvals, flash loan setup.
 * Only needs: read-only provider, historical data, signal computation, DC components.
 */

import { ethers } from 'ethers';
import path from 'path';
import fs from 'fs';
import { fetchHistoricalByBlock } from '../fetchHistorical.js';
import { DataStore } from '../dataStore.js';
import { CleanDataManager } from '../cleanDataManager.js';
import { BlockLastPriceStrategy } from '../strategies/aggregation/BlockLastPriceStrategy.js';
import { createSignalExecutor } from '../SignalExecutor.js';
import { ArithmeticMeanStrategy } from '../strategies/mean/ArithmeticMeanStrategy.js';
import { retry } from '../retry.js';
import { chainId as chainIds, avgBlockTimeMs } from '../../config/chains.js';
import { createPoolAdapter } from '../poolAdapters/registry.js';
import { loadNdjson } from '../rawDataCache/helpers.js';
import { parseDetrendSymbols, resolveCurveCoinMapping, fetchPoolFee } from '../pairHelpers.js';

import { erc20Abi } from '../../config/abis/index.js';

import { DataCollectionExecutor } from './DataCollectionExecutor.js';
import { VirtualPositionTracker } from './VirtualPositionTracker.js';
import { QuoteCoordinator } from './QuoteCoordinator.js';
import { NdjsonLogger } from './NdjsonLogger.js';
import { getBaselineSlippage } from '../../aggregator/slippageConfig.js';

/**
 * Initialize a single data collection pair.
 *
 * @param {Object} config - Global configuration from parseConfig()
 * @param {number} i - Pair index
 * @param {string} runRootDir - Root directory for this run's output
 * @param {Function} [registerFn] - Optional callback to register executor with REPL: ({ executor, label }) => void
 * @param {import('../rateFetcher.js').RateFetcher|null} sharedRateFetcher - Shared RateFetcher instance (if any pair requires detrending)
 */
export async function initializeDCPair(config, i, runRootDir, registerFn = null, sharedRateFetcher = null) {
  const pairPrefix = `[DC Pair ${i}]`;

  const chain = config.chain[i];
  const token0 = config.token0[i];
  const token1 = config.token1[i];
  const poolAddress = config.poolAddress[i];
  const skipOutlierRemoval = config.skipOutlierRemoval[i] ?? false;

  // Parse detrend string into { token0: symbolOrNull, token1: symbolOrNull }
  const detrendSymbols = parseDetrendSymbols(
    config.detrend[i], token0, token1, chain, `${pairPrefix} `,
  );
  const requireDetrend = !!(detrendSymbols.token0 || detrendSymbols.token1);

  // Parse DC-specific config (windowBlocks already derived from max(dcWindowBlocks) by configParser)
  const dcBpsValues = config.dcBpsValues[i].split(',').map(s => Number(s.trim()));
  const dcWindowBlocks = config.dcWindowBlocks[i].split(',').map(s => Number(s.trim()));
  const dcOutputFileRaw = config.dcOutputFile[i];
  // Non-live/dc runs write to _test.ndjson to avoid clobbering live session state
  const isMainRun = config.runType === 'live' || config.runType === 'dc';
  const dcOutputFile = isMainRun
    ? dcOutputFileRaw
    : dcOutputFileRaw.replace(/\.ndjson$/, '_test.ndjson');
  // Parse human-readable amounts (will be converted to wei after fetching decimals)
  const dcDisplayAmountsToken0 = config.dcQuoteAmountsToken0[i]
    ? config.dcQuoteAmountsToken0[i].split(',').map(s => s.trim()).filter(Boolean)
    : [];
  const dcDisplayAmountsToken1 = config.dcQuoteAmountsToken1[i]
    ? config.dcQuoteAmountsToken1[i].split(',').map(s => s.trim()).filter(Boolean)
    : [];
  const dcFetchQuotes = config.dcFetchQuotes[i] ?? true;
  const dcQuoteBlocksDefault = config.dcQuoteBlocksDefault[i] != null ? Number(config.dcQuoteBlocksDefault[i]) : 1;
  const dcQuoteBlocksOverrides = config.dcQuoteBlocksOverrides[i] ?? null;
  const dcSamplePeriodMinutes = config.dcSamplePeriodMinutes[i] ?? 30;
  const maxWindowBlocks = config.windowBlocks[i]; // max(dcWindowBlocks), set by configParser

  // Use read-only provider (no signer needed for DC)
  const provider = config.provider[i];

  // Fetch token decimals for human-readable → wei conversion
  // Always fetch for non-Uniswap pools (Curve/Fluid need decimals for midPrice)
  const dex = config.dex?.[i] ?? 'uniswap-v3';
  let token0Decimals = 18;
  let token1Decimals = 18;
  if (dex !== 'uniswap-v3' || dcDisplayAmountsToken0.length > 0 || dcDisplayAmountsToken1.length > 0) {
    const token0Contract = new ethers.Contract(token0, erc20Abi, provider);
    const token1Contract = new ethers.Contract(token1, erc20Abi, provider);
    [token0Decimals, token1Decimals] = await Promise.all([
      retry(() => token0Contract.decimals(), { label: `${pairPrefix} token0.decimals` }),
      retry(() => token1Contract.decimals(), { label: `${pairPrefix} token1.decimals` }),
    ]);
    token0Decimals = Number(token0Decimals);
    token1Decimals = Number(token1Decimals);
    console.log(`${pairPrefix} Token decimals: token0=${token0Decimals}, token1=${token1Decimals}`);
  }

  // Convert human-readable amounts to wei strings
  let dcQuoteAmountsToken0, dcQuoteAmountsToken1;
  try {
    dcQuoteAmountsToken0 = dcDisplayAmountsToken0.map(s => ethers.parseUnits(s, token0Decimals).toString());
    dcQuoteAmountsToken1 = dcDisplayAmountsToken1.map(s => ethers.parseUnits(s, token1Decimals).toString());
  } catch (err) {
    console.error(`${pairPrefix} Failed to parse quote amounts: ${err.message}`);
    console.error(`${pairPrefix}   dcQuoteAmountsToken0=${JSON.stringify(dcDisplayAmountsToken0)}, token0Decimals=${token0Decimals}`);
    console.error(`${pairPrefix}   dcQuoteAmountsToken1=${JSON.stringify(dcDisplayAmountsToken1)}, token1Decimals=${token1Decimals}`);
    throw new Error(`Invalid dcQuoteAmounts — values must be valid decimal numbers (e.g. "0.0001", "1.5")`);
  }

  // Validate slippage config for both directions if quotes are enabled (panic early)
  if (dcFetchQuotes) {
    try {
      getBaselineSlippage(chain, token0, token1);
      getBaselineSlippage(chain, token1, token0);
      console.log(`${pairPrefix} Slippage config validated for ${token0.slice(0, 8)}↔${token1.slice(0, 8)}`);
    } catch (error) {
      console.error(`${pairPrefix} Slippage config validation failed:`, error.message);
      process.exit(1);
    }
  }

  // Convert dcSamplePeriodMinutes to blocks using chain's avg block time
  const numericChainIdForBlockTime = chainIds[chain];
  const avgBlockMs = avgBlockTimeMs[numericChainIdForBlockTime] ?? 2000;
  const dcSamplePeriodBlocks = Math.max(1, Math.round((dcSamplePeriodMinutes * 60 * 1000) / avgBlockMs));

  console.log(
    `${pairPrefix} Initializing DC pair: chain=${chain}, pool=${poolAddress}, ` +
    `bps=[${dcBpsValues}], windowBlocks=[${dcWindowBlocks}], ` +
    `fetchQuotes=${dcFetchQuotes}, amountsT0=[${dcDisplayAmountsToken0}], amountsT1=[${dcDisplayAmountsToken1}], ` +
    `quoteBlocksDefault=${dcQuoteBlocksDefault}, ` +
    `samplePeriod=${dcSamplePeriodMinutes}min (${dcSamplePeriodBlocks} blocks), output=${dcOutputFile}`
  );

  // Create data directory
  const pairFolder = `${chain}_${token0.slice(0, 8)}_${token1.slice(0, 8)}_dc`;
  const dataDir = path.join(runRootDir, pairFolder, 'data');
  try { fs.mkdirSync(dataDir, { recursive: true }); } catch {
    console.error(`${pairPrefix} Failed to create data directory: ${dataDir}`);
    throw new Error(`Failed to create data directory: ${dataDir}`);
  }

  const swapFilePath = path.join(dataDir, `${chain}_dc_swap.ndjson`);
  const cleanFilePath = path.join(dataDir, `${chain}_dc_swap_clean.ndjson`);

  // Create pool adapter early — needed for adapter-aware historical fetch
  const adapterOpts = {
    token0Address: token0, token1Address: token1,
    token0Decimals, token1Decimals,
  };
  if (dex === 'curve') {
    const { coinMapping, poolVariant } = await resolveCurveCoinMapping(
      poolAddress, token0, token1, provider, ethers,
    );
    adapterOpts.coinMapping = coinMapping;
    adapterOpts.poolVariant = poolVariant;
  }
  // Fetch pool fee for non-Uniswap DEXes
  if (dex === 'curve' || dex === 'fluid-dex') {
    adapterOpts.feeRate = await fetchPoolFee(poolAddress, dex, provider, ethers);
  }
  const adapter = createPoolAdapter(dex, adapterOpts);

  const historyOpts = {
    provider,
    tokenInfo: {
      token0: { decimals: token0Decimals, address: token0 },
      token1: { decimals: token1Decimals, address: token1 },
    },
  };

  // Fetch historical swaps
  let historicalSwaps;
  try {
    const currentBlock = await retry(() => provider.getBlockNumber(), {
      label: `${pairPrefix} getBlockNumber`
    });
    const startBlock = currentBlock - maxWindowBlocks;
    console.log(`${pairPrefix} Fetching historical swaps from block ${startBlock} to ${currentBlock} (${maxWindowBlocks} blocks)...`);
    historicalSwaps = await fetchHistoricalByBlock(
      poolAddress,
      maxWindowBlocks,
      chain,
      currentBlock,
      { adapter, ...historyOpts },
    );
    console.log(`${pairPrefix} Loaded ${historicalSwaps.length} historical swaps.`);
  } catch (err) {
    console.error(`${pairPrefix} Failed to fetch historical swaps:`, err);
    throw err;
  }

  // Fetch historical rate data for generic detrending
  let historicalRates = {};
  if (requireDetrend) {
    const { ensureRateCached, readCachedRate } = await import('../rawDataCache/rateCache.js');
    const currentBlock = await retry(() => provider.getBlockNumber(), {
      label: `${pairPrefix} getBlockNumber (rates)`
    });
    const startBlock = currentBlock - maxWindowBlocks;
    const endBlock = currentBlock;

    for (const sym of [detrendSymbols.token0, detrendSymbols.token1].filter(Boolean)) {
      await ensureRateCached(sym, startBlock, endBlock, chain, provider);
      historicalRates[sym] = await readCachedRate(sym, startBlock, endBlock, chain);
      console.log(`${pairPrefix} Loaded ${historicalRates[sym].length} historical rate records for ${sym}`);
    }
  }

  // Create DataStore
  const dataStoreConfig = {
    swapFilePath,
    windowBlocks: maxWindowBlocks,
  };
  const dataStore = new DataStore(dataStoreConfig);
  dataStore.initialize(historicalSwaps, { rates: historicalRates });

  // Create aggregation strategy (blockLastPrice only for DC)
  const aggregationStrategy = new BlockLastPriceStrategy({
    windowBlocks: maxWindowBlocks,
    chainId: chainIds[chain],
    detrendSymbols,
    feeRate: adapterOpts.feeRate ?? 0,
  });

  // Create CleanDataManager
  const cleanDataManager = new CleanDataManager({
    strategy: aggregationStrategy,
    dataStore,
    cleanFilePath,
    detrendSymbols,
  });

  // Create mean strategy with WASM
  const meanStrategy = new ArithmeticMeanStrategy({
    skipOutlierRemoval: skipOutlierRemoval,
  });

  try {
    const { initWasm } = await import('../strategies/mean/wasmCompute.js');
    const wasm = await initWasm();
    meanStrategy._wasm = wasm;
    console.log(`${pairPrefix} WASM compute module ready`);
  } catch (err) {
    console.warn(`${pairPrefix} WASM compute not available, using JS fallback: ${err.message}`);
  }

  // Create SignalExecutor (no actionRegistry — DC never executes)
  const signalExecutor = createSignalExecutor({
    meanStrategy,
    actionRegistry: null,
  });

  // Create DC components
  const virtualPositionTracker = new VirtualPositionTracker();
  const ndjsonLogger = new NdjsonLogger(dcOutputFile);
  const quoteCoordinator = dcFetchQuotes ? new QuoteCoordinator() : null;

  // Build base config for getThresholdInfo calls
  const pairConfig = {
    thresholdMethod: 'bps',
    signalBps: dcBpsValues[0], // Will be overridden per-combo
    highPercentile: config.highPercentile[i],
    lowPercentile: config.lowPercentile[i],
    detrendSymbols,
  };

  // Pre-initialize shared RateFetcher with a provider (DCExecutor requires it to be initialized)
  if (requireDetrend && sharedRateFetcher && !sharedRateFetcher.isInitialized()) {
    await sharedRateFetcher.initialize(provider);
    console.log(`${pairPrefix} Pre-initialized shared RateFetcher with provider`);
  }

  // Create DataCollectionExecutor
  const executor = new DataCollectionExecutor({
    dataStore,
    cleanDataManager,
    signalExecutor,
    virtualPositionTracker,
    ndjsonLogger,
    quoteCoordinator,
    dcBpsValues,
    dcWindowBlocks,
    dcFetchQuotes,
    dcQuoteAmountsToken0,
    dcQuoteAmountsToken1,
    dcDisplayAmountsToken0,
    dcDisplayAmountsToken1,
    dcQuoteBlocksDefault,
    dcQuoteBlocksOverrides,
    dcSamplePeriodBlocks,
    chain,
    poolAddress,
    rateFetcher: requireDetrend ? sharedRateFetcher : null,
    detrendSymbols,
    queueName: `dc-runSignal-${i}`,
    token0Address: token0,
    token1Address: token1,
    pairConfig,
    pairIndex: i,
    manualSignal: config.manualSignal[i] ?? false,
  });

  try { if (executor.ready) await executor.ready; }
  catch (err) { console.error(`${pairPrefix} Failed to init DC executor:`, err); throw err; }

  // Resume state from prior run (unless --dc-no-resume)
  // For non-main runs (test), read from the main file for resume but write to _test file
  const dcResumeFile = isMainRun ? dcOutputFile : dcOutputFileRaw;
  let resumeInfo = { resumed: false, restoredCombos: 0, newCombos: 0, droppedCombos: 0 };
  if (!config.dcNoResume) {
    try {
      const records = await loadNdjson(dcResumeFile);

      // Concurrent run detection (main runs only): if data records (legend, signal, etc.)
      // exist after the latest session_stop, another process is actively writing.
      // A session_start after session_stop is normal (crashed prior run) — warn and proceed.
      if (isMainRun && records.length > 0) {
        let lastStopIdx = -1;
        let lastTypedIdx = -1;
        let lastTypedType = null;
        for (let j = records.length - 1; j >= 0; j--) {
          const t = records[j].type;
          if (!t) continue;
          if (lastTypedIdx === -1) { lastTypedIdx = j; lastTypedType = t; }
          if (t === 'session_stop' && lastStopIdx === -1) lastStopIdx = j;
          if (lastStopIdx !== -1) break;
        }
        if (lastTypedIdx > lastStopIdx && lastStopIdx !== -1) {
          if (lastTypedType === 'session_start') {
            // Prior run crashed after session_start but before session_stop — safe to proceed
            console.warn(
              `${pairPrefix} Prior run crashed without writing session_stop ` +
              `(session_start at record ${lastTypedIdx}, last session_stop at ${lastStopIdx}). Resuming.`
            );
          } else {
            // Data records (legend, signal, etc.) after session_stop — active concurrent writer
            console.error(
              `${pairPrefix} FATAL: Another run appears to be writing to ${dcResumeFile} ` +
              `(last session_stop at record ${lastStopIdx}, but ${lastTypedType} record at ${lastTypedIdx}). ` +
              `Stop the other process first.`
            );
            process.exit(1);
          }
        }
      }

      // Find the last session_stop record
      let lastStop = null;
      for (let j = records.length - 1; j >= 0; j--) {
        if (records[j].type === 'session_stop') {
          lastStop = records[j];
          break;
        }
      }
      if (lastStop) {
        const result = executor.restoreState(lastStop);
        resumeInfo = { resumed: true, ...result };
      }
    } catch (err) {
      console.warn(`${pairPrefix} Failed to load prior DC state, starting fresh:`, err.message);
    }
  }
  executor.writeSessionStart(resumeInfo);

  // Use shared swap subscription from config (one WSS per chain+pool)
  // Reuse adapter created earlier for historical fetch
  let sharedSwapSub = config.swapSubscriptions[i];
  if (!sharedSwapSub) {
    const wsSub = config.wsBlockSubscriptions[i];
    if (wsSub) {
      sharedSwapSub = wsSub.addSwapPool(poolAddress, adapter);
    }
  }
  if (sharedSwapSub) {
    sharedSwapSub.addConsumer(
      async (swap) => { executor.emit('newSwap', swap); }
    );
  }

  // Subscribe to block events for BlockLastPriceStrategy
  provider.on('block', (blockNumber) => {
    executor.emit('newBlock', blockNumber);
  });

  // Register with REPL if callback provided
  if (registerFn) {
    const label = `${chain}_${token0.slice(0, 8)}_${token1.slice(0, 8)}_dc`;
    registerFn({ executor, label, chain, walletIndex: config.walletIndex[i], mode: 'dataCollection' });
  }

  console.log(`${pairPrefix} Data collection pair initialized and subscribed`);
}
