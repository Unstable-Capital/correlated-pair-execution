/**
 * Integration Tests: LidoFetcher
 *
 * Fork tests for Lido staking ratio fetching.
 * Uses Anvil to fork Ethereum mainnet and test actual contract calls.
 *
 * Prerequisites:
 *   1. Install Foundry: curl -L https://foundry.paradigm.xyz | bash && foundryup
 *   2. RPC_URL_MAINNET environment variable set
 *
 * Usage:
 *   node test/integration/services/LidoFetcher.test.js
 */

import { ethers } from 'ethers';
import { execSync, spawn } from 'child_process';

// Anvil configuration
const ANVIL_RPC = 'http://127.0.0.1:8545';
const ANVIL_PORT = 8545;

// ============================================================
// ANVIL MANAGEMENT
// ============================================================

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function startAnvil() {
  // Kill any existing Anvil process
  try {
    execSync('pkill -9 anvil 2>/dev/null || true', { stdio: 'pipe' });
  } catch (e) {
    // Ignore - process might not exist
  }

  await sleep(1000);

  const rpcUrl = process.env.RPC_URL_MAINNET;
  if (!rpcUrl) {
    throw new Error('RPC_URL_MAINNET environment variable required for fork tests');
  }

  // Start new Anvil instance forking mainnet
  const anvil = spawn('anvil', ['--fork-url', rpcUrl, '--port', ANVIL_PORT.toString(), '--silent'], {
    detached: true,
    stdio: 'ignore'
  });
  anvil.unref();

  // Wait for Anvil to be ready with polling (mainnet fork can take longer)
  // Use fetch instead of JsonRpcProvider to avoid excessive retry logging
  const maxAttempts = 60;
  for (let i = 0; i < maxAttempts; i++) {
    await sleep(1000);
    try {
      const response = await fetch(ANVIL_RPC, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'eth_blockNumber', params: [], id: 1 }),
      });
      const data = await response.json();
      if (data.result) {
        const blockNumber = parseInt(data.result, 16);
        const provider = new ethers.JsonRpcProvider(ANVIL_RPC);
        const network = await provider.getNetwork();
        console.log(`  [Anvil] Ready: chain ${network.chainId} at block ${blockNumber}`);
        return provider;
      }
    } catch (e) {
      // Not ready yet - silently continue
    }
  }

  throw new Error('Failed to start Anvil after 60 seconds');
}

function stopAnvil() {
  try {
    execSync('pkill -9 anvil 2>/dev/null || true', { stdio: 'pipe' });
  } catch (e) {
    // Ignore
  }
}

// ============================================================
// TEST CASES
// ============================================================

const LIDO_ABI = [
  'function getTotalPooledEther() view returns (uint256)',
  'function getTotalShares() view returns (uint256)',
  'function getPooledEthByShares(uint256 _sharesAmount) view returns (uint256)',
  'function getSharesByPooledEth(uint256 _ethAmount) view returns (uint256)',
];

// Real Lido address on mainnet (stETH contract) - from environment
const REAL_LIDO_ADDRESS = ethers.getAddress(process.env.LIDO_ADDRESS || '0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84');

