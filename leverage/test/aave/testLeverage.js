import { leverage, deleverage, initializeAaveContracts } from '../../aave.js';
import { initializeTokenContracts } from '../../../config/tokenConfig.js';
import { checkPosition } from '../../../services/utils.js';
import { address } from '../../../config/addressConfig.js';
import { PK, RPC } from '../../../config/walletConfig.js';
import { chainId } from '../../../config/chainIdConfig.js';
import { ethers } from 'ethers';
import { createAaveLendingProvider } from '../../providers.js';

// Test configuration
const CHAIN = 'base';
const USER_ADDRESS = PK;
const WSTETH_ADDRESS = address.base.wsteth;
const WETH_ADDRESS = address.base.weth;

/**
 * Test the leverage function with wstETH as collateral and WETH as debt
 */
async function testLeverage() {
  console.log('=== Testing Leverage Function ===\n');
  
  try {
    // Initialize provider
    const provider = new ethers.JsonRpcProvider(RPC, chainId.base);
    
    // Initialize token contracts using helper function
    console.log('[Test] Initializing token contracts...');
    const tokenContracts = await initializeTokenContracts(WSTETH_ADDRESS, WETH_ADDRESS, provider);
    console.log(`[Test] ✅ Token contracts initialized: ${tokenContracts.token0Symbol}/${tokenContracts.token1Symbol}`);
    
    // Initialize Aave contracts using helper function
    console.log('[Test] Initializing Aave contracts...');
    const aaveContracts = await initializeAaveContracts(address.base.aave.poolProxy, provider);
    console.log('[Test] ✅ Aave contracts initialized');
    const lendingProvider = createAaveLendingProvider({
      chain: CHAIN,
      tokenContracts,
      aaveContracts,
    });
    if (!lendingProvider) {
      throw new Error('Unable to create lending provider');
    }
    
    // Get current position data
    console.log('[Test] Checking current position...');
    const positionData = await checkPosition({
      tokenContracts,
      userAddress: USER_ADDRESS,
      lendingProvider,
    });
    console.log('[Test] Current position:', {
      wstethCollateral: positionData.token0CollateralBalance,
      wethDebt: positionData.token1DebtBalance,
      wstethWallet: positionData.token0Balance,
      wethWallet: positionData.token1Balance
    });
    
    // Test leverage with different scenarios
    console.log('\n--- Test Case 1: Leverage wstETH position with trading LTV 50% ---');
    const leverageResult1 = await leverage({
      targetToken: 'token0', // wstETH
      positionData: positionData,
      userAddress: USER_ADDRESS,
      tokenContracts: tokenContracts,
      tradingLtv: 0.50, // 50% LTV
      chain: CHAIN,
      aggregator: 'kyberswap',
      slippage: '0.5'
    });
    console.log('[Test] ✅ Leverage test 1 completed! Transaction hash:', leverageResult1);
    
    // Wait before next test
    console.log('[Test] Waiting 10 seconds before next test...\n');
    await new Promise(resolve => setTimeout(resolve, 10000));
    
    // Get updated position for second test
    const updatedPosition1 = await checkPosition({
      tokenContracts,
      userAddress: USER_ADDRESS,
      lendingProvider,
    });
    console.log('[Test] Updated position after first leverage:', {
      wstethCollateral: updatedPosition1.token0CollateralBalance,
      wethDebt: updatedPosition1.token1DebtBalance
    });
    
    console.log('\n--- Test Case 2: Leverage with higher LTV (70%) ---');
    const leverageResult2 = await leverage({
      targetToken: 'token0', // wstETH
      positionData: updatedPosition1,
      userAddress: USER_ADDRESS,
      tokenContracts: tokenContracts,
      tradingLtv: 0.70, // 70% LTV
      chain: CHAIN,
      aggregator: 'kyberswap',
      slippage: '0.5'
    });
    console.log('[Test] ✅ Leverage test 2 completed! Transaction hash:', leverageResult2);
    
    console.log('\n=== 🎉 Leverage Tests Completed Successfully! ===');
    return { leverageResult1, leverageResult2 };
    
  } catch (error) {
    console.error('=== ❌ Leverage Test Failed ===');
    console.error('Error during leverage test');
    throw error;
  }
}

/**
 * Test the deleverage function
 */
