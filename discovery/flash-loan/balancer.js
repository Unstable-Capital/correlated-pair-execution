import { ethers } from 'ethers';
import { FLASH_LOAN_ADDRESSES } from '../../leverage/flashLoan/index.js';
import { multicall } from '../../services/multicall.js';
import { IFlashLoanAdapter } from './IFlashLoanAdapter.js';

const ERC20_ABI = ['function balanceOf(address) view returns (uint256)'];

export class BalancerFlashLoanAdapter extends IFlashLoanAdapter {
  get name() { return 'balancer'; }
  get supportedChains() { return Object.keys(FLASH_LOAN_ADDRESSES); }

  async fetchLiquidity(chain, tokens, provider) {
    const balancerAddress = FLASH_LOAN_ADDRESSES[chain]?.balancerVault;
    if (!balancerAddress) return [];

    const calls = tokens.map(t => ({
      name: `balance_${t.address}`,
      target: t.address,
      abi: ERC20_ABI,
      method: 'balanceOf',
      args: [balancerAddress],
    }));

    const { values } = await multicall(provider, calls, { allowFailure: true });

    return tokens.map(t => {
      const balance = values[`balance_${t.address}`];
      const liquidityWei = balance ?? 0n;
      return {
        provider: 'balancer',
        tokenAddress: t.address,
        tokenSymbol: t.symbol,
        tokenDecimals: t.decimals,
        liquidity: ethers.formatUnits(liquidityWei, t.decimals),
        liquidityWei,
      };
    });
  }
}
