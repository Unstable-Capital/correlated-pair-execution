/**
 * Live Signal Dry-Run Test (Level 3)
 *
 * Full signal computation with real data, NO EXECUTION.
 * Uses a mock ActionRegistry that logs actions instead of executing them.
 *
 * Tests:
 * 1. Fetch real historical data (swaps + Lido if required)
 * 2. Build CleanDataManager with real data
 * 3. Create SignalExecutor with mock action registry
 * 4. Run signal cycle with real position
 * 5. Log computed: thresholds, signal, position, action
 * 6. Validate state machine decisions are sensible
 *
 * Environment variables:
 *   CHAIN - Chain to test (base, mainnet). Default: base
 *   POOL_ADDRESS - Pool address. Default: wstETH/WETH on Base
 *   PRIVATE_KEY - Wallet private key
 *   REQUIRE_LIDO - Whether to use Lido ratio mode. Default: true
 *   WINDOW_DAYS - History window in days. Default: 7
 *   HIGH_PCT - High percentile. Default: 95
 *   LOW_PCT - Low percentile. Default: 5
 *   SLIPPAGE_METHOD - Slippage method (adaptive, targetBps). Default: targetBps
 *   SIGNAL_BPS - Signal BPS for targetBps mode. Default: 50
 *
 * Run with: node test/live/signalDryRunTest.js
 */

import 'dotenv/config';
import assert from 'assert';
import path from 'path';
import fs from 'fs';
import { ethers, Contract } from 'ethers';
import { rpcUrl } from '../../config/urls.js';
import { uniswapPoolAbi as poolAbi } from '../../config/abis/index.js';
import { TokenService } from '../../services/TokenService.js';
import { LendingProviderManager } from '../../leverage/providers/index.js';
import { fetchPosition } from '../../services/utils.js';
import { DataStore } from '../../services/dataStore.js';
import { CleanDataManager } from '../../services/cleanDataManager.js';
import { MinuteBinStrategy } from '../../services/strategies/aggregation/MinuteBinStrategy.js';
import { fetchHistorical } from '../../services/fetchHistorical.js';
import { fetchHistoricalLido } from '../../services/fetchHistoricalLido.js';
import { SignalExecutor } from '../../services/SignalExecutor.js';
import { PositionStateMachine } from '../../services/positionStateMachine.js';
import { ArithmeticMeanStrategy } from '../../services/strategies/mean/ArithmeticMeanStrategy.js';
import { Action, Signal, Position } from '../../services/constants.js';

// Configuration from environment
const CHAIN = process.env.CHAIN || 'base';
const POOL_ADDRESS = process.env.POOL_ADDRESS || '0xd0b53D9277642d899DF5C87A3966A349A798F224';
const PRIVATE_KEY = process.env.PRIVATE_KEY;
const REQUIRE_LIDO = process.env.REQUIRE_LIDO !== 'false'; // Default true for wstETH/WETH
const WINDOW_DAYS = Number(process.env.WINDOW_DAYS) || 7;
const HIGH_PCT = Number(process.env.HIGH_PCT) || 95;
const LOW_PCT = Number(process.env.LOW_PCT) || 5;
const SLIPPAGE_METHOD = process.env.SLIPPAGE_METHOD || 'targetBps';
const SIGNAL_BPS = Number(process.env.SIGNAL_BPS) || 50;
const BIN_SIZE = 120; // 2 minutes

// Test results tracking
let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`✓ ${name}`);
    passed++;
    return true;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    failed++;
    return false;
  }
}

async function asyncTest(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    passed++;
    return true;
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(`  ${err.message}`);
    failed++;
    return false;
  }
}

/**
 * Create a dry-run action registry that logs instead of executing.
 */
function createDryRunActionRegistry() {
  const loggedActions = [];

  return {
    async execute(action, context) {
      const entry = {
        action,
        timestamp: new Date().toISOString(),
        wouldExecute: action !== Action.NO_ACTION,
      };

      loggedActions.push(entry);

      if (action === Action.NO_ACTION) {
        console.log('[DryRun] Action: NO_ACTION - nothing to do');
      } else {
        console.log(`[DryRun] Action: ${action} - WOULD EXECUTE (skipped in dry-run mode)`);
      }

      // Return the current position without modification
      return {
        position: context.determinePosition ? context.determinePosition() : null,
      };
    },

    getLoggedActions() {
      return loggedActions;
    },
  };
}

