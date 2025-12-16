import { leverage, deleverage, Market } from "../leverage/common.js";

/**
 * Execute a trading action and return updated position data
 * @param {Object} params
 * @param {string} params.action - The action to execute (from Action enum)
 * @param {Object} params.positionData - Current position data
 * @param {Object} params.signer - Ethers signer
 * @param {Object} params.tokenContracts - Token contracts
 * @param {Object} params.lendingProviderManager - Lending provider manager
 * @param {string} params.chain - Chain name
 * @param {boolean} params.approveToken - Whether to auto-approve tokens
 * @param {number} params.token0TradingLTV - Token0 trading LTV
 * @param {number} params.token1TradingLTV - Token1 trading LTV
 * @param {number|null} params.signalPrice - Current signal price
 * @param {Function} params.checkPosition - Function to check position
 * @param {Function} params.determinePosition - Function to determine position
 * @param {boolean} params.requireLido - Whether lido is required
 * @returns {Promise<{positionData, position, lastHash}>} Updated position data and position enum
 */
export async function executeAction({
  action,
  positionData,
  signer,
  tokenContracts,
  lendingProviderManager,
  chain,
  approveToken,
  token0TradingLTV,
  token1TradingLTV,
  signalPrice,
  checkPosition,
  determinePosition,
  requireLido = false,
}) {
  let lastHash = '';
  let updatedPositionData = positionData;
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
      console.log(`➡️ ${actionDesc}`);

      await leverage({
        targetToken: 'token0',
        positionData: updatedPositionData,
        userAddress: signer.address,
        signingTokenContracts: tokenContracts,
        lendingProviderManager: lendingProviderManager,
        signingWallet: signer,
        tradingLtv: token0TradingLTV,
        chain: chain,
        aggregator: 'kyberswap',
        slippage: '0.5',
        approveToken: approveToken === true,
        signalPrice: signalPrice
      });

      updatedPositionData = await checkPosition({
        tokenContracts,
        userAddress: signer.address,
        lendingProviderManager,
      });
      updatedPosition = determinePosition(updatedPositionData);

      console.log(`[Action Executor] Position after token0 leverage: ${updatedPosition}`);
      break;

    case Action.TOKEN1_LEVERAGE:
      actionDesc = requireLido ? 'LONG ETH (leverage token1)' : 'LONG token1 (leverage token1)';
      console.log(`➡️ ${actionDesc}`);

      await leverage({
        targetToken: 'token1',
        positionData: updatedPositionData,
        userAddress: signer.address,
        signingTokenContracts: tokenContracts,
        lendingProviderManager: lendingProviderManager,
        signingWallet: signer,
        tradingLtv: token1TradingLTV,
        chain: chain,
        aggregator: 'kyberswap',
        slippage: '0.5',
        approveToken: approveToken === true,
        signalPrice: signalPrice
      });

      updatedPositionData = await checkPosition({
        tokenContracts,
        userAddress: signer.address,
        lendingProviderManager,
      });
      updatedPosition = determinePosition(updatedPositionData);

      console.log(`[Action Executor] Position after token1 leverage: ${updatedPosition}`);
      break;

    case Action.TOKEN0_DELEVERAGE:
      actionDesc = requireLido ? 'Deleverage token0 (close/reduce wstETH position)' : 'Deleverage token0 (close/reduce token0 position)';
      console.log(`🛑 ${actionDesc}`);

      await deleverage({
        collateralToken: 'token0',
        positionData: updatedPositionData,
        userAddress: signer.address,
        signingTokenContracts: tokenContracts,
        lendingProviderManager: lendingProviderManager,
        signingWallet: signer,
        tradingLtv: token0TradingLTV,
        otherTradingLtv: token1TradingLTV,
        chain: chain,
        aggregator: 'kyberswap',
        slippage: '1.0',
        approveToken: approveToken === true,
        signalPrice: signalPrice
      });

      updatedPositionData = await checkPosition({
        tokenContracts,
        userAddress: signer.address,
        lendingProviderManager,
      });
      updatedPosition = determinePosition(updatedPositionData);

      console.log(`[Action Executor] Position after token0 deleverage: ${updatedPosition}`);
      break;

    case Action.TOKEN1_DELEVERAGE:
      actionDesc = requireLido ? 'Deleverage token1 (close/reduce ETH position)' : 'Deleverage token1 (close/reduce token1 position)';
      console.log(`🛑 ${actionDesc}`);

      await deleverage({
        collateralToken: 'token1',
        positionData: updatedPositionData,
        userAddress: signer.address,
        signingTokenContracts: tokenContracts,
        lendingProviderManager: lendingProviderManager,
        signingWallet: signer,
        tradingLtv: token1TradingLTV,
        otherTradingLtv: token0TradingLTV,
        chain: chain,
        aggregator: 'kyberswap',
        slippage: '1.0',
        approveToken: approveToken === true,
        signalPrice: signalPrice
      });

      updatedPositionData = await checkPosition({
        tokenContracts,
        userAddress: signer.address,
        lendingProviderManager,
      });
      updatedPosition = determinePosition(updatedPositionData);

      console.log(`[Action Executor] Position after token1 deleverage: ${updatedPosition}`);
      break;

    case Action.TOKEN0_SUPPLY:
      actionDesc = requireLido ? 'Supply token0 (wstETH to earning market)' : 'Supply token0 to earning market';
      console.log(`➡️ ${actionDesc}`);

      const token0WalletBalance = updatedPositionData.token0.wallet;

      if (parseFloat(token0WalletBalance) === 0) {
        throw new Error('[Action Executor] No token0 wallet balance to supply - position detection may be incorrect');
      }

      const supply0Hash = await lendingProviderManager.supply(
        Market.TOKEN0,
        {
          amount: token0WalletBalance,
          assetDecimals: updatedPositionData.token0.decimals,
          tokenSymbol: updatedPositionData.token0.symbol,
          priceUsd: Number(updatedPositionData.token0.usdPrice),
          receiver: signer.address,
          approve: approveToken === true
        }
      );

      lastHash = supply0Hash;
      console.log(`[Action Executor] Supplied ${token0WalletBalance} token0 to earning market`);

      updatedPositionData = await checkPosition({
        tokenContracts,
        userAddress: signer.address,
        lendingProviderManager,
      });
      updatedPosition = determinePosition(updatedPositionData);

      console.log(`[Action Executor] Position after token0 supply: ${updatedPosition}`);
      break;

    case Action.TOKEN1_SUPPLY:
      actionDesc = requireLido ? 'Supply token1 (ETH to earning market)' : 'Supply token1 to earning market';
      console.log(`➡️ ${actionDesc}`);

      const token1WalletBalance = updatedPositionData.token1.wallet;

      if (parseFloat(token1WalletBalance) === 0) {
        throw new Error('[Action Executor] No token1 wallet balance to supply - position detection may be incorrect');
      }

      const supply1Hash = await lendingProviderManager.supply(
        Market.TOKEN1,
        {
          amount: token1WalletBalance,
          assetDecimals: updatedPositionData.token1.decimals,
          tokenSymbol: updatedPositionData.token1.symbol,
          priceUsd: Number(updatedPositionData.token1.usdPrice),
          receiver: signer.address,
          approve: approveToken === true
        }
      );

      lastHash = supply1Hash;
      console.log(`[Action Executor] Supplied ${token1WalletBalance} token1 to earning market`);

      updatedPositionData = await checkPosition({
        tokenContracts,
        userAddress: signer.address,
        lendingProviderManager,
      });
      updatedPosition = determinePosition(updatedPositionData);

      console.log(`[Action Executor] Position after token1 supply: ${updatedPosition}`);
      break;

    case Action.TOKEN0_WITHDRAW:
      actionDesc = requireLido ? 'Withdraw token0 (wstETH from earning market)' : 'Withdraw token0 from earning market';
      console.log(`🛑 ${actionDesc}`);

      const withdraw0Hash = await lendingProviderManager.withdraw(
        Market.TOKEN0,
        {
          receiver: signer.address,
          owner: signer.address,
          sharesAmount: "max",
          assetDecimals: updatedPositionData.token0.decimals,
          tokenSymbol: updatedPositionData.token0.symbol,
          priceUsd: Number(updatedPositionData.token0.usdPrice)
        }
      );

      lastHash = withdraw0Hash;
      console.log(`[Action Executor] Withdrew all token0 from earning market`);

      updatedPositionData = await checkPosition({
        tokenContracts,
        userAddress: signer.address,
        lendingProviderManager,
      });
      updatedPosition = determinePosition(updatedPositionData);

      console.log(`[Action Executor] Position after token0 withdraw: ${updatedPosition}`);
      break;

    case Action.TOKEN1_WITHDRAW:
      actionDesc = requireLido ? 'Withdraw token1 (ETH from earning market)' : 'Withdraw token1 from earning market';
      console.log(`🛑 ${actionDesc}`);

      const withdraw1Hash = await lendingProviderManager.withdraw(
        Market.TOKEN1,
        {
          receiver: signer.address,
          owner: signer.address,
          sharesAmount: "max",
          assetDecimals: updatedPositionData.token1.decimals,
          tokenSymbol: updatedPositionData.token1.symbol,
          priceUsd: Number(updatedPositionData.token1.usdPrice)
        }
      );

      lastHash = withdraw1Hash;
      console.log(`[Action Executor] Withdrew all token1 from earning market`);

      updatedPositionData = await checkPosition({
        tokenContracts,
        userAddress: signer.address,
        lendingProviderManager,
      });
      updatedPosition = determinePosition(updatedPositionData);

      console.log(`[Action Executor] Position after token1 withdraw: ${updatedPosition}`);
      break;

    default:
      // NO_ACTION or unrecognized action
      console.log(`[Action Executor] No action to execute: ${action}`);
      updatedPosition = determinePosition(updatedPositionData);
      break;
  }

  return {
    positionData: updatedPositionData,
    position: updatedPosition,
    lastHash,
  };
}