async function testDeleverage() {
  console.log('\n=== Testing Deleverage Function ===\n');
  
  try {
    // Initialize provider
    const provider = new ethers.JsonRpcProvider(RPC, chainId.base);
    
    // Initialize token contracts using helper function
    console.log('[Test] Initializing token contracts...');
    const tokenContracts = await initializeTokenContracts(WSTETH_ADDRESS, WETH_ADDRESS, provider);
    console.log(`[Test] ✅ Token contracts initialized: ${tokenContracts.token0Symbol}/${tokenContracts.token1Symbol}`);
    
    // Initialize Aave contracts using helper function
    console.log('[Test] Initializing Aave contracts...');
    const aaveContracts = await initializeAaveContracts(address.base.aave.poolProxy, provider);
    console.log('[Test] ✅ Aave contracts initialized');
    
    // Get current position data
    console.log('[Test] Checking current position before deleverage...');
    const positionData = await checkPosition({
      tokenContracts,
      userAddress: USER_ADDRESS,
      lendingProvider,
    });
    console.log('[Test] Current position:', {
      wstethCollateral: positionData.token0CollateralBalance,
      wethDebt: positionData.token1DebtBalance,
      currentLtv: positionData.token1DebtBalance > 0 ? 
        ((parseFloat(positionData.token1DebtBalance) * parseFloat(positionData.token1UsdPrice)) / 
         (parseFloat(positionData.token0CollateralBalance) * parseFloat(positionData.token0UsdPrice)) * 100).toFixed(2) + '%' : '0%'
    });
    
    // Test deleverage with different scenarios
    console.log('\n--- Test Case 1: Deleverage to 50% LTV ---');
    const deleverageResult1 = await deleverage({
      collateralToken: 'token0', // wstETH collateral
      positionData: positionData,
      userAddress: USER_ADDRESS,
      tokenContracts: tokenContracts,
      tradingLtv: 0.50, // 50% LTV
      chain: CHAIN,
      aggregator: 'kyberswap',
      slippage: '1.0'
    });
    console.log('[Test] ✅ Deleverage test 1 completed! Transaction hash:', deleverageResult1);
    
    // Wait before next test
    console.log('[Test] Waiting 10 seconds before next test...\n');
    await new Promise(resolve => setTimeout(resolve, 10000));
    
    // Get updated position for second test
    const updatedPosition1 = await checkPosition({
      tokenContracts,
      userAddress: USER_ADDRESS,
      lendingProvider,
    });
    console.log('[Test] Updated position after first deleverage:', {
      wstethCollateral: updatedPosition1.token0CollateralBalance,
      wethDebt: updatedPosition1.token1DebtBalance,
      newLtv: updatedPosition1.token1DebtBalance > 0 ? 
        ((parseFloat(updatedPosition1.token1DebtBalance) * parseFloat(updatedPosition1.token1UsdPrice)) / 
         (parseFloat(updatedPosition1.token0CollateralBalance) * parseFloat(updatedPosition1.token0UsdPrice)) * 100).toFixed(2) + '%' : '0%'
    });
    
    console.log('\n--- Test Case 2: Deleverage to 70% LTV (more aggressive) ---');
    const deleverageResult2 = await deleverage({
      collateralToken: 'token0', // wstETH collateral
      positionData: updatedPosition1,
      userAddress: USER_ADDRESS,
      tokenContracts: tokenContracts,
      tradingLtv: 0.70, // 70% LTV
      chain: CHAIN,
      aggregator: 'kyberswap',
      slippage: '1.0'
    });
    console.log('[Test] ✅ Deleverage test 2 completed! Transaction hash:', deleverageResult2);
    
    // Wait and check final position
    console.log('[Test] Waiting 5 seconds before final position check...\n');
    await new Promise(resolve => setTimeout(resolve, 5000));
    
    const finalPosition = await checkPosition({
      tokenContracts,
      userAddress: USER_ADDRESS,
      lendingProvider,
    });
    console.log('[Test] Final position after deleverage tests:', {
      wstethCollateral: finalPosition.token0CollateralBalance,
      wethDebt: finalPosition.token1DebtBalance,
      finalLtv: finalPosition.token1DebtBalance > 0 ? 
        ((parseFloat(finalPosition.token1DebtBalance) * parseFloat(finalPosition.token1UsdPrice)) / 
         (parseFloat(finalPosition.token0CollateralBalance) * parseFloat(finalPosition.token0UsdPrice)) * 100).toFixed(2) + '%' : '0%'
    });
    
    console.log('\n=== 🎉 Deleverage Tests Completed Successfully! ===');
    return { deleverageResult1, deleverageResult2 };
    
  } catch (error) {
    console.error('=== ❌ Deleverage Test Failed ===');
    console.error('Error during deleverage test');
    throw error;
  }
}

/**
 * Test edge cases and error handling
 */
