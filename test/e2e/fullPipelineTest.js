#!/usr/bin/env node

/**
 * Full Pipeline E2E Test
 *
 * Tests the complete signal → position → action flow using the actual production pipeline.
 * Uses REPL commands to control the pipeline:
 *   - signal <SIGNAL>: Force a signal and run cycle
 *   - stop: Exit gracefully
 *
 * Config: Uses fullPipelineTestConfig.csv in the same directory.
 *
 * Test Flow:
 *   1. Check initial position
 *   2. If not NEUTRAL, run unwind cycle with signal TOKEN0_BUY (or TOKEN1_BUY)
 *   3. Run leverage cycle with signal TOKEN1_BUY
 *   4. Verify position is TOKEN1_FULLY_LEVERAGED
 *   5. Run deleverage cycle with signal TOKEN0_BUY
 *   6. Verify position is NEUTRAL
 *
 * Usage:
 *   node test/e2e/fullPipelineTest.js                    # Run with real execution
 *   node test/e2e/fullPipelineTest.js --dry-run          # Dry run mode
 *
 * Environment:
 *   RPC_URL_BASE, WALLETS_JSON, FLASH_LOAN_EXECUTOR_ADDRESS
 */

import { spawn } from 'child_process';
import { ethers } from 'ethers';
import { config } from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import fs from 'fs';

import { TokenService } from '../../services/TokenService.js';
import { LendingProviderManager } from '../../leverage/providers/index.js';
import { fetchPosition } from '../../services/utils.js';
import { PositionStateMachine } from '../../services/positionStateMachine.js';
import { Position, Signal } from '../../services/constants.js';
import { initRateLimiter, wrapProviderSend } from '../../services/rateLimiter.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '../..');
const CONFIG_CSV_PATH = join(__dirname, 'fullPipelineTestConfig.csv');

// Load .env
config({ path: join(PROJECT_ROOT, '.env') });

// Parse args
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');

// Read config from CSV to get chain and token addresses
function readConfigFromCsv() {
  const content = fs.readFileSync(CONFIG_CSV_PATH, 'utf8');
  const lines = content.trim().split('\n');
  const header = lines[0].split(',');
  const values = lines[1].split(',');
  const cfg = {};
  header.forEach((key, i) => { cfg[key.trim()] = values[i].trim(); });
  return cfg;
}

// Colors
const C = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
};

function log(msg, color = 'reset') {
  console.log(`${C[color]}${msg}${C.reset}`);
}

function logSection(title) {
  console.log('\n' + '═'.repeat(60));
  log(` ${title}`, 'cyan');
  console.log('═'.repeat(60));
}

/**
 * Run index.js with REPL commands.
 * Sends a signal command then stops.
 * @param {string} signal - Signal to force (e.g., 'TOKEN1_BUY')
 * @param {string} label - Description for logging
 * @param {Object} env - Additional environment variables
 */
async function runPipelineWithSignal(signal, label, env = {}) {
  return new Promise((resolve, reject) => {
    log(`  Running: ${label}...`, 'dim');

    const child = spawn('node', ['index.js', '--config-csv', CONFIG_CSV_PATH], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let cycleComplete = false;

    child.stdout.on('data', (data) => {
      const text = data.toString();
      stdout += text;

      // Wait for REPL ready, then send signal command
      if (text.includes('[REPL] Interactive terminal ready')) {
        setTimeout(() => {
          child.stdin.write(`signal ${signal}\n`);
        }, 100);
      }

      // Wait for cycle complete, then stop
      if (text.includes('[REPL] Cycle complete') && !cycleComplete) {
        cycleComplete = true;
        setTimeout(() => {
          child.stdin.write('stop\n');
        }, 500);
      }
    });

    child.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    child.on('error', reject);

    child.on('close', (code) => {
      if (code !== 0 && code !== null) {
        console.error(`  Pipeline stderr:\n${stderr}`);
        reject(new Error(`Pipeline exited with code ${code}`));
      } else {
        resolve({ stdout, stderr });
      }
    });

    // Timeout after 5 minutes
    setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error('Pipeline timed out after 5 minutes'));
    }, 5 * 60 * 1000);
  });
}

/**
 * Get current position state.
 */
async function getPositionState(wallet, tokenService, lendingProviderManager) {
  const positionData = await fetchPosition({
    tokenService,
    userAddress: wallet.address,
    lendingProviderManager,
  });

  const stateMachine = new PositionStateMachine();
  const positionState = stateMachine.determinePosition(
    positionData,
    new Set(lendingProviderManager.nonZeroMarketIds)
  );

  return { positionData, positionState };
}

