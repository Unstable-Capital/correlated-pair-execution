import { ethers, JsonRpcProvider } from 'ethers';
import { parseWalletsFromEnv } from '../../services/wallets.js';
import { rpcUrl } from '../../config/rpcConfig.js';
import { address } from '../../config/addressConfig.js';
import { erc20Abi } from '../../config/rpcConfig.js';

/**
 * Check wallet balances for testing purposes
 *
 * PREREQUISITES:
 * 1. Copy .env.sample to .env and fill in:
 *    - RPC_URL_BASE: Your Base network RPC endpoint
 *    - WALLETS_JSON: Your wallet private keys in JSON array format
 *
 * USAGE:
 *   node aggregator/test/checkBalance.js
 */
async function checkBalance() {
  try {
    console.log('=== Wallet Balance Checker ===\n');

    // Check environment variables
    if (!process.env.RPC_URL_BASE) {
      throw new Error('Missing RPC_URL_BASE environment variable. Please copy .env.sample to .env and configure it.');
    }
    if (!process.env.WALLETS_JSON) {
      throw new Error('Missing WALLETS_JSON environment variable. Please add your wallet to .env file.');
    }

    const chain = 'base';
    const walletIndex = 1; // Using wallet index 1 as requested
    const wallets = parseWalletsFromEnv(walletIndex + 1);
    const userAddress = wallets[walletIndex].pk;

    console.log(`Chain: ${chain}`);
    console.log(`Wallet Address: ${userAddress}\n`);

    // Connect to RPC
    const provider = new JsonRpcProvider(rpcUrl[chain]);

    // Check ETH balance
    const ethBalance = await provider.getBalance(userAddress);
    console.log('Native Token (ETH):');
    console.log(`  Balance: ${ethers.formatEther(ethBalance)} ETH`);
    console.log(`  In Wei: ${ethBalance.toString()}\n`);

    // Define tokens to check
    const tokensToCheck = [
      { name: 'WETH', address: address.base.weth, decimals: 18 },
      { name: 'USDC', address: address.base.usdc, decimals: 6 },
      { name: 'WSTETH', address: address.base.wsteth, decimals: 18 },
      { name: 'CBETH', address: address.base.cbeth, decimals: 18 },
      { name: 'USDT', address: address.base.usdt, decimals: 6 },
    ];

    console.log('ERC20 Token Balances:');

    for (const token of tokensToCheck) {
      try {
        const tokenContract = new ethers.Contract(token.address, erc20Abi, provider);
        const balance = await tokenContract.balanceOf(userAddress);
        const formatted = ethers.formatUnits(balance, token.decimals);

        console.log(`  ${token.name}:`);
        console.log(`    Balance: ${formatted} ${token.name}`);
        console.log(`    In smallest unit: ${balance.toString()}`);
        console.log(`    Address: ${token.address}`);

        if (parseFloat(formatted) > 0) {
          // Suggest test amounts (use 0.1% of balance for safety)
          const testAmount = parseFloat(formatted) * 0.001;
          const testAmountStr = testAmount.toFixed(token.decimals);
          console.log(`    ✅ Suggested test amount: ${testAmountStr} ${token.name}`);
        } else {
          console.log(`    ⚠️  Zero balance - cannot test swaps with this token`);
        }
        console.log('');

      } catch (error) {
        console.log(`  ${token.name}: Error reading balance - ${error.message}\n`);
      }
    }

    console.log('\n=== Balance Check Complete ===');
    console.log('\nRecommendations for testing:');
    console.log('1. For executeSwap test: Use a token you have balance in as fromToken');
    console.log('2. Keep test amounts small (0.1% or less of your balance)');
    console.log('3. Ensure you have enough ETH for gas fees (at least 0.001 ETH recommended)');

  } catch (error) {
    console.error('=== ❌ Balance Check Failed ===');
    console.error('Error:', error.message);
    throw error;
  }
}

// Run the balance checker
checkBalance();
