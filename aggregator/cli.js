import process from 'process';
import { Command } from 'commander';
import { JsonRpcProvider, Wallet } from 'ethers';
import { getSwapQuote, executeSwap } from './swapUtils.js';
import { parseAmount, parseWalletIndex } from './utils/parse.js';
import { buildSigningWallet } from '../services/utils.js';

const program = new Command();
program.name('llamaswap').description('LlamaSwap CLI').version('0.1.0');

// ====== Sample Usage ======
//
// QUOTE Examples:
// node aggregator/cli.js quote -p kyberswap -c ethereum -f 0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2 -t 0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0 -a 1e18 -u [0xuseraddress] -s 1
// node aggregator/cli.js quote -p paraswap -c base -f 0x4200000000000000000000000000000000000006 -t 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 -a 1e18 -u 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045 -s 0.5
// node aggregator/cli.js quote -p odos -c base -f 0x4200000000000000000000000000000000000006 -t 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 -a 1e18 -u 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045 -s 0.5
//
// SWAP Examples (Tested & Working ✅):
//
// KyberSwap: Swap 0.0002 WETH to wstETH on Base
// node aggregator/cli.js swap -p kyberswap -c base -f 0x4200000000000000000000000000000000000006 -t 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 -a 2e14 -w 1 -s 0.5 --approve-token
//
// ParaSwap: Swap 0.0002 WETH to wstETH on Base
// node aggregator/cli.js swap -p paraswap -c base -f 0x4200000000000000000000000000000000000006 -t 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 -a 2e14 -w 1 -s 0.5 --approve-token
//
// Odos: Swap 0.0002 WETH to wstETH on Base
// node aggregator/cli.js swap -p odos -c base -f 0x4200000000000000000000000000000000000006 -t 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 -a 2e14 -w 1 -s 0.5 --approve-token
//
// Multiple protocols (compares quotes, uses best): Swap 0.0002 WETH to wstETH on Base
// node aggregator/cli.js swap -p odos,paraswap -c base -f 0x4200000000000000000000000000000000000006 -t 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 -a 2e14 -w 1 -s 0.5 --approve-token
//
// All protocols (compares all, uses best): Swap 0.0002 wstETH to WETH on Base
// node aggregator/cli.js swap -c base -f 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 -t 0x4200000000000000000000000000000000000006 -a 2e14 -w 1 -s 0.5 --approve-token
//
// ====== Commands ======

program.command('quote')
  .description('Fetch quote from an aggregator')
  .requiredOption('-p, --protocol <name>', 'Aggregator name')
  .requiredOption('-c, --chain <chain>', 'Blockchain to use')
  .requiredOption('-f, --from <address>', 'Source token address')
  .requiredOption('-t, --to <address>', 'Destination token address')
  .requiredOption('-a, --amount <amount>', 'Amount in wei (supports scientific, e.g. 1e18)', parseAmount)
  .option('-u, --user-address <address>', 'Wallet address for building the swap transaction')
  .option('-s, --slippage <ratio>', 'Slippage tolerance in percent (e.g. 0.3)', '0.3')
  .action(async (opts) => {
    try {
      const quote = await getSwapQuote(
        opts.chain,
        opts.from,
        opts.to,
        opts.amount,
        opts.userAddress,
        opts.protocol,
        opts.slippage
      );
      console.log(JSON.stringify(quote, null, 2));
    } catch (err) {
      console.error('Error:', err.stack || err);
      process.exit(1);
    }
  });

program.command('swap')
  .description('Prepare swap payload and rawTx')
  .option('-p, --protocol <name>', 'Aggregator name (or comma-separated list, or omit for all)')
  .requiredOption('-c, --chain <chain>', 'Blockchain to use')
  .requiredOption('-f, --from <address>', 'Source token address')
  .requiredOption('-t, --to <address>', 'Destination token address')
  .requiredOption('-a, --amount <amount>', 'Amount in wei (supports scientific, e.g. 1e18)', parseAmount)
  .requiredOption('-w, --wallet-index <index>', 'Wallet index from WALLETS_JSON for signing', parseWalletIndex)
  .option('-s, --slippage <ratio>', 'Slippage tolerance in percent (e.g. 0.3)', '0.3')
  .option('-r, --remove-approval', 'Remove existing token approval')
  .option('-k, --approve-token', 'Approve token before swap')
  .action(async (opts) => {
    try {
      const signingWallet = buildSigningWallet(opts.chain, opts.walletIndex);

      // Parse protocol(s) - can be single, comma-separated, or null for all
      let protocols = null;
      if (opts.protocol) {
        protocols = opts.protocol.includes(',')
          ? opts.protocol.split(',').map(p => p.trim())
          : opts.protocol;
      }

      const swapTx = await executeSwap(
        opts.chain,
        opts.from,
        opts.to,
        opts.amount,
        signingWallet,
        protocols,
        opts.slippage,
        opts.removeApproval || false,
        opts.approveToken || false
      );
      console.log(JSON.stringify(swapTx, null, 2));
    } catch (err) {
      console.error('Error:', err.stack || err);
      process.exit(1);
    }
  });
  
program.parse();
