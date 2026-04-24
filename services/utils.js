import { ethers, JsonRpcProvider, Wallet } from 'ethers';
import { rpcUrl } from '../config/urls.js';
import { logStructured } from './logger.js';
import { parseWalletsFromEnv } from './wallets.js';
import { multicall } from './multicall.js';
import { chainlinkAggregatorV3Abi } from '../config/abis/index.js';
import { chainlinkEthUsdFeed, chainlinkBtcUsdFeed } from '../config/addresses.js';

/**
 * Fetch position data via a single multicall.
 * This is the UNIFIED entry point for position access - used by both startup and execution.
 * Only fetches data that isn't already cached.
 *
 * Collects specs from:
 * - TokenService (wallet balances)
 * - Specified providers (protocol positions + prices)
 * - LendingProviderManager (flash loan liquidity, if provided)
 *
 * @param {Object} params
 * @param {import('./TokenService.js').TokenService} params.tokenService - Token service
 * @param {string} params.userAddress - User address
 * @param {Array} params.providers - List of providers to fetch from (e.g., getBestMarkets() or all providers)
 * @param {import('ethers').Signer} [params.signer] - Signer for multicall (uses tokenService.signer if not provided)
 * @param {Object} [params.lendingProviderManager] - LendingProviderManager for flash loan liquidity specs
 * @param {number} [params.blockTag] - Read at a specific block number (avoids stale reads after tx confirmation)
 * @returns {Promise<Object>} Merged position with wallet + protocol data
 */
export async function fetchPosition({ tokenService, userAddress, providers, signer, lendingProviderManager, blockTag }) {
  if (!tokenService) {
    throw new Error('[Position] fetchPosition requires tokenService');
  }
  if (!userAddress) {
    throw new Error('[Position] fetchPosition requires userAddress');
  }
  if (!providers || providers.length === 0) {
    throw new Error('[Position] fetchPosition requires at least one provider');
  }

  const context = { tokenService, userAddress };
  const ethersProvider = signer?.provider || tokenService.signer?.provider;

  if (!ethersProvider) {
    throw new Error('[Position] fetchPosition requires a provider (via signer or tokenService)');
  }

  // Step 1: Collect all multicall specs
  const walletSpecs = tokenService.getMulticallSpecs(context);
  const protocolSpecs = [];
  for (const provider of providers) {
    const specs = provider.getMulticallSpecs(context);
    protocolSpecs.push(...specs);
  }

  // Get flash loan liquidity specs from manager (if provided)
  // This is separate from provider specs since manager handles cross-cutting concerns
  const flashLoanSpecs = lendingProviderManager?.getFlashLoanMulticallSpecs?.() || [];

  const allSpecs = [...walletSpecs, ...protocolSpecs, ...flashLoanSpecs];

  console.log(`[Position] Fetching ${allSpecs.length} data points via multicall (wallet: ${walletSpecs.length}, protocol: ${protocolSpecs.length}, flashLoan: ${flashLoanSpecs.length})`);

  // Step 2: Execute single multicall
  if (allSpecs.length > 0) {
    const result = await multicall(ethersProvider, allSpecs, {
      context: 'Position Fetch',
      logErrors: true,
      blockTag,
    });

    // Handle failed specs
    if (!result.allSucceeded) {
      console.warn('[Position] Some multicall specs failed:', result.failedNames);
      // Invalidate failed keys so they can be retried on next call
      if (tokenService.invalidateKeys) {
        tokenService.invalidateKeys(result.failedNames);
      }
      for (const provider of providers) {
        if (provider.cache) {
          for (const key of result.failedNames) {
            provider.cache.invalidate(key);
          }
        }
      }
    }

    // Step 3: Parse results into caches
    tokenService.parseAndCacheResults(result.values, context);
    for (const provider of providers) {
      provider.parseAndCacheResults(result.values, context);
    }

    // Parse flash loan liquidity results into manager cache
    if (lendingProviderManager?.parseFlashLoanResults) {
      lendingProviderManager.parseFlashLoanResults(result.values);
    }
  }

  // Step 4: Build positions from caches
  const walletPosition = tokenService.readPosition(context);
  const protocolPosition = buildAggregatedPosition(providers, context);

  // Step 5: Merge and return
  return mergePositions(walletPosition, protocolPosition);
}

/**
 * Build aggregated protocol position from provider caches.
 * This is the SINGLE source of truth for position aggregation.
 * @param {Array} providers - Providers to aggregate
 * @param {Object} context - { userAddress, tokenService }
 * @returns {Object} Aggregated protocol position (numbers, not strings)
 */
