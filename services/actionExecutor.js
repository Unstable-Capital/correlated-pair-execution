import { ethers } from "ethers";
import {
  leverage,
  deleverage,
  Market,
  fixSameTokenCollateralAndDebt,
  fixSingleCollateralBothDebt,
  // Signal-independent wrapper functions
  fixBothCollateralNoDebtToToken0Supply,
  fixBothCollateralNoDebtToToken1Supply,
  fixBothCollateralToken0DebtToToken1,
  fixBothCollateralToken0DebtToToken0Supply,
  fixBothCollateralToken1DebtToToken0,
  fixBothCollateralToken1DebtToToken1Supply,
  fixBothDebtBothCollateralToToken0Debt,
  fixBothDebtBothCollateralToToken1Debt,
} from "../leverage/common.js";
import { flashLoanLeverage, flashLoanDeleverage } from "../leverage/flashLoanLeverage.js";
import { useFlashLoan } from "../leverage/flashLoan/index.js";

/**
 * Execute a trading action and return updated position data
 * @param {Object} params
 * @param {string} params.action - The action to execute (from Action enum)
 * @param {import('../config/tokenPair.js').TokenPair} params.tokenPair - Static token metadata
 * @param {Object} params.signer - Ethers signer
 * @param {Object} params.tokenContracts - Token contracts
 * @param {Object} params.lendingProviderManager - Lending provider manager
 * @param {string} params.chain - Chain name
 * @param {boolean} params.approveToken - Whether to auto-approve tokens
 * @param {number|null} params.signalPrice - Current signal price
 * @param {Function} params.checkPosition - Function to check position
 * @param {Function} params.determinePosition - Function to determine position
 * @param {boolean} params.requireLido - Whether lido is required
 * @param {Object} params.cfg - Full config object (for flash loan settings)
 * @returns {Promise<{position, lastHash}>} Updated position enum and last tx hash
 */
