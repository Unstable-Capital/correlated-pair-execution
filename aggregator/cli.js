import process from 'process';
import { Command } from 'commander';
import { JsonRpcProvider, Wallet } from 'ethers';
import { getSwapQuote, executeSwap } from './swapUtils.js';
import { parseAmount, parseWalletIndex } from './utils/parse.js';
import { rpcUrl } from '../config/rpcConfig.js';
import { parseWalletsFromEnv } from '../services/wallets.js';

const program = new Command();
program.name('llamaswap').description('LlamaSwap CLI').version('0.1.0');

// sample usage: 
// node aggregator/cli.js quote -p kyberswap -c ethereum -f 0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2 -t 0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0 -a 1e18 -u [0xuseraddress] -s 1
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

function buildSigningWallet(chain, walletIndex) {
  const rpc = rpcUrl[chain];
  if (!rpc) {
    throw new Error(`[Swap] Missing RPC URL for chain ${chain}`);
  }
  const wallets = parseWalletsFromEnv(walletIndex + 1);
  const provider = new JsonRpcProvider(rpc);
  return new Wallet(wallets[walletIndex].sk, provider);
}

program.command('swap')
  .description('Prepare swap payload and rawTx')
  .requiredOption('-p, --protocol <name>', 'Aggregator name')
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
      const swapTx = await executeSwap(
        opts.chain,
        opts.from,
        opts.to,
        opts.amount,
        signingWallet,
        opts.protocol,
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
