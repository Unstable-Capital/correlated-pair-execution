import process from 'process';
import { Command } from 'commander';
import { getQuote, swap } from './aggregatorFunctions.js';
import { parseAmount } from './utils/parseAmount.js';

const program = new Command();
program.name('llamaswap').description('LlamaSwap CLI').version('0.1.0');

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
    const extra = {
      userAddress: opts.userAddress,
      slippage: opts.slippage
    };
    try {
      const quote = await getQuote({
        protocol: opts.protocol,
        chain: opts.chain,
        from: opts.from,
        to: opts.to,
        amount: opts.amount,
        extra
      });
      console.log(JSON.stringify(quote, null, 2));
    } catch (err) {
      console.error('Error:', err.message || err);
      process.exit(1);
    }
  });

program.command('swap')
  .description('Prepare swap payload and rawTx')
  .requiredOption('-p, --protocol <name>', 'Aggregator name')
  .requiredOption('-c, --chain <chain>', 'Blockchain to use')
  .requiredOption('-f, --from <address>', 'Source token address')
  .requiredOption('-t, --to <address>', 'Destination token address')
  .requiredOption('-a, --amount <amount>', 'Amount in wei (supports scientific, e.g. 1e18)', parseAmount)
  .option('-u, --user-address <address>', 'Wallet address for building the swap transaction')
  .option('-s, --slippage <ratio>', 'Slippage tolerance in percent (e.g. 0.3)', '0.3')
  .action(async (opts) => {
    const extra = {
      userAddress: opts.userAddress,
      slippage: opts.slippage
    };
    try {
      const quote = await getQuote({
        protocol: opts.protocol,
        chain: opts.chain,
        from: opts.from,
        to: opts.to,
        amount: opts.amount,
        extra
      });
      const tx = await swap({
        protocol: opts.protocol,
        chain: opts.chain,
        from: opts.from,
        to: opts.to,
        amount: opts.amount,
        rawQuote: quote.rawQuote || quote,
        extra
      });
      console.log(JSON.stringify(tx, null, 2));
    } catch (err) {
      console.error('Error:', err.message || err);
      process.exit(1);
    }
  });
  
program.parse();
