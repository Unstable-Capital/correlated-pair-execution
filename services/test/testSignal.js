import { checkPosition } from '../meanRevertSignal.js';
import { PK, RPC } from '../../config/walletConfig.js';
import { chainId } from '../../config/chainIdConfig.js';
import { ethers } from 'ethers';
import { erc20Abi } from '../../config/rpcConfig.js';
import { address } from '../../config/addressConfig.js';
import { initializeAaveContracts } from '../../leverage/aave.js';

async function main() {
  const wstethBaseAddress = '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452';
  const wethBaseAddress = '0x4200000000000000000000000000000000000006';
  const userAddress = PK;
  
  // Create provider and token contracts
  const provider = new ethers.JsonRpcProvider(RPC, chainId.base);
  const token1Contract = new ethers.Contract(wstethBaseAddress, erc20Abi, provider);
  const token2Contract = new ethers.Contract(wethBaseAddress, erc20Abi, provider);
  
  // Get token metadata (same as in index.js)
  const [token1Decimals, token2Decimals, token1Symbol, token2Symbol] = await Promise.all([
    token1Contract.decimals(),
    token2Contract.decimals(),
    token1Contract.symbol(),
    token2Contract.symbol()
  ]);
  
  const tokenContracts = {
    token1: token1Contract,
    token2: token2Contract,
    token1Symbol,
    token2Symbol,
    token1Decimals: Number(token1Decimals),
    token2Decimals: Number(token2Decimals)
  };
  
  // Initialize Aave contracts (if available for base chain)
  let aaveContracts = null;
  if (address.base?.aave?.poolProxy) {
    try {
      console.log('[Test] Initializing Aave contracts for base...');
      aaveContracts = await initializeAaveContracts(address.base.aave.poolProxy, provider);
      console.log('[Test] Aave contracts initialized successfully');
      console.log(`[Test] - Pool: ${aaveContracts.addresses.poolProxy}`);
      console.log(`[Test] - AddressesProvider: ${aaveContracts.addresses.addressesProvider}`);
      console.log(`[Test] - Oracle: ${aaveContracts.addresses.oracle}`);
      console.log(`[Test] - DataProvider: ${aaveContracts.addresses.dataProvider}`);
    } catch (error) {
      console.error('[Test] Failed to initialize Aave contracts:', error);
      console.log('[Test] Continuing without Aave integration...');
    }
  } else {
    console.log('[Test] Aave not configured for base chain');
  }
  
  const result = await checkPosition(tokenContracts, userAddress, aaveContracts);
  console.log(result);
}

main();
