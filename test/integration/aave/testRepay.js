import { aaveRepay } from '../../../leverage/aave.js';
import { address } from '../../../config/addresses.js';

// Example usage for repaying debt to Aave
async function testAaveRepay() {
  try {
    console.log('=== Testing Aave Repay Function ===');

    // Test 1: Repay specific amount
    console.log('\n--- Test 1: Partial Repayment ---');
    const result1 = await aaveRepay({
      asset: address.base.weth, // WETH token
      amount: '0.0001', // Repay 0.0001 WETH
      assetDecimals: 18,
      interestRateMode: 2, // Variable rate
      // onBehalfOf: signer.address // Optional: defaults to signer address
    });
    
    console.log('Partial repayment successful! Hash:', result1);
    
    // Test 2: Repay maximum amount (full debt)
    console.log('\n--- Test 2: Full Debt Repayment ---');
    const result2 = await aaveRepay({
      asset: address.base.weth, // WETH token
      amount: "max", // Repay everything owed
      assetDecimals: 18,
      interestRateMode: 2, // Variable rate
      // onBehalfOf: signer.address // Optional: defaults to signer address
    });
    
    console.log('Full debt repayment successful! Hash:', result2);
    
  } catch (error) {
    console.error('=== Repay Test Failed ===');
    console.error('Error repaying to Aave:', error);
  }
}

testAaveRepay();