export function buildAggregatedPosition(providers, context) {
  const aggregated = {
    token0: { usdPrice: null, collateral: 0, debt: 0, asset: 0, net: 0, usdNet: 0, collateralWei: 0n, debtWei: 0n, assetWei: 0n },
    token1: { usdPrice: null, collateral: 0, debt: 0, asset: 0, net: 0, usdNet: 0, collateralWei: 0n, debtWei: 0n, assetWei: 0n },
  };

  for (const provider of providers) {
    let position;
    try {
      position = provider.readPosition();
    } catch (err) {
      console.warn(`[Position] Failed to build position from cache for ${provider.id}:`, err.message);
      continue;
    }

    // Aggregate token0
    if (position.token0) {
      aggregated.token0.collateral += Number(position.token0.collateral || 0);
      aggregated.token0.debt += Number(position.token0.debt || 0);
      aggregated.token0.asset += Number(position.token0.asset || 0);
      // Aggregate raw wei values (BigInt arithmetic for precision)
      aggregated.token0.collateralWei += BigInt(position.token0.collateralWei || 0);
      aggregated.token0.debtWei += BigInt(position.token0.debtWei || 0);
      aggregated.token0.assetWei += BigInt(position.token0.assetWei || 0);
      if (aggregated.token0.usdPrice == null && Number(position.token0.usdPrice) > 0) {
        aggregated.token0.usdPrice = Number(position.token0.usdPrice);
      }
    }

    // Aggregate token1
    if (position.token1) {
      aggregated.token1.collateral += Number(position.token1.collateral || 0);
      aggregated.token1.debt += Number(position.token1.debt || 0);
      aggregated.token1.asset += Number(position.token1.asset || 0);
      // Aggregate raw wei values (BigInt arithmetic for precision)
      aggregated.token1.collateralWei += BigInt(position.token1.collateralWei || 0);
      aggregated.token1.debtWei += BigInt(position.token1.debtWei || 0);
      aggregated.token1.assetWei += BigInt(position.token1.assetWei || 0);
      if (aggregated.token1.usdPrice == null && Number(position.token1.usdPrice) > 0) {
        aggregated.token1.usdPrice = Number(position.token1.usdPrice);
      }
    }
  }

  // Deduplicate: Euler V2 uses the same eVault for both collateral (lending) and earning.
  // When collateral > 0 (active borrow), the earning provider also reports the same vault
  // balance as asset. Zero out asset to avoid double-counting.
  for (const slot of [aggregated.token0, aggregated.token1]) {
    if (slot.collateral > 0 && slot.asset > 0) {
      slot.asset = 0;
      slot.assetWei = 0n;
    }
  }

  // Calculate nets
  aggregated.token0.net = aggregated.token0.collateral + aggregated.token0.asset - aggregated.token0.debt;
  aggregated.token1.net = aggregated.token1.collateral + aggregated.token1.asset - aggregated.token1.debt;
  aggregated.token0.usdNet = aggregated.token0.net * (aggregated.token0.usdPrice || 0);
  aggregated.token1.usdNet = aggregated.token1.net * (aggregated.token1.usdPrice || 0);

  // Convert wei to strings for JSON serialization
  aggregated.token0.collateralWei = aggregated.token0.collateralWei.toString();
  aggregated.token0.debtWei = aggregated.token0.debtWei.toString();
  aggregated.token0.assetWei = aggregated.token0.assetWei.toString();
  aggregated.token1.collateralWei = aggregated.token1.collateralWei.toString();
  aggregated.token1.debtWei = aggregated.token1.debtWei.toString();
  aggregated.token1.assetWei = aggregated.token1.assetWei.toString();

  return aggregated;
}


/**
 * Pure merge function: combines wallet position and protocol position.
 * No network calls - just data transformation.
 *
 * @param {Object} walletPosition - From tokenService.readPosition()
 * @param {Object} protocolPosition - From provider.readPosition() aggregated
 * @returns {Object} Merged position with calculated net values
 */
