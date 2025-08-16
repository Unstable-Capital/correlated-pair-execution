import { aaveWithdraw } from '../../aave.js';
import { address } from '../../../config/addressConfig.js';

// Example usage for withdrawal
async function testAaveWithdraw() {
  try {
    const result = await aaveWithdraw({
      asset: address.base.wsteth, // WSTETH
      amount: '0.0001', // 0.0001 WSTETH
      // to: signer.address // Optional: defaults to signer address
    });
    
    console.log('Withdraw transaction successful! Hash:', result);
  } catch (error) {
    console.error('Error withdrawing from Aave:', error);
  }
}

testAaveWithdraw();
