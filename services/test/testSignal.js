import { checkPosition } from '../utils.js';
import { PK, RPC } from '../../config/walletConfig.js';
import { chainId } from '../../config/chainIdConfig.js';
import { ethers } from 'ethers';
import { address } from '../../config/addressConfig.js';
import { initializeAaveContracts } from '../../leverage/aave.js';
import { initializeTokenContracts } from '../../config/tokenConfig.js';
import { createAaveLendingProvider } from '../../leverage/providers.js';

async function main() {
  const wstethBaseAddress = '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452';
  const wethBaseAddress = '0x4200000000000000000000000000000000000006';
  const userAddress = PK;
  
  // Create provider and initialize token contracts using helper function
  const provider = new ethers.JsonRpcProvider(RPC, chainId.base);
  
  let tokenContracts;
  try {
    console.log('[Test] Initializing token contracts...');
    tokenContracts = await initializeTokenContracts(wstethBaseAddress, wethBaseAddress, provider);
    
    console.log('[Test] Token contracts initialized successfully');
    console.log(`[Test] - ${tokenContracts.token0Symbol}(${tokenContracts.token0Decimals} decimals): ${tokenContracts.addresses.token0}`);
    console.log(`[Test] - ${tokenContracts.token1Symbol}(${tokenContracts.token1Decimals} decimals): ${tokenContracts.addresses.token1}`);
  } catch (error) {
    console.error('[Test] Failed to initialize token contracts:', error);
    process.exit(1);
  }
  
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
  
  const lendingProvider = createAaveLendingProvider({
    chain: 'base',
    tokenContracts,
    aaveContracts,
  });
  if (!lendingProvider) {
    throw new Error('Aave lending provider unavailable for this test');
  }

  const result = await checkPosition({
    tokenContracts,
    userAddress,
    lendingProvider,
  });
  console.log(result);
}

main();
