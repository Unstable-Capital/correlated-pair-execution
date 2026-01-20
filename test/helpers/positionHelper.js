/**
 * Position Helper Module
 *
 * Reusable helpers for managing Aave/Morpho positions in tests.
 * Provides cleanup, balance queries, and position initialization.
 */

import { ethers } from 'ethers';
import { flashLoanDeleverage } from '../../leverage/flashLoanLeverage.js';
import { getOptimizedQuote } from '../../leverage/flashLoan/quoteHelper.js';
import { TokenService } from '../../services/TokenService.js';
import { address } from '../../config/addresses.js';

// ABIs
const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
];

const WETH_ABI = [...ERC20_ABI, 'function deposit() payable', 'function withdraw(uint256) external'];

const AAVE_DATA_PROVIDER_ABI = [
  'function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebt, uint256 currentVariableDebt, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 stableBorrowRate, uint256 liquidityRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)',
];

const MORPHO_ABI = [
  'function position(bytes32 id, address user) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)',
  'function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)',
];

// Default addresses (Base mainnet)
const baseAddresses = address.base || {};
const aaveAddresses = baseAddresses.aave || {};

const DEFAULT_CONFIG = {
  chain: 'base',
  tokens: {
    WETH: '0x4200000000000000000000000000000000000006',
    wstETH: '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452',
  },
  tokenMeta: {
    WETH: { decimals: 18, symbol: 'WETH', priceUsd: 3500 },
    wstETH: { decimals: 18, symbol: 'wstETH', priceUsd: 4100 },
  },
  aavePool: aaveAddresses.poolProxy || '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',
  aaveDataProvider: '0x2d8A3C5677189723C4cB8873CfC9C8976FDF38Ac',
  morphoBlue: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb',
  slippageMethod: 'targetBps',
  executionSignalBpsDiff: -500, // Looser execution: accept 500 bps worse than signal
};

/**
 * Create TokenService instance for tests (with contracts from wallet)
 */
export function createTokenService(wallet, config = DEFAULT_CONFIG) {
  return new TokenService({
    token0: { address: config.tokens.wstETH, symbol: 'wstETH', decimals: 18 },
    token1: { address: config.tokens.WETH, symbol: 'WETH', decimals: 18 },
    contracts: {
      token0: new ethers.Contract(config.tokens.wstETH, ERC20_ABI, wallet),
      token1: new ethers.Contract(config.tokens.WETH, WETH_ABI, wallet),
    },
  });
}

/**
 * Calculate mean price for targetBps slippage
 * For WETH→wstETH: output/input ratio = WETH_price/wstETH_price
 */
export function calculateMeanPrice(config = DEFAULT_CONFIG) {
  return config.tokenMeta.WETH.priceUsd / config.tokenMeta.wstETH.priceUsd;
}

/**
 * Create mock LendingProviderManager for production wrapper
 */