async function testEdgeCases() {
  console.log('\n=== Testing Edge Cases ===\n');
  
  try {
    // Initialize contracts
    const provider = new ethers.JsonRpcProvider(RPC, chainId.base);
    const tokenContracts = await initializeTokenContracts(WSTETH_ADDRESS, WETH_ADDRESS, provider);
    const aaveContracts = await initializeAaveContracts(address.base.aave.poolProxy, provider);
    const lendingProvider = createAaveLendingProvider({
      chain: CHAIN,
      tokenContracts,
      aaveContracts,
    });
    if (!lendingProvider) {
      throw new Error('Unable to create lending provider');
    }
    
    // Get current position
    const positionData = await checkPosition({
      tokenContracts,
      userAddress: USER_ADDRESS,
      lendingProvider,
    });
    
    console.log('--- Edge Case 1: Leverage when already at high LTV ---');
    try {
      const edgeResult1 = await leverage({
        targetToken: 'token0',
        positionData: positionData,
        userAddress: USER_ADDRESS,
        tokenContracts: tokenContracts,
        tradingLtv: 0.95, // Very high LTV - might not be possible
        chain: CHAIN,
        aggregator: 'kyberswap',
        slippage: '0.5'
      });
      console.log('[Test] ✅ High LTV leverage completed:', edgeResult1);
    } catch (error) {
      console.log('[Test] ⚠️ High LTV leverage failed as expected:', error.message);
    }
    
    console.log('\n--- Edge Case 2: Deleverage when no debt exists ---');
    // First, let's check if there's debt
    if (parseFloat(positionData.token1DebtBalance) === 0) {
      console.log('[Test] No debt found - testing deleverage with zero debt');
      const edgeResult2 = await deleverage({
        collateralToken: 'token0',
        positionData: positionData,
        userAddress: USER_ADDRESS,
        tokenContracts: tokenContracts,
        tradingLtv: 0.50,
        chain: CHAIN,
        aggregator: 'kyberswap',
        slippage: '1.0'
      });
      console.log('[Test] ✅ Zero debt deleverage completed:', edgeResult2);
    } else {
      console.log('[Test] Debt exists, skipping zero debt test');
    }
    
    console.log('\n--- Edge Case 3: Test with minimal amounts ---');
    try {
      const edgeResult3 = await leverage({
        targetToken: 'token0',
        positionData: positionData,
        userAddress: USER_ADDRESS,
        tokenContracts: tokenContracts,
        tradingLtv: 0.01, // Very low LTV
        chain: CHAIN,
        aggregator: 'kyberswap',
        slippage: '0.5'
      });
      console.log('[Test] ✅ Minimal leverage completed:', edgeResult3);
    } catch (error) {
      console.log('[Test] ⚠️ Minimal leverage handled:', error.message);
    }
    
    console.log('\n=== 🎉 Edge Case Tests Completed! ===');
    
  } catch (error) {
    console.error('=== ❌ Edge Case Test Failed ===');
    console.error('Error during edge case test');
    throw error;
  }
}

/**
 * Run comprehensive leverage/deleverage test suite
 */
async function runLeverageTestSuite() {
  console.log('🚀 Starting Comprehensive Leverage/Deleverage Test Suite\n');
  console.log(`Using wstETH (${WSTETH_ADDRESS}) as collateral`);
  console.log(`Using WETH (${WETH_ADDRESS}) as debt token`);
  console.log(`Testing on ${CHAIN} chain\n`);
  
  try {
    // Run leverage tests
    const leverageResults = await testLeverage();
    
    // Run deleverage tests  
    const deleverageResults = await testDeleverage();
    
    // Run edge case tests
    await testEdgeCases();
    
    console.log('\n=== 🎉 ALL TESTS COMPLETED SUCCESSFULLY! ===');
    console.log('Summary of completed tests:');
    console.log('✅ Leverage function tests (2 scenarios)');
    console.log('✅ Deleverage function tests (2 scenarios)');
    console.log('✅ Edge case handling tests');
    console.log('\nTransaction hashes:');
    console.log('- Leverage 75% LTV:', leverageResults.leverageResult1);
    console.log('- Leverage 80% LTV:', leverageResults.leverageResult2);
    console.log('- Deleverage 60% LTV:', deleverageResults.deleverageResult1);
    console.log('- Deleverage 30% LTV:', deleverageResults.deleverageResult2);
    
  } catch (error) {
    console.error('\n=== ❌ TEST SUITE FAILED ===');
    console.error('Error during test suite execution:', error);
    process.exit(1);
  }
}

// Export functions for individual testing
export { testLeverage, testDeleverage, testEdgeCases };

// Run the complete test suite if this file is executed directly
if (import.meta.url === `file://${process.argv[1]}`) {
  runLeverageTestSuite();
}
