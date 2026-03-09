import { ethers } from 'ethers';
import { multicall } from '../../services/multicall.js';
import { IFlashLoanAdapter } from './IFlashLoanAdapter.js';

const ERC20_ABI = ['function balanceOf(address) view returns (uint256)'];

const DATA_PROVIDER_ABI = [
  'function getReserveTokensAddresses(address asset) view returns (address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress)',
];

const POOL_ABI = [
  'function ADDRESSES_PROVIDER() view returns (address)',
];

const ADDRESSES_PROVIDER_ABI = [
  'function getPoolDataProvider() view returns (address)',
];

// SparkLend Pool proxy (Aave V3 fork) — governance set FLASHLOAN_PREMIUM_TOTAL to 0
// Tokens are held in spToken contracts (aToken equivalent), not the pool proxy.
const SPARK_POOL = {
  mainnet: '0xC13e21B648A5Ee794902342038FF3aDAB66BE987',
};

export class SparkFlashLoanAdapter extends IFlashLoanAdapter {
  get name() { return 'spark'; }
  get supportedChains() { return Object.keys(SPARK_POOL); }

  async fetchLiquidity(chain, tokens, provider) {
    const poolAddress = SPARK_POOL[chain];
    if (!poolAddress) return [];

    // Resolve DataProvider address
    const pool = new ethers.Contract(poolAddress, POOL_ABI, provider);
    const providerAddr = await pool.ADDRESSES_PROVIDER();
    const addressesProvider = new ethers.Contract(providerAddr, ADDRESSES_PROVIDER_ABI, provider);
    const dataProviderAddr = await addressesProvider.getPoolDataProvider();

    // Step 1: Get spToken (aToken) addresses for all tokens
    const aTokenCalls = tokens.map(t => ({
      name: `atoken_${t.address}`,
      target: dataProviderAddr,
      abi: DATA_PROVIDER_ABI,
      method: 'getReserveTokensAddresses',
      args: [t.address],
    }));

    const { values: aTokenValues } = await multicall(provider, aTokenCalls, { allowFailure: true });

    // Step 2: Check balanceOf at each spToken address
    const balanceCalls = [];
    const tokenSpTokenMap = new Map();
    for (const t of tokens) {
      const result = aTokenValues[`atoken_${t.address}`];
      if (!result) continue;
      const spTokenAddr = result[0] ?? result.aTokenAddress;
      if (!spTokenAddr || spTokenAddr === ethers.ZeroAddress) continue;
      tokenSpTokenMap.set(t.address, spTokenAddr);
      balanceCalls.push({
        name: `balance_${t.address}`,
        target: t.address,
        abi: ERC20_ABI,
        method: 'balanceOf',
        args: [spTokenAddr],
      });
    }

    const { values: balanceValues } = await multicall(provider, balanceCalls, { allowFailure: true });

    return tokens.map(t => {
      const liquidityWei = tokenSpTokenMap.has(t.address)
        ? (balanceValues[`balance_${t.address}`] ?? 0n)
        : 0n;
      return {
        provider: 'spark',
        tokenAddress: t.address,
        tokenSymbol: t.symbol,
        tokenDecimals: t.decimals,
        liquidity: ethers.formatUnits(liquidityWei, t.decimals),
        liquidityWei,
      };
    });
  }
}