export function createMockLendingProviderManager({ walletBalance, collateral, debt, marketId, morphoMarketParams = null, borrowShares = null }, config = DEFAULT_CONFIG) {
  const wstethPriceUsd = config.tokenMeta.wstETH.priceUsd;
  const wethPriceUsd = config.tokenMeta.WETH.priceUsd;

  const walletBalanceNum = Number(ethers.formatEther(walletBalance || 0n));
  const collateralNum = Number(ethers.formatEther(collateral || 0n));
  const debtNum = Number(ethers.formatEther(debt || 0n));

  const manager = {
    totalPosition: {
      token0: {
        usdPrice: wstethPriceUsd.toString(),
        collateral: collateralNum.toString(),
        debt: '0',
        asset: '0',
        net: (walletBalanceNum + collateralNum).toString(),
        usdNet: ((walletBalanceNum + collateralNum) * wstethPriceUsd).toString(),
      },
      token1: {
        usdPrice: wethPriceUsd.toString(),
        collateral: '0',
        debt: debtNum.toString(),
        asset: '0',
        net: (-debtNum).toString(),
        usdNet: (-debtNum * wethPriceUsd).toString(),
      },
    },
    bestMarkets: {
      bestBorrow: {
        token0: { id: marketId, tradingLtv: 0.50, targetLtv: 0.45 },
        token1: { id: marketId, tradingLtv: 0.50, targetLtv: 0.45 },
      },
      bestEarning: {},
    },
    providerMap: {},
    getActiveMarketTradingLtv() {
      return {
        token0: this.bestMarkets.bestBorrow.token1?.tradingLtv || null,
        token1: this.bestMarkets.bestBorrow.token0?.tradingLtv || null,
      };
    },
    getActiveMarketTargetLtv() {
      return {
        token0: this.bestMarkets.bestBorrow.token1?.targetLtv || null,
        token1: this.bestMarkets.bestBorrow.token0?.targetLtv || null,
      };
    },
    readAggregatedPosition(context) {
      return this.totalPosition;
    },
  };

  // Add Morpho market params and position if provided
  if (morphoMarketParams && marketId.startsWith('morpho:')) {
    manager.providerMap[marketId] = {
      marketParams: morphoMarketParams,
      // Include position with borrowShares for deleverage (max repay)
      position: borrowShares ? { borrowShares: borrowShares.toString() } : null,
    };
  }

  return manager;
}

/**
 * Get wallet token balances
 */
export async function getWalletBalances(wallet, config = DEFAULT_CONFIG) {
  const wstethContract = new ethers.Contract(config.tokens.wstETH, ERC20_ABI, wallet);
  const wethContract = new ethers.Contract(config.tokens.WETH, ERC20_ABI, wallet);

  const [wstethBalance, wethBalance, ethBalance] = await Promise.all([
    wstethContract.balanceOf(wallet.address),
    wethContract.balanceOf(wallet.address),
    wallet.provider.getBalance(wallet.address),
  ]);

  return { wstethBalance, wethBalance, ethBalance };
}

/**
 * Get Aave position for user
 */
export async function getAavePosition(provider, userAddress, config = DEFAULT_CONFIG) {
  const dataProvider = new ethers.Contract(config.aaveDataProvider, AAVE_DATA_PROVIDER_ABI, provider);

  const [wstethData, wethData] = await Promise.all([
    dataProvider.getUserReserveData(config.tokens.wstETH, userAddress),
    dataProvider.getUserReserveData(config.tokens.WETH, userAddress),
  ]);

  return {
    collateral: wstethData[0], // currentATokenBalance
    debt: wethData[2],         // currentVariableDebt
  };
}

/**
 * Get Morpho position for user
 * Returns collateral, debt (in assets), and borrowShares (raw shares for repayment)
 */
export async function getMorphoPosition(provider, userAddress, marketId, config = DEFAULT_CONFIG) {
  const morpho = new ethers.Contract(config.morphoBlue, MORPHO_ABI, provider);

  try {
    const [position, market] = await Promise.all([
      morpho.position(marketId, userAddress),
      morpho.market(marketId),
    ]);

    // Convert shares to assets
    const collateral = position.collateral;
    const borrowShares = BigInt(position.borrowShares);

    // borrowShares to borrowAssets: borrowAssets = borrowShares * totalBorrowAssets / totalBorrowShares
    let debt = 0n;
    if (borrowShares > 0n && market.totalBorrowShares > 0n) {
      debt = (borrowShares * BigInt(market.totalBorrowAssets)) / BigInt(market.totalBorrowShares);
    }

    return { collateral, debt, borrowShares };
  } catch (error) {
    console.log(`    Failed to get Morpho position: ${error.message}`);
    return { collateral: 0n, debt: 0n, borrowShares: 0n };
  }
}

/**
 * Find Morpho market with sufficient liquidity
 */
