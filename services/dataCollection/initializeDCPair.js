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
import { fetchHistoricalLido } from '../fetchHistoricalLido.js';
import { subscribeSwaps } from '../subscribeSwap.js';
import { DataStore } from '../dataStore.js';
import { CleanDataManager } from '../cleanDataManager.js';
import { BlockLastPriceStrategy } from '../strategies/aggregation/BlockLastPriceStrategy.js';
import { createSignalExecutor } from '../SignalExecutor.js';
import { ArithmeticMeanStrategy } from '../strategies/mean/ArithmeticMeanStrategy.js';
import { retry } from '../retry.js';
import { chainId as chainIds, avgBlockTimeMs } from '../../config/chains.js';
import { formatStartTimestamp } from '../pairInitializer.js';

import { DataCollectionExecutor } from './DataCollectionExecutor.js';
import { VirtualPositionTracker } from './VirtualPositionTracker.js';
import { QuoteCoordinator } from './QuoteCoordinator.js';
import { NdjsonLogger } from './NdjsonLogger.js';

/**
 * Initialize a single data collection pair.
 *
 * @param {Object} config - Global configuration from parseConfig()
 * @param {number} i - Pair index
 * @param {string} runRootDir - Root directory for this run's output
 * @param {Object|null} sharedLidoFetcher - Shared LidoFetcher instance (if any pair requires Lido)
 * @param {Function} [registerFn] - Optional callback to register executor with REPL: ({ executor, label }) => void
 */
