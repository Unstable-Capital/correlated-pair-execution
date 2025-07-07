import { adapters } from './list.js';


// kyberswap: export async function getQuote(chain, from, to, amount, extra = {})
// odos: export async function getQuote(chain, from, to, amount, extra)
// 
export async function getQuote({ protocol, chain, from, to, amount, extra }) {
  const adapter = adapters.find(a => a.name.toLowerCase() === protocol.toLowerCase());
  if (!adapter) throw new Error(`Unknown protocol: ${protocol}`);
  return adapter.getQuote(chain, from, to, amount, extra || {});
}

// kyberswap: export async function swap({ tokens, fromAmount, fromAddress, from, rawQuote, eip5792 , chain})
// odos: export async function swap({ tokens, fromAmount, rawQuote, eip5792, chain })
// paraswap: export async function swap({ tokens, fromAmount, rawQuote, eip5792 })
export async function doSwap({ protocol, chain, from, to, amount, extra, rawQuote }) {
  const adapter = adapters.find(a => a.name.toLowerCase() === protocol.toLowerCase());
  if (!adapter) throw new Error(`Unknown protocol: ${protocol}`);
  // assemble tokens for swap signature
  const tokens = {
    fromToken: { address: from },
    toToken: { address: to }
  };
  return adapter.swap({ tokens, fromAmount: amount, rawQuote, chain });
}