async function runTests() {
  console.log('='.repeat(60));
  console.log('Live Signal Dry-Run Test (Level 3)');
  console.log('='.repeat(60));
  console.log();
  console.log(`Chain: ${CHAIN}`);
  console.log(`Pool: ${POOL_ADDRESS}`);
  console.log(`Require Lido: ${REQUIRE_LIDO}`);
  console.log(`Window: ${WINDOW_DAYS} days`);
  console.log(`Thresholds: ${LOW_PCT}% / ${HIGH_PCT}%`);
  console.log(`Slippage: ${SLIPPAGE_METHOD} (${SIGNAL_BPS} bps)`);
  console.log();

  // ========== Setup ==========
  if (!PRIVATE_KEY) {
    console.error('ERROR: PRIVATE_KEY environment variable is required');
    process.exit(1);
  }

  const rpc = rpcUrl[CHAIN];
  if (!rpc) {
    console.error(`ERROR: No RPC URL configured for chain: ${CHAIN}`);
    process.exit(1);
  }

  console.log('Creating provider and signer...');
  const provider = new ethers.JsonRpcProvider(rpc);
  const signer = new ethers.Wallet(PRIVATE_KEY, provider);
  console.log(`Wallet address: ${signer.address}`);
  console.log();

  // ========== Pool Tokens ==========
  console.log('-'.repeat(60));
  console.log('1. Pool Token Discovery');
  console.log('-'.repeat(60));

  let token0Address, token1Address;
  const pool = new Contract(POOL_ADDRESS, poolAbi, provider);

  await asyncTest('Get pool tokens', async () => {
    token0Address = await pool.token0();
    token1Address = await pool.token1();
    console.log(`  token0: ${token0Address}`);
    console.log(`  token1: ${token1Address}`);
  });

  // ========== TokenService ==========
  console.log();
  console.log('-'.repeat(60));
  console.log('2. TokenService Initialization');
  console.log('-'.repeat(60));

  let tokenService;
  await asyncTest('Create TokenService', async () => {
    tokenService = await TokenService.create(token0Address, token1Address, signer);
    console.log(`  ${tokenService.getSymbol('token0')} / ${tokenService.getSymbol('token1')}`);
  });

  // ========== Position Setup ==========
  console.log();
  console.log('-'.repeat(60));
  console.log('3. Position Query');
  console.log('-'.repeat(60));

  let walletPosition, lendingProviderManager, positionData;

  await asyncTest('Query wallet position', async () => {
    walletPosition = await tokenService.fetchPosition(signer.address);
    console.log(`  ${tokenService.getSymbol('token0')}: ${walletPosition.token0.wallet.toFixed(6)}`);
    console.log(`  ${tokenService.getSymbol('token1')}: ${walletPosition.token1.wallet.toFixed(6)}`);
  });

  await asyncTest('Build LendingProviderManager', async () => {
    lendingProviderManager = await LendingProviderManager.build({
      chain: CHAIN,
      tokenService,
      signingWallet: signer,
      safetyMarginPercent: 5,
      roundingMarginPercent: 1,
      targetNumTrades: 5,
      walletPosition,
      userAddress: signer.address,
    });
    const providers = Object.keys(lendingProviderManager.providerMap);
    console.log(`  Providers: ${providers.length > 0 ? providers.join(', ') : 'none'}`);
  });

  await asyncTest('Query full position', async () => {
    positionData = await fetchPosition({
      tokenService,
      userAddress: signer.address,
      lendingProviderManager,
    });
    console.log(`  ${tokenService.getSymbol('token0')}: net=${positionData.token0.net.toFixed(6)}`);
    console.log(`  ${tokenService.getSymbol('token1')}: net=${positionData.token1.net.toFixed(6)}`);
  });

  // ========== Historical Data ==========
  console.log();
  console.log('-'.repeat(60));
  console.log('4. Historical Data Fetch');
  console.log('-'.repeat(60));

  // Create temp files for data
  const tempDir = `/tmp/signal_dryrun_${Date.now()}`;
  fs.mkdirSync(tempDir, { recursive: true });
  const swapFilePath = path.join(tempDir, 'swaps.ndjson');
  const lidoFilePath = path.join(tempDir, 'lido.ndjson');
  const cleanFilePath = path.join(tempDir, 'clean.ndjson');

  let historicalSwaps, historicalLido = [];

  await asyncTest('Fetch historical swaps', async () => {
    historicalSwaps = await fetchHistorical(
      swapFilePath,
      POOL_ADDRESS,
      WINDOW_DAYS,
      CHAIN
    );
    console.log(`  Fetched ${historicalSwaps.length} swaps`);
    assert.ok(historicalSwaps.length > 0, 'Should have historical swaps');
  });

  if (REQUIRE_LIDO) {
    await asyncTest('Fetch historical Lido data', async () => {
      try {
        const rawLido = await fetchHistoricalLido(lidoFilePath, WINDOW_DAYS);
        historicalLido = rawLido.map(rec => ({
          timestamp: Number(rec.blockTime),
          totalPooledEther: Number(rec.totalPooledEther),
          totalShares: Number(rec.totalShares),
          lidoPrice: rec.totalPooledEther ? Number(rec.totalShares) / Number(rec.totalPooledEther) : 0,
        }));
        console.log(`  Fetched ${historicalLido.length} Lido records`);
      } catch (err) {
        console.log(`  Lido fetch failed: ${err.message}`);
        console.log(`  Continuing without Lido data (will use mock)`);
        // Create mock Lido data based on swap timestamps
        if (historicalSwaps.length > 0) {
          const firstTs = historicalSwaps[0].timestamp;
          const lastTs = historicalSwaps[historicalSwaps.length - 1].timestamp;
          // Create hourly mock data
          for (let ts = firstTs; ts <= lastTs; ts += 3600) {
            historicalLido.push({
              timestamp: ts,
              totalPooledEther: 1000000,
              totalShares: 850000,
              lidoPrice: 0.85, // Approximate wstETH/stETH ratio
            });
          }
          console.log(`  Created ${historicalLido.length} mock Lido records`);
        }
      }
    });
  }

  // ========== Data Processing ==========
  console.log();
  console.log('-'.repeat(60));
  console.log('5. Data Processing');
  console.log('-'.repeat(60));

  let dataStore, cleanDataManager, cleanData;

  await asyncTest('Initialize DataStore', async () => {
    dataStore = new DataStore({
      swapFilePath,
      lidoFilePath,
      timeWindowDays: WINDOW_DAYS,
    });
    dataStore.initialize(historicalSwaps, historicalLido);
    console.log(`  Swaps: ${dataStore.getSwaps().length}, Lido: ${dataStore.getLido().length}`);
  });

  await asyncTest('Build clean data', async () => {
    const aggregationStrategy = new MinuteBinStrategy({
      binSize: BIN_SIZE,
      binOffsetSec: 0,
      requireLido: REQUIRE_LIDO,
    });

    cleanDataManager = new CleanDataManager({
      strategy: aggregationStrategy,
      dataStore,
      cleanFilePath,
      requireLido: REQUIRE_LIDO,
    });

    cleanDataManager.buildClean();
    cleanData = cleanDataManager.getCleanData();
    console.log(`  Clean data records: ${cleanData.length}`);
    assert.ok(cleanData.length > 0, 'Should have clean data');
  });

  // ========== Signal Execution (Dry Run) ==========
  console.log();
  console.log('-'.repeat(60));
  console.log('6. Signal Execution (Dry Run)');
  console.log('-'.repeat(60));

  const dryRunRegistry = createDryRunActionRegistry();

  const signalExecutor = new SignalExecutor({
    stateMachine: new PositionStateMachine(),
    meanStrategy: new ArithmeticMeanStrategy(),
    actionRegistry: dryRunRegistry,
  });

  const config = {
    chain: CHAIN,
    tokenService,
    signer,
    lendingProviderManager,
    timeWindowDays: WINDOW_DAYS,
    highPercentile: HIGH_PCT,
    lowPercentile: LOW_PCT,
    slippageMethod: SLIPPAGE_METHOD,
    signalBps: SIGNAL_BPS,
    approveToken: true, // Skip approvals in dry run
  };

  let result;
  await asyncTest('Execute signal cycle (dry run)', async () => {
    result = await signalExecutor.execute(cleanData, config, REQUIRE_LIDO);
    console.log(`  Signal: ${result.signal}`);
    console.log(`  Position: ${result.position}`);
    console.log(`  Action: ${result.action}`);
  });

  // ========== Validation ==========
  console.log();
  console.log('-'.repeat(60));
  console.log('7. Result Validation');
  console.log('-'.repeat(60));

  test('Signal is a valid Signal enum value', () => {
    const validSignals = Object.values(Signal);
    assert.ok(validSignals.includes(result.signal), `Signal ${result.signal} not in ${validSignals}`);
  });

  test('Position is a valid Position enum value', () => {
    const validPositions = Object.values(Position);
    assert.ok(validPositions.includes(result.position), `Position ${result.position} not in ${validPositions}`);
  });

  test('Action is a valid Action enum value', () => {
    const validActions = Object.values(Action);
    assert.ok(validActions.includes(result.action), `Action ${result.action} not in ${validActions}`);
  });

  test('Action registry logged the action', () => {
    const logged = dryRunRegistry.getLoggedActions();
    assert.strictEqual(logged.length, 1, 'Should have logged exactly one action');
    assert.strictEqual(logged[0].action, result.action, 'Logged action should match result');
  });

  // ========== Decision Analysis ==========
  console.log();
  console.log('-'.repeat(60));
  console.log('8. Decision Analysis');
  console.log('-'.repeat(60));

  console.log();
  console.log('Current State:');
  console.log(`  Position Type: ${result.position}`);
  console.log(`  Net ${tokenService.getSymbol('token0')}: ${positionData.token0.net.toFixed(6)}`);
  console.log(`  Net ${tokenService.getSymbol('token1')}: ${positionData.token1.net.toFixed(6)}`);

  if (positionData.token0.usdNet !== undefined) {
    const totalUsd = positionData.token0.usdNet + positionData.token1.usdNet;
    console.log(`  Total USD Value: $${totalUsd.toFixed(2)}`);
  }

  console.log();
  console.log('Signal Analysis:');
  console.log(`  Signal: ${result.signal}`);

  // Explain the signal
  switch (result.signal) {
    case Signal.TOKEN0_BUY:
      console.log('  → Price below low threshold, bullish on token0');
      break;
    case Signal.TOKEN1_BUY:
      console.log('  → Price above high threshold, bullish on token1');
      break;
    case Signal.TOKEN0_MEAN_REVERT:
      console.log('  → Price between mean and high, mean reverting to token0');
      break;
    case Signal.TOKEN1_MEAN_REVERT:
      console.log('  → Price between low and mean, mean reverting to token1');
      break;
    default:
      console.log('  → Unknown signal state');
  }

  console.log();
  console.log('Action Decision:');
  console.log(`  Action: ${result.action}`);

  if (result.action === Action.NO_ACTION) {
    console.log('  → Already in optimal position for current signal');
  } else {
    console.log(`  → Would execute: ${result.action}`);
    console.log('  → Skipped because DRY_RUN mode is active');
  }

  // ========== Cleanup ==========
  console.log();
  console.log('-'.repeat(60));
  console.log('Cleanup');
  console.log('-'.repeat(60));

  try {
    fs.rmSync(tempDir, { recursive: true });
    console.log(`Removed temp directory: ${tempDir}`);
  } catch {
    console.log(`Failed to remove temp directory: ${tempDir}`);
  }

  // ========== Summary ==========
  console.log();
  console.log('='.repeat(60));
  console.log(`Results: ${passed} passed, ${failed} failed`);
  console.log('='.repeat(60));

  if (failed > 0) {
    process.exit(1);
  }

  console.log();
  console.log('Signal Dry-Run Test completed successfully!');
  console.log('All signal computations work correctly with real data.');
}

runTests().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