export async function findMorphoMarket(requiredLiquidity, config = DEFAULT_CONFIG) {
  console.log('  Finding Morpho market with sufficient liquidity...');

  const morphoMarketsUrl = 'https://blue-api.morpho.org/graphql';
  // Note: wstETH as collateral, WETH as loan asset (borrow WETH against wstETH)
  const query = `{
    markets(where: { chainId_in: [8453], collateralAssetAddress_in: ["${config.tokens.wstETH}"], loanAssetAddress_in: ["${config.tokens.WETH}"] }) {
      items {
        uniqueKey lltv state { supplyAssets borrowAssets }
        loanAsset { address } collateralAsset { address }
        oracle { address } irmAddress
      }
    }
  }`;

  try {
    const response = await fetch(morphoMarketsUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    });
    const data = await response.json();

    // Validate API response structure
    const apiData = data?.data;
    const marketsResult = apiData?.markets;
    const markets = marketsResult?.items;
    if (!markets) {
      console.log('    Morpho API returned unexpected structure');
      return null;
    }

    if (markets.length === 0) {
      console.log('    No Morpho markets found for wstETH/WETH pair');
      return null;
    }

    for (const market of markets) {
      // Validate market state exists
      if (!market.state) {
        console.log(`    Skipping market ${market.uniqueKey?.slice(0, 10)}... - no state data`);
        continue;
      }
      const supply = BigInt(market.state.supplyAssets || '0');
      const borrow = BigInt(market.state.borrowAssets || '0');
      const available = supply - borrow;
      const lltv = Number(market.lltv) / 1e18;

      console.log(`    Market ${market.uniqueKey.slice(0, 20)}...:`);
      console.log(`      LLTV: ${(lltv * 100).toFixed(1)}%`);
      console.log(`      Available: ${ethers.formatEther(available)} WETH`);

      if (available >= requiredLiquidity) {
        console.log(`    ✓ Selected market with ${ethers.formatEther(available)} WETH available`);
        return {
          uniqueKey: market.uniqueKey,
          marketParams: {
            loanToken: market.loanAsset.address,
            collateralToken: market.collateralAsset.address,
            oracle: market.oracle.address,
            irm: market.irmAddress,
            lltv: market.lltv,
          },
          available,
        };
      } else {
        console.log(`      ✗ Insufficient liquidity (need ${ethers.formatEther(requiredLiquidity)} WETH)`);
      }
    }

    return null;
  } catch (error) {
    console.log(`    ✗ Failed to query Morpho markets: ${error.message}`);
    return null;
  }
}

/**
 * Swap tokens using aggregator
 */
export async function swapTokens(wallet, fromToken, toToken, amount, meta, config = DEFAULT_CONFIG) {
  const quote = await getOptimizedQuote({
    chain: config.chain,
    fromToken,
    toToken,
    amount: amount.toString(),
    recipient: wallet.address,
    provider: wallet.provider,
    meta,
  });

  // Approve router
  const tokenContract = new ethers.Contract(fromToken, ERC20_ABI, wallet);
  const approveTx = await tokenContract.approve(quote.best.routerAddress, amount);
  await approveTx.wait();

  // Execute swap - estimate gas with buffer for safety
  const estimatedGas = await wallet.estimateGas({
    to: quote.best.routerAddress,
    data: quote.best.calldata,
  });
  const gasLimit = (estimatedGas * 150n) / 100n; // 50% buffer

  const swapTx = await wallet.sendTransaction({
    to: quote.best.routerAddress,
    data: quote.best.calldata,
    gasLimit,
  });
  await swapTx.wait();

  return quote.best.amountReturned;
}

/**
 * Clean up Aave position (deleverage to close)
 */
