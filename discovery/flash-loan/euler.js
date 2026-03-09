import { IFlashLoanAdapter } from './IFlashLoanAdapter.js';

// Euler V2 flash loans work via EVC deferred liquidity checks — any token held
// in any Euler vault is flashable for free. However, enumerating all 700+ vaults
// per token via multicall is expensive. TODO: Aggregate vault cash from lending
// raw data in the merge step instead.

export class EulerFlashLoanAdapter extends IFlashLoanAdapter {
  get name() { return 'euler'; }
  get supportedChains() { return ['mainnet']; }

  async fetchLiquidity(chain, tokens, provider) {
    return [];
  }
}
