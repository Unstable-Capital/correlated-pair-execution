import { checkPosition } from '../meanRevertSignal.js';
import { PK, RPC } from '../../config/walletConfig.js';
import { chainId } from '../../config/chainIdConfig.js';
import { ethers } from 'ethers';
import { address } from '../../config/addressConfig.js';
import { initializeAaveContracts } from '../../leverage/aave.js';
import { initializeTokenContracts } from '../../config/tokenConfig.js';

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
    console.log(`[Test] - ${tokenContracts.token1Symbol}(${tokenContracts.token1Decimals} decimals): ${tokenContracts.addresses.token1}`);
    console.log(`[Test] - ${tokenContracts.token2Symbol}(${tokenContracts.token2Decimals} decimals): ${tokenContracts.addresses.token2}`);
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
  
  const result = await checkPosition(tokenContracts, userAddress, aaveContracts);
  console.log(result);
}

main();
