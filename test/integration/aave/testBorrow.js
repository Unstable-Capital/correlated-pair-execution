import { aaveBorrow } from '../../../leverage/aave.js';
import { address } from '../../../config/addresses.js';

// Example usage for borrowing from Aave
async function testAaveBorrow() {
  try {
    console.log('=== Testing Aave Borrow Function ===');
    
    const result = await aaveBorrow({
      asset: address.base.weth, // WETH token
      amount: '0.0001', // 0.0001 WETH (18 decimals)
      assetDecimals: 18,
      interestRateMode: 2, // Variable rate (1 = stable, 2 = variable)
      referralCode: 0, // Referral code
      // onBehalfOf: signer.address // Optional: defaults to signer address
    });
    
    console.log('=== Borrow Test Results ===');
    console.log('Borrow transaction successful! Hash:', result);
    
  } catch (error) {
    console.error('=== Borrow Test Failed ===');
    console.error('Error borrowing from Aave:', error);
  }
}

testAaveBorrow();
