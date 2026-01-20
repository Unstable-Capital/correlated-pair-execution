import { aaveWithdraw } from '../../../leverage/aave.js';
import { address } from '../../../config/addresses.js';

// Example usage for withdrawal
async function testAaveWithdraw() {
  try {
    console.log('=== Testing Aave Withdraw Function ===\n');
    
    // Test 1: Partial withdrawal
    console.log('--- Test 1: Partial Withdrawal ---');
    const result1 = await aaveWithdraw({
      asset: address.base.wsteth, // WSTETH
      amount: '0.0001', // 0.0001 WSTETH
      assetDecimals: 18,
      // to: signer.address // Optional: defaults to signer address
    });
    
    console.log('✅ Partial withdrawal successful! Hash:', result1);
    console.log('Waiting 5 seconds before next test...\n');
    await new Promise(resolve => setTimeout(resolve, 5000));
    
    // Test 2: Withdraw everything (max withdrawal)
    console.log('--- Test 2: Withdraw Everything (Max) ---');
    const result2 = await aaveWithdraw({
      asset: address.base.wsteth, // WSTETH
      amount: 'max', // Withdraw entire balance
      assetDecimals: 18,
      // to: signer.address // Optional: defaults to signer address
    });
    
    console.log('✅ Max withdrawal successful! Hash:', result2);
    
    console.log('\n=== 🎉 All Withdraw Tests Completed Successfully! ===');
    console.log('Summary:');
    console.log('1. Partial withdrawal: 0.0001 WSTETH');
    console.log('2. Max withdrawal: Entire remaining balance');
    
  } catch (error) {
    console.error('=== ❌ Withdraw Test Failed ===');
    console.error('Error during withdraw test:', error);
  }
}

testAaveWithdraw();
