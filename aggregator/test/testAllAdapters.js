import { executeSwap } from '../swapUtils.js';
import { buildSigningWallet } from '../../services/utils.js';
import { address } from '../../config/addressConfig.js';
import { ethers } from 'ethers';

/**
 * Test executeSwap with all adapters to show quote comparison and gas accounting
 *
 * USAGE:
 *   cd ./
 *   node claude/aggregator/test/testAllAdapters.js
 */

async function main() {
  try {
    console.log('=== Test executeSwap with All Adapters ===\n');

    const chain = 'base';
    const walletIndex = 1;
    const signingWallet = buildSigningWallet(chain, walletIndex);

    console.log(`Wallet: ${signingWallet.address}`);
    console.log(`Network: ${chain}\n`);

    console.log('--- Using ALL protocols: WETH → USDC (compares quotes, selects best, gas accounting via Chainlink) ---\n');

    const result = await executeSwap(
      chain,
      address.base.weth,
      address.base.usdc,
      ethers.parseUnits('0.00003', 18).toString(),
      signingWallet,
      null, // null = use all available protocols
      '0.5',
      false,
      true,
      {
        fromSymbol: 'WETH',
        toSymbol: 'USDC',
        fromDecimals: 18,
        toDecimals: 6,
        fromPriceUsd: 3087,
        toPriceUsd: 1,
        // nativeTokenPriceUsd will be fetched from Chainlink automatically
      }
    );

    console.log(`\n✅ Test Successful!`);
    console.log(`   Tx Hash: ${result.txHash}`);
    console.log(`   Protocol used: ${result.protocol}`);
    console.log(`   Output: ${ethers.formatUnits(result.settledAmount, 6)} USDC`);
    console.log(`\n   View on BaseScan: https://basescan.org/tx/${result.txHash}\n`);

  } catch (error) {
    console.error('\n=== Test Failed ===');
    console.error('Error:', error.message);
    if (error.stack) {
      console.error('\nStack trace:', error.stack);
    }
    process.exit(1);
  }
}

main();