export async function executeAction({
  action,
  tokenPair,
  signer,
  tokenContracts,
  lendingProviderManager,
  chain,
  approveToken,
  signalPrice,
  checkPosition,
  determinePosition,
  requireLido = false,
  cfg = null,
}) {
  let lastHash = '';
  let updatedPosition;

  const Action = {
    // Normal trading actions
    NO_ACTION: 'NO_ACTION',
    TOKEN0_LEVERAGE: 'TOKEN0_LEVERAGE',
    TOKEN1_LEVERAGE: 'TOKEN1_LEVERAGE',
    TOKEN0_DELEVERAGE: 'TOKEN0_DELEVERAGE',
    TOKEN1_DELEVERAGE: 'TOKEN1_DELEVERAGE',
    TOKEN0_SUPPLY: 'TOKEN0_SUPPLY',
    TOKEN1_SUPPLY: 'TOKEN1_SUPPLY',
    TOKEN0_WITHDRAW: 'TOKEN0_WITHDRAW',
    TOKEN1_WITHDRAW: 'TOKEN1_WITHDRAW',
    // Error-correcting actions - signal-independent
    FIX_TOKEN0_COLLATERAL_AND_DEBT: 'FIX_TOKEN0_COLLATERAL_AND_DEBT',
    FIX_TOKEN1_COLLATERAL_AND_DEBT: 'FIX_TOKEN1_COLLATERAL_AND_DEBT',
    FIX_BOTH_DEBT_TOKEN0_COLLATERAL: 'FIX_BOTH_DEBT_TOKEN0_COLLATERAL',
    FIX_BOTH_DEBT_TOKEN1_COLLATERAL: 'FIX_BOTH_DEBT_TOKEN1_COLLATERAL',
    // Error-correcting actions - target encoded in name
    FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN0_SUPPLY: 'FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN0_SUPPLY',
    FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN1_SUPPLY: 'FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN1_SUPPLY',
    FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN1: 'FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN1',
    FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN0_SUPPLY: 'FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN0_SUPPLY',
    FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN0: 'FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN0',
    FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN1_SUPPLY: 'FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN1_SUPPLY',
    FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN0_DEBT: 'FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN0_DEBT',
    FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN1_DEBT: 'FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN1_DEBT',
  };

  let actionDesc;
  switch (action) {
    case Action.TOKEN0_LEVERAGE:
      actionDesc = requireLido ? 'LONG wstETH (leverage token0)' : 'LONG token0 (leverage token0)';
      console.log(`[Action Executor] ${actionDesc}`);

      if (cfg && useFlashLoan(cfg.flashLoan, 'token0') && cfg.flashLoanExecutor) {
        console.log(`[Action Executor] Using flash loan for token0 leverage`);
        await flashLoanLeverage({
          targetSlot: 'token0',
          tokenPair,
          tokenContracts,
          lendingProviderManager,
          signingWallet: signer,
          chain,
          flashLoanExecutorAddress: cfg.flashLoanExecutor.contractAddress,
          signalPrice,
          // Slippage configuration for targetBps mode
          slippageMethod: cfg.slippageMethod,
          meanPrice: cfg.meanPrice,
          executionFloorBps: cfg.executionFloorBps,
          action,
        });
      } else {
        await leverage({
          targetSlot: 'token0',
          tokenPair,
          userAddress: signer.address,
          tokenContracts,
          lendingProviderManager,
          signingWallet: signer,
          chain,
          aggregator: 'kyberswap',
          slippage: '0.5',
          approveToken: approveToken === true,
          signalPrice,
          // Slippage configuration for targetBps mode
          slippageMethod: cfg?.slippageMethod,
          meanPrice: cfg?.meanPrice,
          executionFloorBps: cfg?.executionFloorBps,
          action,
        });
      }

      await checkPosition();
      updatedPosition = determinePosition();

      console.log(`[Action Executor] Position after token0 leverage: ${updatedPosition}`);
      break;

    case Action.TOKEN1_LEVERAGE:
      actionDesc = requireLido ? 'LONG ETH (leverage token1)' : 'LONG token1 (leverage token1)';
      console.log(`[Action Executor] ${actionDesc}`);

      if (cfg && useFlashLoan(cfg.flashLoan, 'token1') && cfg.flashLoanExecutor) {
        console.log(`[Action Executor] Using flash loan for token1 leverage`);
        await flashLoanLeverage({
          targetSlot: 'token1',
          tokenPair,
          tokenContracts,
          lendingProviderManager,
          signingWallet: signer,
          chain,
          flashLoanExecutorAddress: cfg.flashLoanExecutor.contractAddress,
          signalPrice,
          // Slippage configuration for targetBps mode
          slippageMethod: cfg.slippageMethod,
          meanPrice: cfg.meanPrice,
          executionFloorBps: cfg.executionFloorBps,
          action,
        });
      } else {
        await leverage({
          targetSlot: 'token1',
          tokenPair,
          userAddress: signer.address,
          tokenContracts,
          lendingProviderManager,
          signingWallet: signer,
          chain,
          aggregator: 'kyberswap',
          slippage: '0.5',
          approveToken: approveToken === true,
          signalPrice,
          // Slippage configuration for targetBps mode
          slippageMethod: cfg?.slippageMethod,
          meanPrice: cfg?.meanPrice,
          executionFloorBps: cfg?.executionFloorBps,
          action,
        });
      }

      await checkPosition();
      updatedPosition = determinePosition();

      console.log(`[Action Executor] Position after token1 leverage: ${updatedPosition}`);
      break;

    case Action.TOKEN0_DELEVERAGE:
      actionDesc = requireLido ? 'Deleverage token0 (close/reduce wstETH position)' : 'Deleverage token0 (close/reduce token0 position)';
      console.log(`[Action Executor] ${actionDesc}`);

      if (cfg && useFlashLoan(cfg.flashLoan, 'token0') && cfg.flashLoanExecutor) {
        console.log(`[Action Executor] Using flash loan for token0 deleverage`);
        await flashLoanDeleverage({
          collateralSlot: 'token0',
          tokenPair,
          tokenContracts,
          lendingProviderManager,
          signingWallet: signer,
          chain,
          flashLoanExecutorAddress: cfg.flashLoanExecutor.contractAddress,
          signalPrice,
          // Slippage configuration for targetBps mode
          slippageMethod: cfg.slippageMethod,
          meanPrice: cfg.meanPrice,
          executionFloorBps: cfg.executionFloorBps,
          action,
        });
      } else {
        await deleverage({
          collateralSlot: 'token0',
          tokenPair,
          userAddress: signer.address,
          tokenContracts,
          lendingProviderManager,
          signingWallet: signer,
          chain,
          aggregator: 'kyberswap',
          slippage: '1.0',
          approveToken: approveToken === true,
          signalPrice,
          // Slippage configuration for targetBps mode
          slippageMethod: cfg?.slippageMethod,
          meanPrice: cfg?.meanPrice,
          executionFloorBps: cfg?.executionFloorBps,
          action,
        });
      }

      await checkPosition();
      updatedPosition = determinePosition();

      console.log(`[Action Executor] Position after token0 deleverage: ${updatedPosition}`);
      break;

    case Action.TOKEN1_DELEVERAGE:
      actionDesc = requireLido ? 'Deleverage token1 (close/reduce ETH position)' : 'Deleverage token1 (close/reduce token1 position)';
      console.log(`[Action Executor] ${actionDesc}`);

      if (cfg && useFlashLoan(cfg.flashLoan, 'token1') && cfg.flashLoanExecutor) {
        console.log(`[Action Executor] Using flash loan for token1 deleverage`);
        await flashLoanDeleverage({
          collateralSlot: 'token1',
          tokenPair,
          tokenContracts,
          lendingProviderManager,
          signingWallet: signer,
          chain,
          flashLoanExecutorAddress: cfg.flashLoanExecutor.contractAddress,
          signalPrice,
          // Slippage configuration for targetBps mode
          slippageMethod: cfg.slippageMethod,
          meanPrice: cfg.meanPrice,
          executionFloorBps: cfg.executionFloorBps,
          action,
        });
      } else {
        await deleverage({
          collateralSlot: 'token1',
          tokenPair,
          userAddress: signer.address,
          tokenContracts,
          lendingProviderManager,
          signingWallet: signer,
          chain,
          aggregator: 'kyberswap',
          slippage: '1.0',
          approveToken: approveToken === true,
          signalPrice,
          // Slippage configuration for targetBps mode
          slippageMethod: cfg?.slippageMethod,
          meanPrice: cfg?.meanPrice,
          executionFloorBps: cfg?.executionFloorBps,
          action,
        });
      }

      await checkPosition();
      updatedPosition = determinePosition();

      console.log(`[Action Executor] Position after token1 deleverage: ${updatedPosition}`);
      break;

    case Action.TOKEN0_SUPPLY: {
      actionDesc = requireLido ? 'Supply token0 (wstETH to earning market)' : 'Supply token0 to earning market';
      console.log(`[Action Executor] ${actionDesc}`);

      // Get wallet balance from contract
      const token0Balance = await tokenContracts.token0.balanceOf(signer.address);
      if (token0Balance === 0n) {
        throw new Error('[Action Executor] No token0 wallet balance to supply - position detection may be incorrect');
      }

      const token0 = tokenPair.get('token0');
      const token0WalletBalanceHuman = ethers.formatUnits(token0Balance, token0.decimals);
      const totalPos = lendingProviderManager.totalPosition;

      // Validate price data is available
      if (!totalPos || !totalPos.token0 || totalPos.token0.usdPrice == null) {
        throw new Error('[Action Executor] Missing token0 price data for supply operation');
      }

      const supply0Hash = await lendingProviderManager.supply(
        Market.TOKEN0,
        {
          amount: token0WalletBalanceHuman,
          assetDecimals: token0.decimals,
          tokenSymbol: token0.symbol,
          priceUsd: Number(totalPos.token0.usdPrice),
          receiver: signer.address,
          approve: approveToken === true
        }
      );

      lastHash = supply0Hash;
      console.log(`[Action Executor] Supplied ${token0WalletBalanceHuman} ${token0.symbol} to earning market`);

      await checkPosition();
      updatedPosition = determinePosition();

      console.log(`[Action Executor] Position after token0 supply: ${updatedPosition}`);
      break;
    }

    case Action.TOKEN1_SUPPLY: {
      actionDesc = requireLido ? 'Supply token1 (ETH to earning market)' : 'Supply token1 to earning market';
      console.log(`[Action Executor] ${actionDesc}`);

      // Get wallet balance from contract
      const token1Balance = await tokenContracts.token1.balanceOf(signer.address);
      if (token1Balance === 0n) {
        throw new Error('[Action Executor] No token1 wallet balance to supply - position detection may be incorrect');
      }

      const token1 = tokenPair.get('token1');
      const token1WalletBalanceHuman = ethers.formatUnits(token1Balance, token1.decimals);
      const totalPos = lendingProviderManager.totalPosition;

      // Validate price data is available
      if (!totalPos || !totalPos.token1 || totalPos.token1.usdPrice == null) {
        throw new Error('[Action Executor] Missing token1 price data for supply operation');
      }

      const supply1Hash = await lendingProviderManager.supply(
        Market.TOKEN1,
        {
          amount: token1WalletBalanceHuman,
          assetDecimals: token1.decimals,
          tokenSymbol: token1.symbol,
          priceUsd: Number(totalPos.token1.usdPrice),
          receiver: signer.address,
          approve: approveToken === true
        }
      );

      lastHash = supply1Hash;
      console.log(`[Action Executor] Supplied ${token1WalletBalanceHuman} ${token1.symbol} to earning market`);

      await checkPosition();
      updatedPosition = determinePosition();

      console.log(`[Action Executor] Position after token1 supply: ${updatedPosition}`);
      break;
    }

    case Action.TOKEN0_WITHDRAW: {
      actionDesc = requireLido ? 'Withdraw token0 (wstETH from earning market)' : 'Withdraw token0 from earning market';
      console.log(`[Action Executor] ${actionDesc}`);

      const token0 = tokenPair.get('token0');
      const totalPos = lendingProviderManager.totalPosition;

      // Validate price data is available
      if (!totalPos || !totalPos.token0 || totalPos.token0.usdPrice == null) {
        throw new Error('[Action Executor] Missing token0 price data for withdraw operation');
      }

      const withdraw0Hash = await lendingProviderManager.withdraw(
        Market.TOKEN0,
        {
          receiver: signer.address,
          owner: signer.address,
          sharesAmount: "max",
          assetDecimals: token0.decimals,
          tokenSymbol: token0.symbol,
          priceUsd: Number(totalPos.token0.usdPrice)
        }
      );

      lastHash = withdraw0Hash;
      console.log(`[Action Executor] Withdrew all ${token0.symbol} from earning market`);

      await checkPosition();
      updatedPosition = determinePosition();

      console.log(`[Action Executor] Position after token0 withdraw: ${updatedPosition}`);
      break;
    }

    case Action.TOKEN1_WITHDRAW: {
      actionDesc = requireLido ? 'Withdraw token1 (ETH from earning market)' : 'Withdraw token1 from earning market';
      console.log(`[Action Executor] ${actionDesc}`);

      const token1 = tokenPair.get('token1');
      const totalPos = lendingProviderManager.totalPosition;

      // Validate price data is available
      if (!totalPos || !totalPos.token1 || totalPos.token1.usdPrice == null) {
        throw new Error('[Action Executor] Missing token1 price data for withdraw operation');
      }

      const withdraw1Hash = await lendingProviderManager.withdraw(
        Market.TOKEN1,
        {
          receiver: signer.address,
          owner: signer.address,
          sharesAmount: "max",
          assetDecimals: token1.decimals,
          tokenSymbol: token1.symbol,
          priceUsd: Number(totalPos.token1.usdPrice)
        }
      );

      lastHash = withdraw1Hash;
      console.log(`[Action Executor] Withdrew all ${token1.symbol} from earning market`);

      await checkPosition();
      updatedPosition = determinePosition();

      console.log(`[Action Executor] Position after token1 withdraw: ${updatedPosition}`);
      break;
    }

    // ========================================================================
    // ERROR-CORRECTING ACTIONS
    // ========================================================================

    case Action.FIX_TOKEN0_COLLATERAL_AND_DEBT: {
      console.log(`[Action Executor] Fixing TOKEN0_COLLATERAL_AND_DEBT error position...`);

      lastHash = await fixSameTokenCollateralAndDebt({
        tokenSlot: 'token0',
        tokenPair,
        userAddress: signer.address,
        tokenContracts,
        lendingProviderManager,
        signingWallet: signer,
        chain,
        aggregator: 'kyberswap',
        slippage: '1.0',
        approveToken: approveToken === true,
        signalPrice
      });

      await checkPosition();
      updatedPosition = determinePosition();
      console.log(`[Action Executor] Position after fix: ${updatedPosition}`);
      break;
    }

    case Action.FIX_TOKEN1_COLLATERAL_AND_DEBT: {
      console.log(`[Action Executor] Fixing TOKEN1_COLLATERAL_AND_DEBT error position...`);

      lastHash = await fixSameTokenCollateralAndDebt({
        tokenSlot: 'token1',
        tokenPair,
        userAddress: signer.address,
        tokenContracts,
        lendingProviderManager,
        signingWallet: signer,
        chain,
        aggregator: 'kyberswap',
        slippage: '1.0',
        approveToken: approveToken === true,
        signalPrice
      });

      await checkPosition();
      updatedPosition = determinePosition();
      console.log(`[Action Executor] Position after fix: ${updatedPosition}`);
      break;
    }

    case Action.FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN0_SUPPLY: {
      console.log(`[Action Executor] Fixing BOTH_COLLATERAL_NO_DEBT → TOKEN0_SUPPLY...`);

      lastHash = await fixBothCollateralNoDebtToToken0Supply({
        tokenPair,
        userAddress: signer.address,
        tokenContracts,
        lendingProviderManager,
        approveToken: approveToken === true
      });

      await checkPosition();
      updatedPosition = determinePosition();
      console.log(`[Action Executor] Position after fix: ${updatedPosition}`);
      break;
    }

    case Action.FIX_BOTH_COLLATERAL_NO_DEBT_TO_TOKEN1_SUPPLY: {
      console.log(`[Action Executor] Fixing BOTH_COLLATERAL_NO_DEBT → TOKEN1_SUPPLY...`);

      lastHash = await fixBothCollateralNoDebtToToken1Supply({
        tokenPair,
        userAddress: signer.address,
        tokenContracts,
        lendingProviderManager,
        approveToken: approveToken === true
      });

      await checkPosition();
      updatedPosition = determinePosition();
      console.log(`[Action Executor] Position after fix: ${updatedPosition}`);
      break;
    }

    case Action.FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN1: {
      console.log(`[Action Executor] Fixing BOTH_COLLATERAL_TOKEN0_DEBT → TOKEN1...`);

      lastHash = await fixBothCollateralToken0DebtToToken1({
        tokenPair,
        userAddress: signer.address,
        tokenContracts,
        lendingProviderManager,
        signingWallet: signer,
        chain,
        aggregator: 'kyberswap',
        slippage: '1.0',
        approveToken: approveToken === true,
        signalPrice
      });

      await checkPosition();
      updatedPosition = determinePosition();
      console.log(`[Action Executor] Position after fix: ${updatedPosition}`);
      break;
    }

    case Action.FIX_BOTH_COLLATERAL_TOKEN0_DEBT_TO_TOKEN0_SUPPLY: {
      console.log(`[Action Executor] Fixing BOTH_COLLATERAL_TOKEN0_DEBT → TOKEN0_SUPPLY...`);

      lastHash = await fixBothCollateralToken0DebtToToken0Supply({
        tokenPair,
        userAddress: signer.address,
        tokenContracts,
        lendingProviderManager,
        signingWallet: signer,
        chain,
        aggregator: 'kyberswap',
        slippage: '1.0',
        approveToken: approveToken === true,
        signalPrice
      });

      await checkPosition();
      updatedPosition = determinePosition();
      console.log(`[Action Executor] Position after fix: ${updatedPosition}`);
      break;
    }

    case Action.FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN0: {
      console.log(`[Action Executor] Fixing BOTH_COLLATERAL_TOKEN1_DEBT → TOKEN0...`);

      lastHash = await fixBothCollateralToken1DebtToToken0({
        tokenPair,
        userAddress: signer.address,
        tokenContracts,
        lendingProviderManager,
        signingWallet: signer,
        chain,
        aggregator: 'kyberswap',
        slippage: '1.0',
        approveToken: approveToken === true,
        signalPrice
      });

      await checkPosition();
      updatedPosition = determinePosition();
      console.log(`[Action Executor] Position after fix: ${updatedPosition}`);
      break;
    }

    case Action.FIX_BOTH_COLLATERAL_TOKEN1_DEBT_TO_TOKEN1_SUPPLY: {
      console.log(`[Action Executor] Fixing BOTH_COLLATERAL_TOKEN1_DEBT → TOKEN1_SUPPLY...`);

      lastHash = await fixBothCollateralToken1DebtToToken1Supply({
        tokenPair,
        userAddress: signer.address,
        tokenContracts,
        lendingProviderManager,
        signingWallet: signer,
        chain,
        aggregator: 'kyberswap',
        slippage: '1.0',
        approveToken: approveToken === true,
        signalPrice
      });

      await checkPosition();
      updatedPosition = determinePosition();
      console.log(`[Action Executor] Position after fix: ${updatedPosition}`);
      break;
    }

    case Action.FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN0_DEBT: {
      console.log(`[Action Executor] Fixing BOTH_DEBT_BOTH_COLLATERAL → BOTH_COLLATERAL_TOKEN0_DEBT...`);

      lastHash = await fixBothDebtBothCollateralToToken0Debt({
        tokenPair,
        userAddress: signer.address,
        tokenContracts,
        lendingProviderManager,
        signingWallet: signer,
        chain,
        aggregator: 'kyberswap',
        slippage: '1.0',
        approveToken: approveToken === true,
        signalPrice
      });

      await checkPosition();
      updatedPosition = determinePosition();
      console.log(`[Action Executor] Position after fix: ${updatedPosition}`);
      break;
    }

    case Action.FIX_BOTH_DEBT_BOTH_COLLATERAL_TO_TOKEN1_DEBT: {
      console.log(`[Action Executor] Fixing BOTH_DEBT_BOTH_COLLATERAL → BOTH_COLLATERAL_TOKEN1_DEBT...`);

      lastHash = await fixBothDebtBothCollateralToToken1Debt({
        tokenPair,
        userAddress: signer.address,
        tokenContracts,
        lendingProviderManager,
        signingWallet: signer,
        chain,
        aggregator: 'kyberswap',
        slippage: '1.0',
        approveToken: approveToken === true,
        signalPrice
      });

      await checkPosition();
      updatedPosition = determinePosition();
      console.log(`[Action Executor] Position after fix: ${updatedPosition}`);
      break;
    }

    case Action.FIX_BOTH_DEBT_TOKEN0_COLLATERAL: {
      console.log(`[Action Executor] Fixing BOTH_DEBT_TOKEN0_COLLATERAL error position...`);

      lastHash = await fixSingleCollateralBothDebt({
        collateralSlot: 'token0',
        tokenPair,
        userAddress: signer.address,
        tokenContracts,
        lendingProviderManager,
        signingWallet: signer,
        chain,
        aggregator: 'kyberswap',
        slippage: '1.0',
        approveToken: approveToken === true,
        signalPrice
      });

      await checkPosition();
      updatedPosition = determinePosition();
      console.log(`[Action Executor] Position after fix: ${updatedPosition}`);
      break;
    }

    case Action.FIX_BOTH_DEBT_TOKEN1_COLLATERAL: {
      console.log(`[Action Executor] Fixing BOTH_DEBT_TOKEN1_COLLATERAL error position...`);

      lastHash = await fixSingleCollateralBothDebt({
        collateralSlot: 'token1',
        tokenPair,
        userAddress: signer.address,
        tokenContracts,
        lendingProviderManager,
        signingWallet: signer,
        chain,
        aggregator: 'kyberswap',
        slippage: '1.0',
        approveToken: approveToken === true,
        signalPrice
      });

      await checkPosition();
      updatedPosition = determinePosition();
      console.log(`[Action Executor] Position after fix: ${updatedPosition}`);
      break;
    }

    default:
      // NO_ACTION or unrecognized action
      console.log(`[Action Executor] No action to execute: ${action}`);
      updatedPosition = determinePosition();
      break;
  }

  return {
    position: updatedPosition,
    lastHash,
  };
}
