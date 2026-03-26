#!/usr/bin/env node
/**
 * Revoke all token approvals granted to a FlashLoanExecutor address.
 *
 * Checks and revokes:
 *   1. ERC20 approve(executor, 0) for each token
 *   2. Aave aToken approve(executor, 0) for each reserve token
 *   3. Aave variableDebtToken approveDelegation(executor, 0) for each reserve token
 *   4. Morpho setAuthorization(executor, false)
 *
 * Uses Multicall3 for batched allowance reads (single RPC call), then sends
 * revocation transactions sequentially (same wallet = same nonce chain).
 *
 * Usage:
 *   node scripts/revoke-approvals.js --wallet-index 1 --chain mainnet --executor 0x9b3fdd...
 *   node scripts/revoke-approvals.js --wallet-index 1 --chain mainnet --executor 0x9b3fdd... --dry-run
 */

import 'dotenv/config';
import { parseArgs } from 'node:util';
import { ethers } from 'ethers';
import { rpcUrl } from '../config/urls.js';
import { parseWalletsFromEnv } from '../services/wallets.js';

// ─── CLI ──────────────────────────────────────────────────────

const { values: args } = parseArgs({
  options: {
    'wallet-index': { type: 'string' },
    chain: { type: 'string' },
    executor: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
  },
  strict: true,
});

const walletIndex = parseInt(args['wallet-index'], 10);
const chain = args.chain;
const executorAddress = args.executor;
const dryRun = args['dry-run'];

if (isNaN(walletIndex) || !chain || !executorAddress) {
  console.error('Usage: node scripts/revoke-approvals.js --wallet-index <N> --chain <mainnet|base|arbitrum> --executor <0x...> [--dry-run]');
  process.exit(1);
}

if (!ethers.isAddress(executorAddress)) {
  console.error(`Invalid executor address: ${executorAddress}`);
  process.exit(1);
}

const rpc = rpcUrl[chain];
if (!rpc) {
  console.error(`No RPC URL configured for chain: ${chain} (set RPC_URL_${chain.toUpperCase()})`);
  process.exit(1);
}

// ─── Constants ────────────────────────────────────────────────

const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MORPHO_BLUE = '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb';

const AAVE_ADDRESSES_PROVIDERS = {
  mainnet: '0x2f39d218133AFaB8F2B819B1066c7E434Ad94E9e',
  base: '0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D',
  arbitrum: '0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb',
};

// Tokens to check approvals for, per chain
const TOKENS = {
  mainnet: [
    ['WETH',   '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'],
    ['wstETH', '0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0'],
    ['USDC',   '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'],
    ['USDT',   '0xdAC17F958D2ee523a2206206994597C13D831ec7'],
    ['WBTC',   '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599'],
    ['LBTC',   '0x8236a87084f8B84306f72007F36F2618A5634494'],
    ['rETH',   '0xae78736Cd615f374D3085123A210448E74Fc6393'],
    ['rsETH',  '0xA1290d69c65A6Fe4DF752f95823fae25cB99e5A7'],
    ['sUSDe',  '0x9D39A5DE30e57443BfF2A8307A4256c8797A3497'],
    ['cbETH',  '0xBe9895146f7AF43049ca1c1AE358B0541Ea49704'],
    ['cbBTC',  '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf'],
  ],
  base: [
    ['WETH',   '0x4200000000000000000000000000000000000006'],
    ['wstETH', '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452'],
    ['cbETH',  '0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22'],
    ['USDC',   '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'],
    ['cbBTC',  '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf'],
  ],
  arbitrum: [
    ['WETH',   '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1'],
    ['wstETH', '0x5979D7b546E38E414F7E9822514be443A4800529'],
    ['USDC',   '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'],
  ],
};

// ─── ABIs ─────────────────────────────────────────────────────

const ERC20_ABI = [
  'function approve(address, uint256) returns (bool)',
  'function allowance(address, address) view returns (uint256)',
];

const AAVE_AP_ABI = [
  'function getPoolDataProvider() view returns (address)',
];

const AAVE_DP_ABI = [
  'function getReserveTokensAddresses(address) view returns (address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress)',
];

const DEBT_TOKEN_ABI = [
  'function borrowAllowance(address, address) view returns (uint256)',
  'function approveDelegation(address, uint256)',
];

