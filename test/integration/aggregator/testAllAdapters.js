import { executeSwap } from '../../../aggregator/swapUtils.js';
import { buildSigningWallet } from '../../../services/utils.js';
import { address } from '../../../config/addresses.js';
import { ethers } from 'ethers';

/**
 * Test executeSwap with all adapters to show quote comparison and gas accounting
 *
 * USAGE:
 *   cd ./
 *   node test/integration/aggregator/testAllAdapters.js
 */

// ═══════════════════════════════════════════════════════════════════════════
// TEST CONFIGURATION - EDIT THESE VALUES TO CHANGE TEST PARAMETERS
// ═══════════════════════════════════════════════════════════════════════════
const TEST_CONFIG = {
  CHAIN: 'arbitrum',                    // Network to test on
  WALLET_INDEX: 0,                      // Wallet index to use

  // Token pair configuration (easy to change for different pairs)
  FROM_TOKEN: 'weth',                   // Source token key from addresses.js
  TO_TOKEN: 'usdc',                     // Destination token key from addresses.js
  FROM_SYMBOL: 'WETH',                  // Human readable symbol
  TO_SYMBOL: 'USDC',                    // Human readable symbol
  FROM_DECIMALS: 18,                    // Token decimals
  TO_DECIMALS: 6,                       // Token decimals
  FROM_PRICE_USD: 3400,                 // Approximate price (for display only)
  TO_PRICE_USD: 1,                      // Approximate price (for display only)

  // Swap amount configuration
  USE_PERCENTAGE_OF_BALANCE: true,      // Use % of balance instead of fixed amount
  BALANCE_PERCENTAGE: 50,               // Use 50% of balance (conservative, leaves room for fees/slippage)
  FIXED_AMOUNT: '0.000003',             // Fixed amount if not using percentage
};
// ═══════════════════════════════════════════════════════════════════════════

