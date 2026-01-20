/**
 * ISwapExecutor Interface
 *
 * Defines the contract for swap execution.
 * This interface enables:
 * - Easy mocking for unit tests (no real aggregator calls)
 * - Swapping aggregator implementations
 * - Testing slippage strategies in isolation
 *
 * Implementations: SwapExecutor
 */

/**
 * @typedef {Object} SwapParams
 * @property {string} chain - Chain identifier
 * @property {string} fromToken - From token address
 * @property {string} toToken - To token address
 * @property {string} amount - Amount to swap (in wei string)
 * @property {Object} signer - Ethers signer
 * @property {boolean} [approveToken] - Auto-approve tokens
 * @property {number} [signalPrice] - Current market price
 * @property {string} [swapDirection] - TradeDirection value
 * @property {string} [action] - Trading action name
 * @property {string} [fromSymbol] - From token symbol
 * @property {string} [toSymbol] - To token symbol
 * @property {number} [fromDecimals] - From token decimals
 * @property {number} [toDecimals] - To token decimals
 * @property {number} [fromPriceUsd] - From token USD price
 * @property {number} [toPriceUsd] - To token USD price
 */

/**
 * @typedef {Object} SwapResult
 * @property {boolean} success - Whether swap succeeded
 * @property {string} [slippageUsed] - Slippage percentage used
 * @property {number|null} [targetPrice] - Target price (for targetBps mode)
 * @property {string} [transactionHash] - Transaction hash
 * @property {Object} [details] - Additional swap details
 */

/**
 * @typedef {Object} LeverageSwapBuildParams
 * @property {string} targetSlot - 'token0' or 'token1'
 * @property {import('../TokenService.js').TokenService} tokenService - Token service
 * @property {string} chain - Chain identifier
 * @property {Object} signer - Ethers signer
 * @property {string} amount - Amount to swap
 * @property {Object} providerPosition - Position data with prices
 * @property {boolean} [approveToken] - Auto-approve tokens
 * @property {number} [signalPrice] - Current market price
 * @property {string} [action] - Trading action name
 */

/**
 * @typedef {Object} DeleverageSwapBuildParams
 * @property {string} collateralSlot - 'token0' or 'token1'
 * @property {import('../TokenService.js').TokenService} tokenService - Token service
 * @property {string} chain - Chain identifier
 * @property {Object} signer - Ethers signer
 * @property {string} amount - Amount to swap
 * @property {Object} providerPosition - Position data with prices
 * @property {boolean} [approveToken] - Auto-approve tokens
 * @property {number} [signalPrice] - Current market price
 * @property {string} [action] - Trading action name
 */

export class ISwapExecutor {
  constructor() {
    if (new.target === ISwapExecutor) {
      throw new Error('ISwapExecutor is an interface and cannot be instantiated directly');
    }
  }

  /**
   * Execute a token swap.
   * @param {SwapParams} params - Swap parameters
   * @returns {Promise<SwapResult>}
   */
  async execute(params) {
    throw new Error('ISwapExecutor.execute() must be implemented');
  }

  /**
   * Update slippage strategy configuration.
   * @param {Object} config - New slippage configuration
   */
  updateSlippageStrategy(config) {
    throw new Error('ISwapExecutor.updateSlippageStrategy() must be implemented');
  }

  /**
   * Build swap parameters for a leverage operation.
   * @param {LeverageSwapBuildParams} params
   * @returns {SwapParams}
   */
  buildLeverageSwapParams(params) {
    throw new Error('ISwapExecutor.buildLeverageSwapParams() must be implemented');
  }

  /**
   * Build swap parameters for a deleverage operation.
   * @param {DeleverageSwapBuildParams} params
   * @returns {SwapParams}
   */
  buildDeleverageSwapParams(params) {
    throw new Error('ISwapExecutor.buildDeleverageSwapParams() must be implemented');
  }
}

/**
 * Create a mock ISwapExecutor for testing.
 * @param {Object} overrides - Override specific methods
 * @returns {ISwapExecutor}
 */
export function createMockSwapExecutor(overrides = {}) {
  const defaultResult = {
    success: true,
    slippageUsed: '0.5',
    targetPrice: null,
    transactionHash: '0xmockswaphash',
  };

  return {
    execute: overrides.execute ?? (async (params) => ({
      ...defaultResult,
      ...overrides.executeResult,
    })),

    updateSlippageStrategy: overrides.updateSlippageStrategy ?? (() => {}),

    buildLeverageSwapParams: overrides.buildLeverageSwapParams ?? ((params) => ({
      chain: params.chain,
      fromToken: '0xfrom',
      toToken: '0xto',
      amount: params.amount,
      signer: params.signer,
      approveToken: params.approveToken,
      signalPrice: params.signalPrice,
      swapDirection: params.targetSlot === 'token0' ? 'TOKEN1_TO_TOKEN0' : 'TOKEN0_TO_TOKEN1',
      action: params.action,
      fromSymbol: 'FROM',
      toSymbol: 'TO',
      fromDecimals: 18,
      toDecimals: 18,
      fromPriceUsd: 1,
      toPriceUsd: 1,
    })),

    buildDeleverageSwapParams: overrides.buildDeleverageSwapParams ?? ((params) => ({
      chain: params.chain,
      fromToken: '0xfrom',
      toToken: '0xto',
      amount: params.amount,
      signer: params.signer,
      approveToken: params.approveToken,
      signalPrice: params.signalPrice,
      swapDirection: params.collateralSlot === 'token0' ? 'TOKEN0_TO_TOKEN1' : 'TOKEN1_TO_TOKEN0',
      action: params.action,
      fromSymbol: 'FROM',
      toSymbol: 'TO',
      fromDecimals: 18,
      toDecimals: 18,
      fromPriceUsd: 1,
      toPriceUsd: 1,
    })),
  };
}
