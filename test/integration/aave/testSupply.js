import { aaveSupply } from '../../../leverage/aave.js';
import { address } from '../../../config/addresses.js';

// Example usage with your sample data
async function testAaveSupply() {
  try {
    const result = await aaveSupply({
      asset: address.base.wsteth, // WSTETH
      amount: '0.0001', // 0.0001 WSTETH
      assetDecimals: 18,
      approve: true, // Include approval transaction
      referralCode: 0 // Referral code
    });
    
    console.log('Supply transaction successful! Hash:', result);
  } catch (error) {
    console.error('Error supplying to Aave:', error);
  }
}

testAaveSupply();