export function mergePositions(walletPosition, protocolPosition) {
  const position = {
    token0: { ...walletPosition.token0 },
    token1: { ...walletPosition.token1 },
  };

  // Add protocol data to token0
  position.token0.collateral = Number(protocolPosition.token0.collateral);
  position.token0.debt = Number(protocolPosition.token0.debt);
  position.token0.asset = Number(protocolPosition.token0.asset);
  position.token0.net = position.token0.wallet + position.token0.collateral + position.token0.asset - position.token0.debt;
  position.token0.usdPrice = Number(protocolPosition.token0.usdPrice);
  position.token0.usdNet = Number(protocolPosition.token0.usdNet) + position.token0.wallet * Number(protocolPosition.token0.usdPrice);
  // Raw wei for contract calls (no precision loss)
  position.token0.collateralWei = protocolPosition.token0.collateralWei || "0";
  position.token0.debtWei = protocolPosition.token0.debtWei || "0";
  position.token0.assetWei = protocolPosition.token0.assetWei || "0";

  // Add protocol data to token1
  position.token1.collateral = Number(protocolPosition.token1.collateral);
  position.token1.debt = Number(protocolPosition.token1.debt);
  position.token1.asset = Number(protocolPosition.token1.asset);
  position.token1.net = position.token1.wallet + position.token1.collateral + position.token1.asset - position.token1.debt;
  position.token1.usdPrice = Number(protocolPosition.token1.usdPrice);
  position.token1.usdNet = Number(protocolPosition.token1.usdNet) + position.token1.wallet * Number(protocolPosition.token1.usdPrice);
  // Raw wei for contract calls (no precision loss)
  position.token1.collateralWei = protocolPosition.token1.collateralWei || "0";
  position.token1.debtWei = protocolPosition.token1.debtWei || "0";
  position.token1.assetWei = protocolPosition.token1.assetWei || "0";

  // Log position summary
  const msg1 = `[Position] ${position.token0.symbol} NET: ${position.token0.net.toFixed(6)} ($${position.token0.usdNet.toFixed(2)}) | wallet: ${position.token0.wallet} | collateral: ${position.token0.collateral} | asset: ${position.token0.asset} | debt: ${position.token0.debt}`;
  console.log(msg1);

  const msg2 = `[Position] ${position.token1.symbol} NET: ${position.token1.net.toFixed(6)} ($${position.token1.usdNet.toFixed(2)}) | wallet: ${position.token1.wallet} | collateral: ${position.token1.collateral} | asset: ${position.token1.asset} | debt: ${position.token1.debt}`;
  console.log(msg2);

  logStructured('POSITION_SNAPSHOT', {
    token0: {
      symbol: position.token0.symbol,
      wallet: position.token0.wallet,
      collateral: position.token0.collateral,
      debt: position.token0.debt,
      asset: position.token0.asset,
      net: position.token0.net,
      usdNet: position.token0.usdNet,
      usdPrice: position.token0.usdPrice,
    },
    token1: {
      symbol: position.token1.symbol,
      wallet: position.token1.wallet,
      collateral: position.token1.collateral,
      debt: position.token1.debt,
      asset: position.token1.asset,
      net: position.token1.net,
      usdNet: position.token1.usdNet,
      usdPrice: position.token1.usdPrice,
    },
  });

  return position;
}

export function buildSigningWallet(chain, walletIndex) {
  const rpc = rpcUrl[chain];
  if (!rpc) {
    throw new Error(`[Swap] Missing RPC URL for chain ${chain}`);
  }
  const wallets = parseWalletsFromEnv(walletIndex + 1);
  const provider = new JsonRpcProvider(rpc);
  return new Wallet(wallets[walletIndex].sk, provider);
}

export function buildProvider(chain) {
  const rpc = rpcUrl[chain];
  if (!rpc) {
    throw new Error(`[Swap] Missing RPC URL for chain ${chain}`);
  }
  return new JsonRpcProvider(rpc);
}

/**
 * Fetch ETH/USD price from Chainlink price feed.
 * Returns null on any failure (graceful degradation to gross-output ranking).
 *
 * @param {import('ethers').Provider} provider - Ethers provider
 * @param {string} chain - Chain name (e.g. 'base', 'arbitrum')
 * @returns {Promise<number|null>} ETH price in USD, or null
 */
export async function fetchChainlinkEthUsd(provider, chain) {
  const feedAddress = chainlinkEthUsdFeed[chain];
  if (!feedAddress || !provider) return null;
  try {
    const priceFeed = new ethers.Contract(feedAddress, chainlinkAggregatorV3Abi, provider);
    const roundData = await priceFeed.latestRoundData();
    return Number(roundData.answer) / 1e8;
  } catch {
    return null;
  }
}

export async function fetchChainlinkBtcUsd(provider, chain) {
  const feedAddress = chainlinkBtcUsdFeed[chain];
  if (!feedAddress || !provider) return null;
  try {
    const priceFeed = new ethers.Contract(feedAddress, chainlinkAggregatorV3Abi, provider);
    const roundData = await priceFeed.latestRoundData();
    return Number(roundData.answer) / 1e8;
  } catch {
    return null;
  }
}

/**
 * Build transaction overrides from pre-fetched gas data.
 * Handles both EIP-1559 (maxFeePerGas) and legacy (gasPrice) fee structures.
 *
 * @param {Promise<Object>|null} gasFetchPromise - Promise resolving to feeData from provider.getFeeData()
 * @returns {Promise<Object>} Transaction overrides object (empty if no promise provided)
 */
export async function buildGasFeeOverrides(gasFetchPromise) {
  if (!gasFetchPromise) return {};
  const feeData = await gasFetchPromise;
  if (feeData.maxFeePerGas) {
    return {
      maxFeePerGas: feeData.maxFeePerGas,
      maxPriorityFeePerGas: feeData.maxPriorityFeePerGas,
    };
  }
  if (feeData.gasPrice) {
    return { gasPrice: feeData.gasPrice };
  }
  return {};
}
