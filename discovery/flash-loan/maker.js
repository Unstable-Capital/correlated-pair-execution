import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { IFlashLoanAdapter } from './IFlashLoanAdapter.js';

// MakerDAO DSS Flash Mint Module — mints DAI (not a loan of existing liquidity)
// Fee (toll) set to 0 by governance. Max mintable = debt ceiling.
const DSS_FLASH = '0x60744434d6339a6B27d73d9Eda62b6F66a0a04FA';
const DAI_ADDRESS = '0x6B175474E89094C44Da98b954EedeAC495271d0F';

const DSS_FLASH_ABI = [
  'function max() view returns (uint256)',
];

export class MakerFlashLoanAdapter extends IFlashLoanAdapter {
  get name() { return 'maker'; }
  get supportedChains() { return ['mainnet']; }

  async fetchLiquidity(chain, tokens, provider) {
    // DSS Flash only supports DAI minting
    const daiToken = tokens.find(t => t.address.toLowerCase() === DAI_ADDRESS.toLowerCase());
    if (!daiToken) return [];

    const calls = [{
      name: 'max',
      target: DSS_FLASH,
      abi: DSS_FLASH_ABI,
      method: 'max',
      args: [],
    }];

    const { values } = await multicall(provider, calls, { allowFailure: true });
    const maxWei = values['max'] ?? 0n;

    return [{
      provider: 'maker',
      tokenAddress: daiToken.address,
      tokenSymbol: daiToken.symbol,
      tokenDecimals: daiToken.decimals,
      liquidity: ethers.formatUnits(maxWei, daiToken.decimals),
      liquidityWei: maxWei,
    }];
  }
}