const MORPHO_ABI = [
  'function isAuthorized(address, address) view returns (bool)',
  'function setAuthorization(address, bool)',
];

const MC3_ABI = [
  'function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) view returns (tuple(bool success, bytes returnData)[])',
];

const erc20Iface = new ethers.Interface(ERC20_ABI);
const aaveApIface = new ethers.Interface(AAVE_AP_ABI);
const aaveDpIface = new ethers.Interface(AAVE_DP_ABI);
const debtTokenIface = new ethers.Interface(DEBT_TOKEN_ABI);
const morphoIface = new ethers.Interface(MORPHO_ABI);
const mc3Iface = new ethers.Interface(MC3_ABI);

// ─── Main ─────────────────────────────────────────────────────

async function main() {
  const wallets = parseWalletsFromEnv();
  if (walletIndex >= wallets.length) {
    console.error(`Wallet index ${walletIndex} out of range (${wallets.length} wallets available)`);
    process.exit(1);
  }

  const { sk, pk: walletAddress } = wallets[walletIndex];
  const provider = new ethers.JsonRpcProvider(rpc);
  const signer = new ethers.Wallet(sk, provider);
  const tokens = TOKENS[chain] || [];

  if (tokens.length === 0) {
    console.error(`No token list configured for chain: ${chain}`);
    process.exit(1);
  }

  console.log(`\nRevoke Approvals — ${new Date().toISOString()}`);
  console.log(`  Chain:    ${chain}`);
  console.log(`  Wallet:   ${walletIndex} (${walletAddress})`);
  console.log(`  Executor: ${executorAddress}`);
  console.log(`  Mode:     ${dryRun ? 'DRY RUN' : 'LIVE'}\n`);

  // ── Step 1: Resolve Aave DataProvider and aToken/debtToken addresses ──

  const aaveAP = AAVE_ADDRESSES_PROVIDERS[chain];
  let aaveDP = null;

  // Map: underlying token address (lowercase) -> { aToken, variableDebtToken }
  const aaveReserveTokens = new Map();

  if (aaveAP) {
    // Resolve DataProvider
    const apContract = new ethers.Contract(aaveAP, AAVE_AP_ABI, provider);
    try {
      aaveDP = await apContract.getPoolDataProvider();
      console.log(`  Aave DataProvider: ${aaveDP}`);
    } catch (err) {
      console.warn(`  Aave AddressesProvider call failed: ${err.message}`);
    }

    // Batch-fetch aToken and variableDebtToken addresses for all tokens
    if (aaveDP) {
      const reserveCalls = tokens.map(([, addr]) => ({
        target: aaveDP,
        allowFailure: true,
        callData: aaveDpIface.encodeFunctionData('getReserveTokensAddresses', [addr]),
      }));

      const mc3 = new ethers.Contract(MULTICALL3, MC3_ABI, provider);
      const reserveResults = await mc3.aggregate3(reserveCalls);

      for (let i = 0; i < tokens.length; i++) {
        const [symbol, addr] = tokens[i];
        const { success, returnData } = reserveResults[i];
        if (!success) continue;
        try {
          const decoded = aaveDpIface.decodeFunctionResult('getReserveTokensAddresses', returnData);
          const aTokenAddress = decoded.aTokenAddress;
          const variableDebtTokenAddress = decoded.variableDebtTokenAddress;
          // Skip zero addresses (token not listed on Aave)
          if (aTokenAddress !== ethers.ZeroAddress) {
            aaveReserveTokens.set(addr.toLowerCase(), {
              symbol,
              aToken: aTokenAddress,
              variableDebtToken: variableDebtTokenAddress,
            });
          }
        } catch { /* decode failure — token not listed on Aave */ }
      }

      console.log(`  Aave reserves found: ${aaveReserveTokens.size} of ${tokens.length} tokens\n`);
    }
  } else {
    console.log(`  Aave: not configured for ${chain}\n`);
  }

  // ── Step 2: Batch-read all allowances via Multicall3 ──

  const mc3 = new ethers.Contract(MULTICALL3, MC3_ABI, provider);
  const readCalls = [];
  const readMeta = [];

  // ERC20 allowances
  for (const [symbol, addr] of tokens) {
    readCalls.push({
      target: addr,
      allowFailure: true,
      callData: erc20Iface.encodeFunctionData('allowance', [walletAddress, executorAddress]),
    });
    readMeta.push({ type: 'erc20', symbol, addr });
  }

  // Aave aToken allowances + variableDebtToken borrowAllowances
  for (const [underlying, { symbol, aToken, variableDebtToken }] of aaveReserveTokens) {
    // aToken allowance (standard ERC20 approve)
    readCalls.push({
      target: aToken,
      allowFailure: true,
      callData: erc20Iface.encodeFunctionData('allowance', [walletAddress, executorAddress]),
    });
    readMeta.push({ type: 'aToken', symbol, addr: aToken, underlying });

    // variableDebtToken borrowAllowance
    readCalls.push({
      target: variableDebtToken,
      allowFailure: true,
      callData: debtTokenIface.encodeFunctionData('borrowAllowance', [walletAddress, executorAddress]),
    });
    readMeta.push({ type: 'debtToken', symbol, addr: variableDebtToken, underlying });
  }

  // Morpho isAuthorized
  readCalls.push({
    target: MORPHO_BLUE,
    allowFailure: true,
    callData: morphoIface.encodeFunctionData('isAuthorized', [walletAddress, executorAddress]),
  });
  readMeta.push({ type: 'morpho' });

  console.log(`  Reading ${readCalls.length} allowances via Multicall3...`);
  const readResults = await mc3.aggregate3(readCalls);

  // ── Step 3: Determine what needs revoking ──

  const revocations = [];

  for (let i = 0; i < readResults.length; i++) {
    const { success, returnData } = readResults[i];
    const meta = readMeta[i];

    if (!success) continue;

    try {
      if (meta.type === 'erc20') {
        const allowance = erc20Iface.decodeFunctionResult('allowance', returnData)[0];
        if (allowance > 0n) {
          revocations.push({
            label: `ERC20 ${meta.symbol} approve(executor, 0)`,
            target: meta.addr,
            data: erc20Iface.encodeFunctionData('approve', [executorAddress, 0]),
          });
        }
      } else if (meta.type === 'aToken') {
        const allowance = erc20Iface.decodeFunctionResult('allowance', returnData)[0];
        if (allowance > 0n) {
          revocations.push({
            label: `Aave aToken ${meta.symbol} approve(executor, 0)`,
            target: meta.addr,
            data: erc20Iface.encodeFunctionData('approve', [executorAddress, 0]),
          });
        }
      } else if (meta.type === 'debtToken') {
        const borrowAllowance = debtTokenIface.decodeFunctionResult('borrowAllowance', returnData)[0];
        if (borrowAllowance > 0n) {
          revocations.push({
            label: `Aave debtToken ${meta.symbol} approveDelegation(executor, 0)`,
            target: meta.addr,
            data: debtTokenIface.encodeFunctionData('approveDelegation', [executorAddress, 0]),
          });
        }
      } else if (meta.type === 'morpho') {
        const isAuth = morphoIface.decodeFunctionResult('isAuthorized', returnData)[0];
        if (isAuth) {
          revocations.push({
            label: `Morpho setAuthorization(executor, false)`,
            target: MORPHO_BLUE,
            data: morphoIface.encodeFunctionData('setAuthorization', [executorAddress, false]),
          });
        }
      }
    } catch { /* decode failure — skip */ }
  }

  // ── Step 4: Report and execute ──

  if (revocations.length === 0) {
    console.log('\n  No active approvals found for this executor. Nothing to revoke.\n');
    process.exit(0);
  }

  console.log(`\n  Found ${revocations.length} active approval(s) to revoke:\n`);
  for (const r of revocations) {
    console.log(`    - ${r.label}`);
  }
  console.log('');

  if (dryRun) {
    console.log('  --dry-run: skipping transaction execution.\n');
    process.exit(0);
  }

  // Execute revocations sequentially (same wallet = same nonce chain)
  let succeeded = 0;
  let failed = 0;

  for (const r of revocations) {
    try {
      process.stdout.write(`  Revoking: ${r.label} ... `);
      const tx = await signer.sendTransaction({
        to: r.target,
        data: r.data,
      });
      const receipt = await tx.wait();
      console.log(`tx ${receipt.hash} (block ${receipt.blockNumber})`);
      succeeded++;
    } catch (err) {
      console.log(`FAILED: ${err.shortMessage || err.message}`);
      failed++;
    }
  }

  console.log(`\n  Done. ${succeeded} revoked, ${failed} failed.\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});
