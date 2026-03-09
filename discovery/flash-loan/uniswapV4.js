import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { IFlashLoanAdapter } from './IFlashLoanAdapter.js';

const ERC20_ABI = ['function balanceOf(address) view returns (uint256)'];

// Uniswap V4 PoolManager — NOT the same address on all chains
const POOL_MANAGER = {
  mainnet: '0x000000000004444c5dc75cB358380D2e3dE08A90',
  base: '0x498581fF718922c3f8e6A244956aF099B2652b2b',
  arbitrum: '0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32',
};

export class UniswapV4FlashLoanAdapter extends IFlashLoanAdapter {
  get name() { return 'uniswap-v4'; }
  get supportedChains() { return Object.keys(POOL_MANAGER); }

  async fetchLiquidity(chain, tokens, provider) {
    const poolManager = POOL_MANAGER[chain];
    if (!poolManager) return [];

    const calls = tokens.map(t => ({
      name: `balance_${t.address}`,
      target: t.address,
      abi: ERC20_ABI,
      method: 'balanceOf',
      args: [poolManager],
    }));

    const { values } = await multicall(provider, calls, { allowFailure: true });

    return tokens.map(t => {
      const balance = values[`balance_${t.address}`];
      const liquidityWei = balance ?? 0n;
      return {
        provider: 'uniswap-v4',
        tokenAddress: t.address,
        tokenSymbol: t.symbol,
        tokenDecimals: t.decimals,
        liquidity: ethers.formatUnits(liquidityWei, t.decimals),
        liquidityWei,
      };
    });
  }
}
