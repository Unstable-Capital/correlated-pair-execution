import { ethers } from "ethers";
import { leverage, deleverage, Market } from "../leverage/common.js";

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
}) {
  let lastHash = '';
  let updatedPosition;

  const Action = {
    NO_ACTION: 'NO_ACTION',
    TOKEN0_LEVERAGE: 'TOKEN0_LEVERAGE',
    TOKEN1_LEVERAGE: 'TOKEN1_LEVERAGE',
    TOKEN0_DELEVERAGE: 'TOKEN0_DELEVERAGE',
    TOKEN1_DELEVERAGE: 'TOKEN1_DELEVERAGE',
    TOKEN0_SUPPLY: 'TOKEN0_SUPPLY',
    TOKEN1_SUPPLY: 'TOKEN1_SUPPLY',
    TOKEN0_WITHDRAW: 'TOKEN0_WITHDRAW',
    TOKEN1_WITHDRAW: 'TOKEN1_WITHDRAW',
  };

  let actionDesc;
  switch (action) {
    case Action.TOKEN0_LEVERAGE:
      actionDesc = requireLido ? 'LONG wstETH (leverage token0)' : 'LONG token0 (leverage token0)';
      console.log(`[Action Executor] ${actionDesc}`);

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
        signalPrice
      });

      await lendingProviderManager.checkProtocolPosition();
      updatedPosition = determinePosition();

      console.log(`[Action Executor] Position after token0 leverage: ${updatedPosition}`);
      break;

    case Action.TOKEN1_LEVERAGE:
      actionDesc = requireLido ? 'LONG ETH (leverage token1)' : 'LONG token1 (leverage token1)';
      console.log(`[Action Executor] ${actionDesc}`);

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
        signalPrice
      });

      await lendingProviderManager.checkProtocolPosition();
      updatedPosition = determinePosition();

      console.log(`[Action Executor] Position after token1 leverage: ${updatedPosition}`);
      break;

    case Action.TOKEN0_DELEVERAGE:
      actionDesc = requireLido ? 'Deleverage token0 (close/reduce wstETH position)' : 'Deleverage token0 (close/reduce token0 position)';
      console.log(`[Action Executor] ${actionDesc}`);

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
        signalPrice
      });

      await lendingProviderManager.checkProtocolPosition();
      updatedPosition = determinePosition();

      console.log(`[Action Executor] Position after token0 deleverage: ${updatedPosition}`);
      break;

    case Action.TOKEN1_DELEVERAGE:
      actionDesc = requireLido ? 'Deleverage token1 (close/reduce ETH position)' : 'Deleverage token1 (close/reduce token1 position)';
      console.log(`[Action Executor] ${actionDesc}`);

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
        signalPrice
      });

      await lendingProviderManager.checkProtocolPosition();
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

      const supply0Hash = await lendingProviderManager.supply(
        Market.TOKEN0,
        {
          amount: token0WalletBalanceHuman,
          assetDecimals: token0.decimals,
          tokenSymbol: token0.symbol,
          priceUsd: Number(totalPos.token0?.usdPrice || 0),
          receiver: signer.address,
          approve: approveToken === true
        }
      );

      lastHash = supply0Hash;
      console.log(`[Action Executor] Supplied ${token0WalletBalanceHuman} ${token0.symbol} to earning market`);

      await lendingProviderManager.checkProtocolPosition();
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

      const supply1Hash = await lendingProviderManager.supply(
        Market.TOKEN1,
        {
          amount: token1WalletBalanceHuman,
          assetDecimals: token1.decimals,
          tokenSymbol: token1.symbol,
          priceUsd: Number(totalPos.token1?.usdPrice || 0),
          receiver: signer.address,
          approve: approveToken === true
        }
      );

      lastHash = supply1Hash;
      console.log(`[Action Executor] Supplied ${token1WalletBalanceHuman} ${token1.symbol} to earning market`);

      await lendingProviderManager.checkProtocolPosition();
      updatedPosition = determinePosition();

      console.log(`[Action Executor] Position after token1 supply: ${updatedPosition}`);
      break;
    }

    case Action.TOKEN0_WITHDRAW: {
      actionDesc = requireLido ? 'Withdraw token0 (wstETH from earning market)' : 'Withdraw token0 from earning market';
      console.log(`[Action Executor] ${actionDesc}`);

      const token0 = tokenPair.get('token0');
      const totalPos = lendingProviderManager.totalPosition;

      const withdraw0Hash = await lendingProviderManager.withdraw(
        Market.TOKEN0,
        {
          receiver: signer.address,
          owner: signer.address,
          sharesAmount: "max",
          assetDecimals: token0.decimals,
          tokenSymbol: token0.symbol,
          priceUsd: Number(totalPos.token0?.usdPrice || 0)
        }
      );

      lastHash = withdraw0Hash;
      console.log(`[Action Executor] Withdrew all ${token0.symbol} from earning market`);

      await lendingProviderManager.checkProtocolPosition();
      updatedPosition = determinePosition();

      console.log(`[Action Executor] Position after token0 withdraw: ${updatedPosition}`);
      break;
    }

    case Action.TOKEN1_WITHDRAW: {
      actionDesc = requireLido ? 'Withdraw token1 (ETH from earning market)' : 'Withdraw token1 from earning market';
      console.log(`[Action Executor] ${actionDesc}`);

      const token1 = tokenPair.get('token1');
      const totalPos = lendingProviderManager.totalPosition;

      const withdraw1Hash = await lendingProviderManager.withdraw(
        Market.TOKEN1,
        {
          receiver: signer.address,
          owner: signer.address,
          sharesAmount: "max",
          assetDecimals: token1.decimals,
          tokenSymbol: token1.symbol,
          priceUsd: Number(totalPos.token1?.usdPrice || 0)
        }
      );

      lastHash = withdraw1Hash;
      console.log(`[Action Executor] Withdrew all ${token1.symbol} from earning market`);

      await lendingProviderManager.checkProtocolPosition();
      updatedPosition = determinePosition();

      console.log(`[Action Executor] Position after token1 withdraw: ${updatedPosition}`);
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