export async function initializeDCPair(config, i, runRootDir, sharedLidoFetcher = null, registerFn = null) {
  const pairPrefix = `[DC Pair ${i}]`;

  const chain = config.chain[i];
  const token0 = config.token0[i];
  const token1 = config.token1[i];
  const poolAddress = config.poolAddress[i];
  const requireLido = config.requireLido[i] ?? false;
  const skipOutlierRemoval = config.skipOutlierRemoval[i] ?? false;

  // Parse DC-specific config (windowBlocks already derived from max(dcWindowBlocks) by configParser)
  const dcBpsValues = config.dcBpsValues[i].split(',').map(s => Number(s.trim()));
  const dcWindowBlocks = config.dcWindowBlocks[i].split(',').map(s => Number(s.trim()));
  const dcOutputFile = config.dcOutputFile[i];
  const dcQuoteAmount = config.dcQuoteAmount[i] || null;
  const dcFetchQuotes = config.dcFetchQuotes[i] ?? true;
  const maxWindowBlocks = config.windowBlocks[i]; // max(dcWindowBlocks), set by configParser

  console.log(
    `${pairPrefix} Initializing DC pair: chain=${chain}, pool=${poolAddress}, ` +
    `bps=[${dcBpsValues}], windowBlocks=[${dcWindowBlocks}], ` +
    `fetchQuotes=${dcFetchQuotes}, output=${dcOutputFile}`
  );

  // Use read-only provider (no signer needed for DC)
  const provider = config.provider[i];

  // Create data directory
  const pairFolder = `${chain}_${token0.slice(0, 8)}_${token1.slice(0, 8)}_dc`;
  const dataDir = path.join(runRootDir, pairFolder, 'data');
  try { fs.mkdirSync(dataDir, { recursive: true }); } catch {
    console.error(`${pairPrefix} Failed to create data directory: ${dataDir}`);
    throw new Error(`Failed to create data directory: ${dataDir}`);
  }

  const swapFilePath = path.join(dataDir, `${chain}_dc_swap.ndjson`);
  const lidoFilePath = path.join(dataDir, `${chain}_dc_lido.ndjson`);
  const cleanFilePath = path.join(dataDir, `${chain}_dc_swap_clean.ndjson`);

  // Fetch historical swaps
  let historicalSwaps;
  try {
    const currentBlock = await retry(() => provider.getBlockNumber(), {
      label: `${pairPrefix} getBlockNumber`
    });
    const startBlock = currentBlock - maxWindowBlocks;
    console.log(`${pairPrefix} Fetching historical swaps from block ${startBlock} to ${currentBlock} (${maxWindowBlocks} blocks)...`);
    historicalSwaps = await fetchHistoricalByBlock(
      swapFilePath,
      poolAddress,
      maxWindowBlocks,
      chain,
      currentBlock,
    );
    console.log(`${pairPrefix} Loaded ${historicalSwaps.length} historical swaps.`);
  } catch (err) {
    console.error(`${pairPrefix} Failed to fetch historical swaps:`, err);
    throw err;
  }

  // Fetch historical Lido data if required (mirrors production pairInitializer)
  let historicalLido = [];
  let lidoWindowSecs = null;
  if (requireLido) {
    const numericChainId = chainIds[chain];
    const blockTimeMs = avgBlockTimeMs[numericChainId];
    if (!blockTimeMs) throw new Error(`No block time configured for chain ${chain} (chainId ${numericChainId})`);
    lidoWindowSecs = Math.ceil(maxWindowBlocks * blockTimeMs / 1000 * 1.2);
    const lidoWindowDays = Math.ceil(lidoWindowSecs / 86400);
    console.log(`${pairPrefix} Lido window: ${maxWindowBlocks} blocks × ${blockTimeMs}ms × 1.2 = ${lidoWindowSecs}s (${(lidoWindowSecs / 86400).toFixed(1)} days)`);
    try {
      const LIDO_FILE = process.env.LIDO_FILE || path.join(process.cwd(), 'lidoHistory.ndjson');
      const rawLido = await fetchHistoricalLido(LIDO_FILE, lidoWindowDays);
      historicalLido = rawLido.map(rec => {
        const totalPooledEther = Number(rec.totalPooledEther);
        if (!Number.isFinite(totalPooledEther) || totalPooledEther === 0) {
          throw new Error(`Invalid totalPooledEther: ${rec.totalPooledEther}`);
        }
        return {
          blockNumber:      Number(rec.block),
          timestamp:        Number(rec.blockTime),
          totalPooledEther,
          totalShares:      Number(rec.totalShares),
          lidoPrice:        Number(rec.totalShares) / totalPooledEther,
        };
      });
      console.log(`${pairPrefix} Loaded ${historicalLido.length} historical Lido records.`);
    } catch (err) {
      console.error(`${pairPrefix} Failed to fetch historical Lido:`, err);
      throw err;
    }
  }

  // Create DataStore
  const dataStoreConfig = {
    swapFilePath,
    lidoFilePath,
    windowBlocks: maxWindowBlocks,
  };
  if (lidoWindowSecs) {
    dataStoreConfig.lidoWindowSecs = lidoWindowSecs;
  }
  const dataStore = new DataStore(dataStoreConfig);
  dataStore.initialize(historicalSwaps, historicalLido);

  // Create aggregation strategy (blockLastPrice only for DC)
  const aggregationStrategy = new BlockLastPriceStrategy({
    windowBlocks: maxWindowBlocks,
    chainId: chainIds[chain],
    requireLido: requireLido,
  });

  // Create CleanDataManager
  const cleanDataManager = new CleanDataManager({
    strategy: aggregationStrategy,
    dataStore,
    cleanFilePath,
    requireLido,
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
  };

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
    dcQuoteAmount,
    chain,
    poolAddress,
    requireLido,
    lidoFetcher: requireLido ? sharedLidoFetcher : null,
    queueName: `dc-runSignal-${i}`,
    token0Address: token0,
    token1Address: token1,
    pairConfig,
  });

  try { if (executor.ready) await executor.ready; }
  catch (err) { console.error(`${pairPrefix} Failed to init DC executor:`, err); throw err; }

  // Subscribe to swaps
  const wsSub = config.wsBlockSubscriptions[i];
  const blockTimestampCache = wsSub ? wsSub.blockTimestampCache : null;
  await subscribeSwaps(async swap => {
    executor.emit('newSwap', swap);
  }, poolAddress, chain, { blockTimestampCache });

  // Subscribe to block events for BlockLastPriceStrategy
  provider.on('block', (blockNumber) => {
    executor.emit('newBlock', blockNumber);
  });

  // Register with REPL if callback provided
  if (registerFn) {
    const label = `${chain}_${token0.slice(0, 8)}_${token1.slice(0, 8)}_dc`;
    registerFn({ executor, label });
  }

  console.log(`${pairPrefix} Data collection pair initialized and subscribed`);
}