async function main() {
  try {
    console.log('╔════════════════════════════════════════════════════════╗');
    console.log('║   Test executeSwap with All Adapters (Adaptive)       ║');
    console.log('╚════════════════════════════════════════════════════════╝\n');

    const chain = TEST_CONFIG.CHAIN;
    const walletIndex = TEST_CONFIG.WALLET_INDEX;
    const signingWallet = buildSigningWallet(chain, walletIndex);

    console.log(`Network: ${chain}`);
    console.log(`Wallet: ${signingWallet.address}`);
    console.log(`Wallet Index: ${walletIndex}\n`);

    // Get token addresses from config
    const fromTokenAddress = address[chain][TEST_CONFIG.FROM_TOKEN];
    const toTokenAddress = address[chain][TEST_CONFIG.TO_TOKEN];

    if (!fromTokenAddress || !toTokenAddress) {
      throw new Error(`Token addresses not found in config for ${chain}. Please check config/addresses.js`);
    }

    console.log(`Token Pair: ${TEST_CONFIG.FROM_SYMBOL} ⇄ ${TEST_CONFIG.TO_SYMBOL} (auto-direction)`);
    console.log(`From Token: ${fromTokenAddress}`);
    console.log(`To Token: ${toTokenAddress}\n`);

    // Smart direction detection: swap whichever token has more USD value
    // This prevents balance depletion by swapping back and forth
    const tokenAbi = [
      'function balanceOf(address owner) view returns (uint256)',
      'function decimals() view returns (uint8)',
      'function symbol() view returns (string)'
    ];

    const provider = signingWallet.provider;

    // Get balances of both tokens
    const fromContract = new ethers.Contract(fromTokenAddress, tokenAbi, provider);
    const toContract = new ethers.Contract(toTokenAddress, tokenAbi, provider);

    const fromBalance = await fromContract.balanceOf(signingWallet.address);
    const toBalance = await toContract.balanceOf(signingWallet.address);

    console.log(`${TEST_CONFIG.FROM_SYMBOL} Balance: ${ethers.formatUnits(fromBalance, TEST_CONFIG.FROM_DECIMALS)} ${TEST_CONFIG.FROM_SYMBOL}`);
    console.log(`${TEST_CONFIG.TO_SYMBOL} Balance: ${ethers.formatUnits(toBalance, TEST_CONFIG.TO_DECIMALS)} ${TEST_CONFIG.TO_SYMBOL}`);

    // Calculate USD values
    const fromBalanceUsd = Number(ethers.formatUnits(fromBalance, TEST_CONFIG.FROM_DECIMALS)) * TEST_CONFIG.FROM_PRICE_USD;
    const toBalanceUsd = Number(ethers.formatUnits(toBalance, TEST_CONFIG.TO_DECIMALS)) * TEST_CONFIG.TO_PRICE_USD;

    console.log(`${TEST_CONFIG.FROM_SYMBOL} Value: ~$${fromBalanceUsd.toFixed(2)}`);
    console.log(`${TEST_CONFIG.TO_SYMBOL} Value: ~$${toBalanceUsd.toFixed(2)}\n`);

    // Determine swap direction based on which has more value
    let actualFromToken, actualToToken, actualFromSymbol, actualToSymbol, actualFromDecimals, actualToDecimals, actualFromPrice, actualToPrice;
    let swapAmount;

    if (fromBalanceUsd >= toBalanceUsd) {
      // Swap FROM → TO (original direction)
      console.log(`→ Swapping ${TEST_CONFIG.FROM_SYMBOL} → ${TEST_CONFIG.TO_SYMBOL} (${TEST_CONFIG.FROM_SYMBOL} has more value)\n`);
      actualFromToken = fromTokenAddress;
      actualToToken = toTokenAddress;
      actualFromSymbol = TEST_CONFIG.FROM_SYMBOL;
      actualToSymbol = TEST_CONFIG.TO_SYMBOL;
      actualFromDecimals = TEST_CONFIG.FROM_DECIMALS;
      actualToDecimals = TEST_CONFIG.TO_DECIMALS;
      actualFromPrice = TEST_CONFIG.FROM_PRICE_USD;
      actualToPrice = TEST_CONFIG.TO_PRICE_USD;

      if (fromBalance === 0n) {
        throw new Error(`No ${TEST_CONFIG.FROM_SYMBOL} balance in wallet. Please fund the wallet first.`);
      }

      if (TEST_CONFIG.USE_PERCENTAGE_OF_BALANCE) {
        swapAmount = (fromBalance * BigInt(TEST_CONFIG.BALANCE_PERCENTAGE)) / 100n;
        console.log(`Using ${TEST_CONFIG.BALANCE_PERCENTAGE}% of ${TEST_CONFIG.FROM_SYMBOL} balance: ${ethers.formatUnits(swapAmount, actualFromDecimals)} ${actualFromSymbol}`);
      } else {
        swapAmount = ethers.parseUnits(TEST_CONFIG.FIXED_AMOUNT, actualFromDecimals);
        console.log(`Using fixed amount: ${TEST_CONFIG.FIXED_AMOUNT} ${actualFromSymbol}`);
      }
    } else {
      // Swap TO → FROM (reverse direction)
      console.log(`→ Swapping ${TEST_CONFIG.TO_SYMBOL} → ${TEST_CONFIG.FROM_SYMBOL} (${TEST_CONFIG.TO_SYMBOL} has more value)\n`);
      actualFromToken = toTokenAddress;
      actualToToken = fromTokenAddress;
      actualFromSymbol = TEST_CONFIG.TO_SYMBOL;
      actualToSymbol = TEST_CONFIG.FROM_SYMBOL;
      actualFromDecimals = TEST_CONFIG.TO_DECIMALS;
      actualToDecimals = TEST_CONFIG.FROM_DECIMALS;
      actualFromPrice = TEST_CONFIG.TO_PRICE_USD;
      actualToPrice = TEST_CONFIG.FROM_PRICE_USD;

      if (toBalance === 0n) {
        throw new Error(`No ${TEST_CONFIG.TO_SYMBOL} balance in wallet. Please fund the wallet first.`);
      }

      if (TEST_CONFIG.USE_PERCENTAGE_OF_BALANCE) {
        swapAmount = (toBalance * BigInt(TEST_CONFIG.BALANCE_PERCENTAGE)) / 100n;
        console.log(`Using ${TEST_CONFIG.BALANCE_PERCENTAGE}% of ${TEST_CONFIG.TO_SYMBOL} balance: ${ethers.formatUnits(swapAmount, actualFromDecimals)} ${actualFromSymbol}`);
      } else {
        // For reverse direction, use equivalent USD value in the other token
        const equivalentAmount = (parseFloat(TEST_CONFIG.FIXED_AMOUNT) * TEST_CONFIG.FROM_PRICE_USD) / TEST_CONFIG.TO_PRICE_USD;
        swapAmount = ethers.parseUnits(equivalentAmount.toFixed(actualFromDecimals), actualFromDecimals);
        console.log(`Using fixed amount: ${equivalentAmount.toFixed(6)} ${actualFromSymbol} (~$${(equivalentAmount * actualFromPrice).toFixed(2)})`);
      }
    }

    console.log(`Swap Amount: ${swapAmount.toString()} (wei)\n`);

    console.log('--- Fetching quotes from all adapters and executing best quote ---\n');

    const result = await executeSwap(
      chain,
      actualFromToken,
      actualToToken,
      swapAmount.toString(),
      signingWallet,
      null, // null = use all available protocols
      null, // null = use slippage from config file
      false,
      true,
      {
        fromSymbol: actualFromSymbol,
        toSymbol: actualToSymbol,
        fromDecimals: actualFromDecimals,
        toDecimals: actualToDecimals,
        fromPriceUsd: actualFromPrice,
        toPriceUsd: actualToPrice,
        // nativeTokenPriceUsd will be fetched from Chainlink automatically
      }
    );

    console.log(`\n╔════════════════════════════════════════════════════════╗`);
    console.log(`║              ✅ SWAP SUCCESSFUL                        ║`);
    console.log(`╚════════════════════════════════════════════════════════╝`);
    console.log(`\nTx Hash: ${result.txHash}`);
    console.log(`Protocol used: ${result.protocol}`);
    console.log(`Output: ${ethers.formatUnits(result.settledAmount, actualToDecimals)} ${actualToSymbol}`);

    // Chain explorer links
    const explorerUrls = {
      base: 'basescan.org',
      arbitrum: 'arbiscan.io',
      ethereum: 'etherscan.io',
      optimism: 'optimistic.etherscan.io',
      polygon: 'polygonscan.com'
    };

    const explorerUrl = explorerUrls[chain] || 'etherscan.io';
    console.log(`\nView on explorer: https://${explorerUrl}/tx/${result.txHash}\n`);

  } catch (error) {
    console.error('\n╔════════════════════════════════════════════════════════╗');
    console.error('║              ❌ TEST FAILED                            ║');
    console.error('╚════════════════════════════════════════════════════════╝');
    console.error('\nError:', error.message);
    if (error.stack) {
      console.error('\nStack trace:', error.stack);
    }
    process.exit(1);
  }
}

main();