export async function cleanupAavePosition(wallet, executorAddress, config = DEFAULT_CONFIG) {
  console.log('\n  [Cleanup] Checking for existing Aave position...');

  const position = await getAavePosition(wallet.provider, wallet.address, config);

  // Skip if no position at all
  if (position.debt === 0n && position.collateral === 0n) {
    console.log('    No existing position - skipping cleanup');
    return null;
  }

  console.log(`    Found position: ${ethers.formatEther(position.collateral)} wstETH / ${ethers.formatEther(position.debt)} WETH debt`);
  console.log('    Deleveraging to close position...');

  const tokenService = createTokenService(wallet, config);
  const lendingProviderManager = createMockLendingProviderManager({
    walletBalance: 0n,
    collateral: position.collateral,
    debt: position.debt,
    marketId: 'aave:base',
  }, config);

  try {
    const result = await flashLoanDeleverage({
      collateralSlot: 'token0',
      tokenService,
      lendingProviderManager,
      signingWallet: wallet,
      chain: config.chain,
      flashLoanExecutorAddress: executorAddress,
      signalPrice: null,
      slippageMethod: config.slippageMethod,
      meanPrice: calculateMeanPrice(config),
      executionSignalBpsDiff: config.executionSignalBpsDiff,
      signal: 'TOKEN0_MEAN_REVERT',
    });

    console.log(`    ✓ Position closed: ${result.txHash.slice(0, 10)}...`);
    return result;
  } catch (error) {
    console.log(`    ✗ Failed to close position: ${error.message}`);
    throw error;
  }
}

/**
 * Clean up Morpho position (deleverage to close)
 */
export async function cleanupMorphoPosition(wallet, executorAddress, morphoMarket, config = DEFAULT_CONFIG) {
  console.log('\n  [Cleanup] Checking for existing Morpho position...');

  if (!morphoMarket) {
    console.log('    No Morpho market specified - skipping');
    return null;
  }

  const position = await getMorphoPosition(wallet.provider, wallet.address, morphoMarket.uniqueKey, config);

  // Skip if no position at all
  if (position.debt === 0n && position.collateral === 0n) {
    console.log('    No existing Morpho position - skipping cleanup');
    return null;
  }

  console.log(`    Found Morpho position: ${ethers.formatEther(position.collateral)} wstETH / ${ethers.formatEther(position.debt)} WETH debt`);
  console.log(`    Borrow shares: ${position.borrowShares.toString()}`);
  console.log('    Deleveraging to close position...');

  const tokenService = createTokenService(wallet, config);
  const lendingProviderManager = createMockLendingProviderManager({
    walletBalance: 0n,
    collateral: position.collateral,
    debt: position.debt,
    marketId: `morpho:${morphoMarket.uniqueKey}`,
    morphoMarketParams: morphoMarket.marketParams,
    borrowShares: position.borrowShares,
  }, config);

  try {
    const result = await flashLoanDeleverage({
      collateralSlot: 'token0',
      tokenService,
      lendingProviderManager,
      signingWallet: wallet,
      chain: config.chain,
      flashLoanExecutorAddress: executorAddress,
      signalPrice: null,
      slippageMethod: config.slippageMethod,
      meanPrice: calculateMeanPrice(config),
      executionSignalBpsDiff: config.executionSignalBpsDiff,
      signal: 'TOKEN0_MEAN_REVERT',
    });

    console.log(`    ✓ Morpho position closed: ${result.txHash.slice(0, 10)}...`);
    return result;
  } catch (error) {
    console.log(`    ✗ Failed to close Morpho position: ${error.message}`);
    throw error;
  }
}

/**
 * Convert wstETH back to WETH
 */
export async function convertWstethToWeth(wallet, config = DEFAULT_CONFIG) {
  console.log('\n  [Cleanup] Converting wstETH to WETH...');

  const wstethContract = new ethers.Contract(config.tokens.wstETH, ERC20_ABI, wallet);
  const wstethBalance = await wstethContract.balanceOf(wallet.address);

  if (wstethBalance === 0n) {
    console.log('    No wstETH to convert');
    return;
  }

  console.log(`    Converting ${ethers.formatEther(wstethBalance)} wstETH to WETH...`);

  await swapTokens(wallet, config.tokens.wstETH, config.tokens.WETH, wstethBalance, {
    fromDecimals: 18,
    fromSymbol: 'wstETH',
    fromPriceUsd: config.tokenMeta.wstETH.priceUsd,
    toDecimals: 18,
    toSymbol: 'WETH',
    toPriceUsd: config.tokenMeta.WETH.priceUsd,
  }, config);

  const newBalance = await new ethers.Contract(config.tokens.WETH, ERC20_ABI, wallet).balanceOf(wallet.address);
  console.log(`    ✓ Now have ${ethers.formatEther(newBalance)} WETH`);
}

