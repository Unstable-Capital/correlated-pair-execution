import { aaveSupply, aaveBorrow, aaveRepay, aaveWithdraw } from '../../aave.js';
import { address } from '../../../config/addressConfig.js';

// Comprehensive test that runs all Aave functions in sequence
async function testAllAaveFunctions() {
  try {
    console.log('=== Starting Comprehensive Aave Test Suite ===\n');
    
    // Step 1: Supply 0.0001 WSTETH
    console.log('--- Step 1: Supply 0.0001 WSTETH ---');
    const supplyResult = await aaveSupply({
      asset: address.base.wsteth,
      amount: '0.0001',
      assetDecimals: 18,
      approve: true,
      referralCode: 0
    });
    console.log('✅ Supply successful! Hash:', supplyResult);
    console.log('Waiting 5 seconds before next step...\n');
    await new Promise(resolve => setTimeout(resolve, 5000));
    
    // Step 2: Borrow 0.00005 WETH
    console.log('--- Step 2: Borrow 0.00005 WETH ---');
    const borrowResult = await aaveBorrow({
      asset: address.base.weth,
      amount: '0.00005',
      assetDecimals: 18,
      interestRateMode: 2, // Variable rate
      referralCode: 0
    });
    console.log('✅ Borrow successful! Hash:', borrowResult);
    console.log('Waiting 5 seconds before next step...\n');
    await new Promise(resolve => setTimeout(resolve, 5000));
    
    // Step 3: Repay 0.00001 WETH (partial repayment)
    console.log('--- Step 3: Repay 0.00001 WETH (Partial) ---');
    const repayPartialResult = await aaveRepay({
      asset: address.base.weth,
      amount: '0.00001',
      assetDecimals: 18,
      interestRateMode: 2 // Variable rate
    });
    console.log('✅ Partial repayment successful! Hash:', repayPartialResult);
    console.log('Waiting 5 seconds before next step...\n');
    await new Promise(resolve => setTimeout(resolve, 5000));
    
    // Step 4: Repay max WETH (full debt)
    console.log('--- Step 4: Repay Max WETH (Full Debt) ---');
    const repayMaxResult = await aaveRepay({
      asset: address.base.weth,
      amount: 'max',
      assetDecimals: 18,
      interestRateMode: 2 // Variable rate
    });
    console.log('✅ Max repayment successful! Hash:', repayMaxResult);
    console.log('Waiting 5 seconds before next step...\n');
    await new Promise(resolve => setTimeout(resolve, 5000));
    
    // Step 5: Withdraw 0.0001 WSTETH (partial withdrawal)
    console.log('--- Step 5: Withdraw 0.0001 WSTETH (Partial) ---');
    const withdrawPartialResult = await aaveWithdraw({
      asset: address.base.wsteth,
      amount: '0.0001',
      assetDecimals: 18
    });
    console.log('✅ Partial withdrawal successful! Hash:', withdrawPartialResult);
    console.log('Waiting 5 seconds before next step...\n');
    await new Promise(resolve => setTimeout(resolve, 5000));
    
    // Step 6: Withdraw max WSTETH (full balance)
    console.log('--- Step 6: Withdraw Max WSTETH (Full Balance) ---');
    const withdrawMaxResult = await aaveWithdraw({
      asset: address.base.wsteth,
      amount: 'max',
      assetDecimals: 18
    });
    console.log('✅ Max withdrawal successful! Hash:', withdrawMaxResult);
    
    console.log('\n=== 🎉 All Aave Tests Completed Successfully! ===');
    console.log('Summary of transactions:');
    console.log('1. Supply: 0.0001 WSTETH');
    console.log('2. Borrow: 0.00005 WETH');
    console.log('3. Repay: 0.00001 WETH (partial)');
    console.log('4. Repay: max WETH (full debt)');
    console.log('5. Withdraw: 0.0001 WSTETH (partial)');
    console.log('6. Withdraw: max WSTETH (full balance)');
    
  } catch (error) {
    console.error('=== ❌ Test Suite Failed ===');
    console.error('Error during test execution:', error);
    throw error;
  }
}

// Run the comprehensive test
testAllAaveFunctions();