async function main() {
  log('\n╔══════════════════════════════════════════════════════════════╗', 'cyan');
  log('║              Full Pipeline E2E Test                          ║', 'cyan');
  log('║                                                              ║', 'cyan');
  log('║   Uses index.js with REPL commands                          ║', 'cyan');
  log('╚══════════════════════════════════════════════════════════════╝', 'cyan');

  // Read config
  const cfg = readConfigFromCsv();
  const walletIndex = Number(cfg.walletIndex);

  console.log(`\n  ${C.bold}Configuration:${C.reset}`);
  console.log(`  ├─ Mode: ${dryRun ? `${C.green}Dry Run${C.reset}` : `${C.yellow}LIVE EXECUTION${C.reset}`}`);
  console.log(`  ├─ Wallet Index: ${walletIndex}`);
  console.log(`  ├─ Chain: ${cfg.chain}`);
  console.log(`  ├─ Strategy: ${cfg.strategyType}`);
  console.log(`  └─ Config: ${CONFIG_CSV_PATH}`);

  const rpcUrl = process.env.RPC_URL_BASE;
  if (!rpcUrl) {
    log('\nError: RPC_URL_BASE not set', 'red');
    process.exit(1);
  }

  const results = { passed: 0, failed: 0 };

  // Environment for pipeline runs
  const baseEnv = {
    DRY_RUN: dryRun ? 'true' : 'false',
  };

  try {
    // ========== Setup ==========
    logSection('Setup');

    const provider = new ethers.JsonRpcProvider(rpcUrl);
    initRateLimiter({ periodMs: 1000, maxInPeriod: 100 });
    wrapProviderSend(provider, { queueName: 'default' });

    // Load wallet
    const wallets = JSON.parse(process.env.WALLETS_JSON);
    const wallet = new ethers.Wallet(wallets[walletIndex].sk, provider);
    log(`  Wallet: ${wallet.address}`, 'green');

    // Initialize TokenService
    const tokenService = await TokenService.create(cfg.token0, cfg.token1, wallet);
    log(`  Pair: ${tokenService.getSymbol('token0')}/${tokenService.getSymbol('token1')}`, 'dim');

    // Build LendingProviderManager
    const walletPosition = await tokenService.fetchPosition(wallet.address);

    const lendingProviderManager = await LendingProviderManager.build({
      chain: cfg.chain,
      tokenService,
      signingWallet: wallet,
      safetyMarginPercent: Number(cfg.safetyMarginPercent),
      roundingMarginPercent: Number(cfg.roundingMarginPercent),
      targetNumTrades: Number(cfg.targetNumTrades),
      walletPosition,
      userAddress: wallet.address,
    });

    // ========== Check Initial Position ==========
    logSection('Initial Position');

    const { positionState: initialState } = await getPositionState(
      wallet, tokenService, lendingProviderManager
    );
    log(`  Position: ${initialState}`, initialState === Position.NEUTRAL ? 'green' : 'yellow');

    // ========== Step 1: Unwind to NEUTRAL if needed ==========
    if (initialState !== Position.NEUTRAL) {
      logSection('Step 1: Unwind to NEUTRAL');

      // Determine unwind signal
      const unwindSignal = [Position.TOKEN1, Position.TOKEN1_FULLY_LEVERAGED, Position.TOKEN1_SUPPLY].includes(initialState)
        ? Signal.TOKEN0_BUY
        : Signal.TOKEN1_BUY;

      log(`  Running unwind with signal ${unwindSignal}...`, 'yellow');

      await runPipelineWithSignal(unwindSignal, `Unwind (${unwindSignal})`, baseEnv);

      // Verify
      const { positionState: afterUnwind } = await getPositionState(
        wallet, tokenService, lendingProviderManager
      );

      log(`  Position after unwind: ${afterUnwind}`, afterUnwind === Position.NEUTRAL ? 'green' : 'red');
      if (afterUnwind === Position.NEUTRAL) results.passed++;
      else results.failed++;
    } else {
      log('  Already NEUTRAL, skipping unwind', 'dim');
      results.passed++;
    }

    // ========== Step 2: LONG_TOKEN1 ==========
    logSection('Step 2: LONG_TOKEN1');

    log(`  Running with signal ${Signal.TOKEN1_BUY}...`, 'yellow');

    await runPipelineWithSignal(Signal.TOKEN1_BUY, 'LONG_TOKEN1', baseEnv);

    // Verify
    const { positionState: afterLeverage } = await getPositionState(
      wallet, tokenService, lendingProviderManager
    );

    const leverageSuccess = [Position.TOKEN1, Position.TOKEN1_FULLY_LEVERAGED].includes(afterLeverage);
    log(`  Position after leverage: ${afterLeverage}`, leverageSuccess ? 'green' : 'red');
    if (leverageSuccess) results.passed++;
    else results.failed++;

    // ========== Step 3: CLOSE_LONG_TOKEN1 ==========
    logSection('Step 3: CLOSE_LONG_TOKEN1');

    log(`  Running with signal ${Signal.TOKEN0_BUY}...`, 'yellow');

    await runPipelineWithSignal(Signal.TOKEN0_BUY, 'CLOSE_LONG_TOKEN1', baseEnv);

    // Verify
    const { positionState: afterDeleverage } = await getPositionState(
      wallet, tokenService, lendingProviderManager
    );

    const deleverageSuccess = afterDeleverage === Position.NEUTRAL;
    log(`  Position after deleverage: ${afterDeleverage}`, deleverageSuccess ? 'green' : 'red');
    if (deleverageSuccess) results.passed++;
    else results.failed++;

    // ========== Summary ==========
    logSection('Summary');

    console.log(`\n  ${C.bold}Results:${C.reset}`);
    console.log(`  ├─ Passed: ${C.green}${results.passed}${C.reset}`);
    console.log(`  ├─ Failed: ${results.failed > 0 ? C.red : ''}${results.failed}${C.reset}`);
    console.log(`  └─ Total:  ${results.passed + results.failed}`);

    if (results.failed === 0) {
      log('\n✓ All tests passed!', 'green');
    } else {
      log(`\n✗ ${results.failed} test(s) failed`, 'red');
      process.exitCode = 1;
    }

  } catch (error) {
    log(`\nFatal error: ${error.message}`, 'red');
    console.error(error);
    process.exitCode = 1;
  }
}

main().catch(console.error);
