import { ethers } from 'ethers';
import { FLASH_LOAN_ADDRESSES } from '../../leverage/flashLoan/index.js';
import { multicall } from '../../services/multicall.js';
import { IFlashLoanAdapter } from './IFlashLoanAdapter.js';

const ERC20_ABI = ['function balanceOf(address) view returns (uint256)'];

export class MorphoFlashLoanAdapter extends IFlashLoanAdapter {
  get name() { return 'morpho'; }
  get supportedChains() { return Object.keys(FLASH_LOAN_ADDRESSES); }

  async fetchLiquidity(chain, tokens, provider) {
    const morphoAddress = FLASH_LOAN_ADDRESSES[chain]?.morphoBlue;
    if (!morphoAddress) return [];

    // Batch all balanceOf calls via multicall
    const calls = tokens.map(t => ({
      name: `balance_${t.address}`,
      target: t.address,
      abi: ERC20_ABI,
      method: 'balanceOf',
      args: [morphoAddress],
    }));

    const { values } = await multicall(provider, calls, { allowFailure: true });

    return tokens.map(t => {
      const balance = values[`balance_${t.address}`];
      const liquidityWei = balance ?? 0n;
      return {
        provider: 'morpho',
        tokenAddress: t.address,
        tokenSymbol: t.symbol,
        tokenDecimals: t.decimals,
        liquidity: ethers.formatUnits(liquidityWei, t.decimals),
        liquidityWei,
      };
    });
  }
}
