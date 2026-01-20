/**
 * Fork Utilities
 *
 * Utilities for managing Anvil forks in tests.
 */

import { spawn } from 'child_process';
import { ethers } from 'ethers';
import { TEST_CONFIG, getProviderUrl } from './testConfig.js';

/**
 * Start an Anvil fork
 *
 * @param {Object} options
 * @param {string} [options.rpcUrl] - RPC URL to fork from
 * @param {string|number} [options.blockNumber] - Block number to fork at
 * @param {number} [options.port] - Port to run Anvil on
 * @returns {Promise<{process: ChildProcess, provider: Provider, stop: Function}>}
 */
export async function startAnvil(options = {}) {
  const rpcUrl = options.rpcUrl || process.env.BASE_RPC;
  const blockNumber = options.blockNumber || TEST_CONFIG.forkBlockNumber;
  const port = options.port || TEST_CONFIG.anvil.port;

  if (!rpcUrl) {
    throw new Error('BASE_RPC environment variable required for fork tests');
  }

  const args = [
    '--fork-url', rpcUrl,
    '--port', port.toString(),
    '--gas-price', '1000000',  // 0.001 gwei - matches Base mainnet
    '--silent',
  ];

  if (blockNumber && blockNumber !== 'latest') {
    args.push('--fork-block-number', blockNumber.toString());
  }

  console.log(`[Fork] Starting Anvil on port ${port}...`);

  const anvilProcess = spawn('anvil', args, {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // Wait for Anvil to be ready
  await waitForAnvil(port);

  const provider = new ethers.JsonRpcProvider(`http://localhost:${port}`);

  console.log('[Fork] Anvil ready');

  return {
    process: anvilProcess,
    provider,
    stop: () => stopAnvil(anvilProcess),
  };
}

/**
 * Stop an Anvil fork
 */
export function stopAnvil(anvilProcess) {
  if (anvilProcess && !anvilProcess.killed) {
    anvilProcess.kill('SIGTERM');
    console.log('[Fork] Anvil stopped');
  }
}

/**
 * Wait for Anvil to be ready
 */
async function waitForAnvil(port, maxAttempts = 30) {
  const provider = new ethers.JsonRpcProvider(`http://localhost:${port}`);

  for (let i = 0; i < maxAttempts; i++) {
    try {
      await provider.getBlockNumber();
      return;
    } catch {
      await sleep(100);
    }
  }

  throw new Error(`Anvil not ready after ${maxAttempts} attempts`);
}

/**
 * Check if Anvil is already running
 */
export async function isAnvilRunning(port = TEST_CONFIG.anvil.port) {
  try {
    const provider = new ethers.JsonRpcProvider(`http://localhost:${port}`);
    await provider.getBlockNumber();
    return true;
  } catch {
    return false;
  }
}

/**
 * Get or start Anvil
 * Returns existing instance if already running, otherwise starts new one
 */
export async function getOrStartAnvil(options = {}) {
  const port = options.port || TEST_CONFIG.anvil.port;

  if (await isAnvilRunning(port)) {
    console.log('[Fork] Using existing Anvil instance');
    const provider = new ethers.JsonRpcProvider(`http://localhost:${port}`);
    return {
      process: null,
      provider,
      stop: () => {}, // Don't stop if we didn't start it
    };
  }

  return startAnvil(options);
}

/**
 * Impersonate an account (for testing with whale wallets)
 */
export async function impersonateAccount(provider, address) {
  await provider.send('anvil_impersonateAccount', [address]);
  return provider.getSigner(address);
}

/**
 * Stop impersonating an account
 */
export async function stopImpersonating(provider, address) {
  await provider.send('anvil_stopImpersonatingAccount', [address]);
}

/**
 * Set ETH balance for an account
 */
export async function setBalance(provider, address, balanceEth) {
  const balanceHex = ethers.toQuantity(ethers.parseEther(balanceEth.toString()));
  await provider.send('anvil_setBalance', [address, balanceHex]);
}

/**
 * Mine a block
 */
export async function mineBlock(provider) {
  await provider.send('evm_mine', []);
}

/**
 * Take a snapshot (for test isolation)
 *
 * @deprecated Avoid using snapshot/revert with ethers.js due to nonce caching issues.
 * When Anvil reverts state, ethers.js retains the cached nonce, causing "nonce too low" errors.
 * Instead, restart Anvil between test scenarios using startAnvil()/stopAnvil().
 * See CodeStandard.md "Anvil Fork Testing" section for details.
 */
export async function snapshot(provider) {
  console.warn('[Fork] WARNING: snapshot/revert can cause nonce issues with ethers.js - prefer restarting Anvil between tests');
  return provider.send('evm_snapshot', []);
}

/**
 * Revert to a snapshot
 *
 * @deprecated Avoid using snapshot/revert with ethers.js due to nonce caching issues.
 * When Anvil reverts state, ethers.js retains the cached nonce, causing "nonce too low" errors.
 * Instead, restart Anvil between test scenarios using startAnvil()/stopAnvil().
 * See CodeStandard.md "Anvil Fork Testing" section for details.
 */
export async function revert(provider, snapshotId) {
  console.warn('[Fork] WARNING: snapshot/revert can cause nonce issues with ethers.js - prefer restarting Anvil between tests');
  await provider.send('evm_revert', [snapshotId]);
}

/**
 * Create a test wallet with funds
 */
export async function createFundedWallet(provider, ethAmount = '10') {
  const wallet = ethers.Wallet.createRandom().connect(provider);
  await setBalance(provider, wallet.address, ethAmount);
  return wallet;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export default {
  startAnvil,
  stopAnvil,
  isAnvilRunning,
  getOrStartAnvil,
  impersonateAccount,
  stopImpersonating,
  setBalance,
  mineBlock,
  snapshot,
  revert,
  createFundedWallet,
};