const tests = [
  {
    name: 'fetches getTotalPooledEther from Lido contract',
    run: async (provider) => {
      const lido = new ethers.Contract(REAL_LIDO_ADDRESS, LIDO_ABI, provider);

      const pooledEther = await lido.getTotalPooledEther();

      // Should be a large number (billions of wei = millions of ETH staked)
      const pooledEth = Number(ethers.formatEther(pooledEther));

      console.log(`  Total pooled ETH: ${pooledEth.toLocaleString()} ETH`);

      // Lido has millions of ETH staked
      const success = pooledEth > 1_000_000; // At least 1M ETH

      return {
        success,
        details: success ? `${pooledEth.toLocaleString()} ETH pooled` : `Only ${pooledEth} ETH pooled`,
      };
    },
  },
  {
    name: 'fetches getTotalShares from Lido contract',
    run: async (provider) => {
      const lido = new ethers.Contract(REAL_LIDO_ADDRESS, LIDO_ABI, provider);

      const totalShares = await lido.getTotalShares();

      // Should be a large number
      const sharesInEth = Number(ethers.formatEther(totalShares));

      console.log(`  Total shares: ${sharesInEth.toLocaleString()}`);

      // Shares should be in similar magnitude to pooled ETH
      const success = sharesInEth > 1_000_000;

      return {
        success,
        details: success ? `${sharesInEth.toLocaleString()} shares` : `Only ${sharesInEth} shares`,
      };
    },
  },
  {
    name: 'calculates Lido price (shares/pooledEther ratio)',
    run: async (provider) => {
      const lido = new ethers.Contract(REAL_LIDO_ADDRESS, LIDO_ABI, provider);

      const [pooledEther, totalShares] = await Promise.all([
        lido.getTotalPooledEther(),
        lido.getTotalShares(),
      ]);

      const pooledEth = Number(ethers.formatEther(pooledEther));
      const sharesNum = Number(ethers.formatEther(totalShares));

      // Lido price = shares / pooledEther (this is < 1 as stETH accrues value)
      const lidoPrice = sharesNum / pooledEth;

      console.log(`  Lido price: ${lidoPrice.toFixed(6)} (shares per ETH)`);

      // Price should be less than 1 and greater than 0.8 (reasonable range)
      const success = lidoPrice > 0.8 && lidoPrice < 1.0;

      return {
        success,
        details: `price = ${lidoPrice.toFixed(6)}`,
      };
    },
  },
  {
    name: 'getPooledEthByShares returns correct conversion',
    run: async (provider) => {
      const lido = new ethers.Contract(REAL_LIDO_ADDRESS, LIDO_ABI, provider);

      // 1 share should return more than 1 ETH (stETH has appreciated)
      const oneShare = ethers.parseEther('1');
      const ethForOneShare = await lido.getPooledEthByShares(oneShare);

      const ethValue = Number(ethers.formatEther(ethForOneShare));

      console.log(`  1 share = ${ethValue.toFixed(6)} ETH`);

      // 1 stETH share should be worth more than 1 ETH
      const success = ethValue > 1.0 && ethValue < 1.3;

      return {
        success,
        details: `1 share = ${ethValue.toFixed(6)} ETH`,
      };
    },
  },
  {
    name: 'getSharesByPooledEth returns correct conversion',
    run: async (provider) => {
      const lido = new ethers.Contract(REAL_LIDO_ADDRESS, LIDO_ABI, provider);

      // 1 ETH should get less than 1 share (stETH has appreciated)
      const oneEth = ethers.parseEther('1');
      const sharesForOneEth = await lido.getSharesByPooledEth(oneEth);

      const sharesValue = Number(ethers.formatEther(sharesForOneEth));

      console.log(`  1 ETH = ${sharesValue.toFixed(6)} shares`);

      // 1 ETH should buy less than 1 stETH share
      const success = sharesValue > 0.8 && sharesValue < 1.0;

      return {
        success,
        details: `1 ETH = ${sharesValue.toFixed(6)} shares`,
      };
    },
  },
  {
    name: 'conversions are inverse of each other',
    run: async (provider) => {
      const lido = new ethers.Contract(REAL_LIDO_ADDRESS, LIDO_ABI, provider);

      const oneEth = ethers.parseEther('1');

      // Get shares for 1 ETH, then convert back to ETH
      const shares = await lido.getSharesByPooledEth(oneEth);
      const ethBack = await lido.getPooledEthByShares(shares);

      const originalEth = Number(ethers.formatEther(oneEth));
      const convertedBack = Number(ethers.formatEther(ethBack));

      console.log(`  1 ETH → shares → ${convertedBack.toFixed(10)} ETH`);

      // Should be very close to 1 ETH (within rounding)
      const diff = Math.abs(originalEth - convertedBack);
      const success = diff < 0.000001;

      return {
        success,
        details: success ? 'Conversion is reversible' : `Diff: ${diff}`,
      };
    },
  },
];

// ============================================================
// MAIN RUNNER
// ============================================================

async function main() {
  console.log('\n' + '='.repeat(60));
  console.log('  LIDO FETCHER INTEGRATION TEST SUITE');
  console.log('='.repeat(60));

  let provider;
  const results = [];

  try {
    console.log('\n  Starting Anvil fork of Ethereum mainnet...');
    provider = await startAnvil();

    for (let i = 0; i < tests.length; i++) {
      const test = tests[i];

      console.log(`\n${'─'.repeat(60)}`);
      console.log(`  [${i + 1}/${tests.length}] ${test.name}`);
      console.log('─'.repeat(60));

      try {
        const result = await test.run(provider);
        results.push({
          name: test.name,
          success: result.success,
          details: result.details,
        });
        console.log(result.success ? `\n  PASSED: ${result.details}` : `\n  FAILED: ${result.details}`);
      } catch (error) {
        results.push({
          name: test.name,
          success: false,
          details: error.message.slice(0, 100),
        });
        console.log(`\n  FAILED: ${error.message}`);
      }
    }
  } finally {
    stopAnvil();
  }

  // Summary
  console.log('\n' + '='.repeat(60));
  console.log('  TEST SUMMARY');
  console.log('='.repeat(60));

  const passed = results.filter(r => r.success).length;
  const failed = results.filter(r => !r.success).length;

  for (const r of results) {
    const icon = r.success ? 'PASS' : 'FAIL';
    console.log(`  [${icon}] ${r.name}: ${r.details}`);
  }

  console.log(`\n  Total: ${passed} passed, ${failed} failed`);
  console.log('='.repeat(60) + '\n');

  process.exit(failed > 0 ? 1 : 0);
}

main().catch(error => {
  console.error('\nTest failed with error:', error);
  stopAnvil();
  process.exit(1);
});