/**
 * Full cleanup: close all positions and convert to WETH
 *
 * @param {Object} wallet - Signing wallet
 * @param {string} executorAddress - Flash loan executor address
 * @param {Object} [morphoMarket] - Optional Morpho market to cleanup
 * @param {Object} [config] - Optional config override
 */
export async function runFullCleanup(wallet, executorAddress, morphoMarket = null, config = DEFAULT_CONFIG) {
  console.log('\n' + '─'.repeat(60));
  console.log('  CLEANUP: Consolidating to WETH');
  console.log('─'.repeat(60));

  // Close Aave position first
  await cleanupAavePosition(wallet, executorAddress, config);

  // Close Morpho position if specified
  if (morphoMarket) {
    await cleanupMorphoPosition(wallet, executorAddress, morphoMarket, config);
  }

  // Convert any remaining wstETH to WETH
  await convertWstethToWeth(wallet, config);

  const balances = await getWalletBalances(wallet, config);
  console.log('\n  Final balances:');
  console.log(`    ETH:    ${ethers.formatEther(balances.ethBalance)}`);
  console.log(`    WETH:   ${ethers.formatEther(balances.wethBalance)}`);
  console.log(`    wstETH: ${ethers.formatEther(balances.wstethBalance)}`);

  return balances;
}

/**
 * Initialize test balance by converting WETH to wstETH
 *
 * @param {Object} wallet - Signing wallet
 * @param {bigint} [minWethForGas] - Minimum WETH to keep for gas
 * @param {Object} [config] - Optional config override
 */
export async function initializeTestBalance(wallet, minWethForGas = ethers.parseEther('0.0002'), config = DEFAULT_CONFIG) {
  console.log('\n  [Init] Setting up test balance...');

  const wethContract = new ethers.Contract(config.tokens.WETH, WETH_ABI, wallet);
  const wstethContract = new ethers.Contract(config.tokens.wstETH, ERC20_ABI, wallet);

  const [wethBalance, wstethBalance] = await Promise.all([
    wethContract.balanceOf(wallet.address),
    wstethContract.balanceOf(wallet.address),
  ]);

  console.log(`    Available WETH: ${ethers.formatEther(wethBalance)}`);
  console.log(`    Available wstETH: ${ethers.formatEther(wstethBalance)}`);

  // If we already have wstETH, use it directly
  if (wstethBalance > 0n) {
    console.log(`    ✓ Using existing wstETH balance: ${ethers.formatEther(wstethBalance)}`);
    return wstethBalance;
  }

  // Otherwise, convert WETH to wstETH
  if (wethBalance < minWethForGas) {
    throw new Error(`Insufficient funds: ${ethers.formatEther(wethBalance)} WETH, ${ethers.formatEther(wstethBalance)} wstETH`);
  }

  // Calculate test amount (keep reserve for gas and multiple tests)
  const testAmount = (wethBalance - minWethForGas) / 2n;

  if (testAmount <= 0n) {
    throw new Error('Not enough WETH for testing after reserving for gas');
  }

  console.log(`    Converting ${ethers.formatEther(testAmount)} WETH to wstETH for testing...`);

  await swapTokens(wallet, config.tokens.WETH, config.tokens.wstETH, testAmount, {
    fromDecimals: 18,
    fromSymbol: 'WETH',
    fromPriceUsd: config.tokenMeta.WETH.priceUsd,
    toDecimals: 18,
    toSymbol: 'wstETH',
    toPriceUsd: config.tokenMeta.wstETH.priceUsd,
  }, config);

  const newWstethBalance = await wstethContract.balanceOf(wallet.address);
  console.log(`    ✓ Test balance: ${ethers.formatEther(newWstethBalance)} wstETH`);

  return newWstethBalance;
}

export { ERC20_ABI, WETH_ABI, AAVE_DATA_PROVIDER_ABI, MORPHO_ABI, DEFAULT_CONFIG };
