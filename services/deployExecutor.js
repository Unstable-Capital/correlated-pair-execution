/**
 * Auto-deploy FlashLoanExecutor if missing for a (chain, walletIndex).
 *
 * Uses the existing Foundry Deploy.s.sol script. Requires `forge` installed.
 * Writes the deployed address to .env and process.env for immediate use.
 *
 * Deduplicates: if multiple pairs share the same (chain, walletIndex),
 * only the first triggers a deploy; others await the same promise.
 */

import { execFileSync, execFile as execFileCb } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';

const execFile = promisify(execFileCb);
import path from 'path';
import { chainId as chainIds } from '../config/chains.js';
import { getFlashLoanExecutorAddress } from '../config/urls.js';
import { writeEnvVar } from './envWriter.js';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
const DEPLOY_SCRIPT = 'leverage/flashLoan/scripts/Deploy.s.sol';

// Chain name → numeric chain ID for broadcast artifact path
const CHAIN_ID_MAP = {
  mainnet: chainIds.ethereum,
  base: chainIds.base,
  arbitrum: chainIds.arbitrum,
};

// Dedup map: `${chain}:${walletIndex}` → Promise<string>
const pendingDeploys = new Map();

/**
 * Check if forge is installed.
 * @throws {Error} if forge is not available
 */
function checkForge() {
  console.log('[DeployExecutor] Checking forge installation...');
  try {
    execFileSync('forge', ['--version'], { stdio: 'pipe' });
    console.log('[DeployExecutor] forge found');
  } catch {
    throw new Error(
      'Foundry (forge) is not installed. Install it: https://getfoundry.sh\n' +
      'Or set the executor address manually in .env: FLASH_LOAN_EXECUTOR_ADDRESS_<CHAIN>_WALLET<INDEX>=0x...'
    );
  }
}

/**
 * Deploy FlashLoanExecutor via forge script.
 *
 * @param {string} chain - 'mainnet', 'base', 'arbitrum'
 * @param {string} privateKey - deployer's private key (hex string with 0x prefix)
 * @param {string} rpcUrl - RPC endpoint
 * @returns {string} deployed contract address
 */
async function deploy(chain, walletIndex, privateKey, rpcUrl) {
  const numericChainId = CHAIN_ID_MAP[chain];
  if (!numericChainId) {
    throw new Error(`Unsupported chain for executor deployment: ${chain}`);
  }

  console.log(`[DeployExecutor] Starting forge script for ${chain} wallet ${walletIndex}...`);

  const forgeArgs = ['script', DEPLOY_SCRIPT, '--rpc-url', rpcUrl, '--broadcast'];
  console.log(`[DeployExecutor] Command: forge ${forgeArgs.join(' ')}`);

  // Run forge script with PRIVATE_KEY as env var (not CLI arg — security)
  // Uses async execFile to avoid blocking the event loop during compilation + broadcast
  try {
    console.warn(`[DeployExecutor] [${new Date().toISOString()}] Launching async forge process...`);
    await execFile('forge', forgeArgs, {
      cwd: PROJECT_ROOT,
      env: { ...process.env, PRIVATE_KEY: privateKey },
      timeout: 120_000, // 2 minutes
    });
  } catch (err) {
    const stderr = err.stderr?.toString() || '';
    const stdout = err.stdout?.toString() || '';
    console.error(`[DeployExecutor] FAILED: ${err.message}`);
    throw new Error(
      `Forge deployment failed on ${chain}:\n` +
      (stderr || stdout || err.message)
    );
  }

  // Parse broadcast artifact for deployed address
  const artifactPath = path.join(
    PROJECT_ROOT, 'broadcast', 'Deploy.s.sol', String(numericChainId), 'run-latest.json'
  );

  if (!fs.existsSync(artifactPath)) {
    throw new Error(
      `Broadcast artifact not found at ${artifactPath}. ` +
      `Check forge output for errors.`
    );
  }

  const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
  const createTx = artifact.transactions?.find(tx => tx.transactionType === 'CREATE');
  if (!createTx?.contractAddress) {
    throw new Error(
      `No CREATE transaction found in broadcast artifact ${artifactPath}. ` +
      `Deployment may have failed.`
    );
  }

  const txHash = createTx.hash || 'unknown';
  console.log(`[DeployExecutor] Deployed at ${createTx.contractAddress} (tx: ${txHash})`);

  return { address: createTx.contractAddress, txHash };
}

/**
 * Ensure a FlashLoanExecutor is deployed for a (chain, walletIndex).
 * If already deployed (address in env), returns immediately.
 * If not, deploys and writes the address to .env.
 *
 * Safe to call concurrently for the same (chain, walletIndex) — deduplicates.
 *
 * @param {string} chain
 * @param {number} walletIndex
 * @param {string} privateKey
 * @param {string} rpcUrl
 * @returns {Promise<string>} executor contract address
 */
export async function ensureExecutorDeployed(chain, walletIndex, privateKey, rpcUrl) {
  // Check if already deployed
  const existing = getFlashLoanExecutorAddress(chain, walletIndex);
  if (existing) return existing;

  // Dedup concurrent calls for the same (chain, walletIndex)
  const dedupKey = `${chain}:${walletIndex}`;
  if (pendingDeploys.has(dedupKey)) {
    return pendingDeploys.get(dedupKey);
  }

  const promise = (async () => {
    checkForge();

    const { address, txHash } = await deploy(chain, walletIndex, privateKey, rpcUrl);

    // Write to .env with history comment
    const envKey = `FLASH_LOAN_EXECUTOR_ADDRESS_${chain.toUpperCase()}_WALLET${walletIndex}`;
    const historyComment = `# [${new Date().toISOString()}] ${chain} wallet${walletIndex} deployed ${address} tx=${txHash}`;
    await writeEnvVar(envKey, address, historyComment);

    return address;
  })();

  pendingDeploys.set(dedupKey, promise);

  try {
    return await promise;
  } finally {
    pendingDeploys.delete(dedupKey);
  }
}
