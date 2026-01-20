/**
 * ActionContext
 *
 * Formal class for action execution context.
 * Replaces loose object parameters with validated, typed context.
 *
 * Benefits:
 * - Validation at construction time (fail fast)
 * - Clear contract of required vs optional properties
 * - IDE autocomplete support
 * - Easy to mock for testing
 */

/**
 * @typedef {import('../TokenService.js').TokenService} TokenService
 * @typedef {import('../constants.js').Action} Action
 */

export class ActionContext {
  /**
   * @param {Object} params
   * @param {TokenService} params.tokenService - Token service for metadata and contracts
   * @param {Object} params.signer - Ethers signer
   * @param {Object} params.lendingProviderManager - ILendingProviderManager instance
   * @param {string} params.chain - Chain identifier
   * @param {boolean} [params.approveToken=false] - Auto-approve tokens
   * @param {boolean} [params.requireLido=false] - Whether Lido mode is enabled
   * @param {number|null} [params.signalPrice=null] - Current market signal price
   * @param {Object} [params.cfg={}] - Full config object
   * @param {Function} params.fetchPosition - Async function to refresh position
   * @param {Function} params.determinePosition - Function to determine position enum
   * @param {Object} [params.swapExecutor=null] - ISwapExecutor instance (optional, for DI)
   */
  constructor(params) {
    // Required parameters
    if (!params.tokenService) {
      throw new Error('[ActionContext] tokenService is required');
    }
    if (!params.signer) {
      throw new Error('[ActionContext] signer is required');
    }
    if (!params.lendingProviderManager) {
      throw new Error('[ActionContext] lendingProviderManager is required');
    }
    if (!params.chain) {
      throw new Error('[ActionContext] chain is required');
    }
    if (typeof params.fetchPosition !== 'function') {
      throw new Error('[ActionContext] fetchPosition must be a function');
    }
    if (typeof params.determinePosition !== 'function') {
      throw new Error('[ActionContext] determinePosition must be a function');
    }

    // Immutable required properties
    this.tokenService = params.tokenService;
    this.signer = params.signer;
    this.lendingProviderManager = params.lendingProviderManager;
    this.chain = params.chain;
    this.fetchPosition = params.fetchPosition;
    this.determinePosition = params.determinePosition;

    // Optional properties with defaults
    this.approveToken = params.approveToken ?? false;
    this.requireLido = params.requireLido ?? false;
    this.signalPrice = params.signalPrice ?? null;
    this.cfg = params.cfg ?? {};
    this.swapExecutor = params.swapExecutor ?? null;

    // Freeze to prevent accidental mutation
    Object.freeze(this);
  }

  /**
   * Get token data for a slot.
   * @param {string} slot - 'token0' or 'token1'
   * @returns {Object} Token data {address, symbol, decimals}
   */
  getToken(slot) {
    return this.tokenService.get(slot);
  }

  /**
   * Get token contract for a slot.
   * @param {string} slot - 'token0' or 'token1'
   * @returns {Object} Token contract instance
   */
  getTokenContract(slot) {
    return this.tokenService.getContract(slot);
  }

  /**
   * Get the opposite slot.
   * @param {string} slot - 'token0' or 'token1'
   * @returns {string} Opposite slot
   */
  getOppositeSlot(slot) {
    return this.tokenService.getOppositeSlot(slot);
  }

  /**
   * Get user address from signer.
   * @returns {string} User address
   */
  getUserAddress() {
    return this.signer.address;
  }

  /**
   * Create a shallow copy with some properties overridden.
   * Useful for passing modified context to sub-operations.
   * @param {Object} overrides - Properties to override
   * @returns {ActionContext}
   */
  with(overrides) {
    return new ActionContext({
      tokenService: this.tokenService,
      signer: this.signer,
      lendingProviderManager: this.lendingProviderManager,
      chain: this.chain,
      fetchPosition: this.fetchPosition,
      determinePosition: this.determinePosition,
      approveToken: this.approveToken,
      requireLido: this.requireLido,
      signalPrice: this.signalPrice,
      cfg: this.cfg,
      swapExecutor: this.swapExecutor,
      ...overrides,
    });
  }

  /**
   * Convert to plain object (for backward compatibility or logging).
   * @returns {Object}
   */
  toObject() {
    return {
      tokenService: this.tokenService,
      signer: this.signer,
      lendingProviderManager: this.lendingProviderManager,
      chain: this.chain,
      approveToken: this.approveToken,
      requireLido: this.requireLido,
      signalPrice: this.signalPrice,
      cfg: this.cfg,
      fetchPosition: this.fetchPosition,
      determinePosition: this.determinePosition,
      swapExecutor: this.swapExecutor,
    };
  }
}

/**
 * Create a mock ActionContext for testing.
 * @param {Object} overrides - Override specific properties
 * @returns {ActionContext}
 */
export function createMockActionContext(overrides = {}) {
  const mockTokenService = overrides.tokenService ?? {
    get: (slot) => ({
      address: slot === 'token0' ? '0xtoken0' : '0xtoken1',
      symbol: slot === 'token0' ? 'TKN0' : 'TKN1',
      decimals: 18,
    }),
    getContract: (slot) => ({
      address: slot === 'token0' ? '0xtoken0' : '0xtoken1',
      balanceOf: async () => 0n,
      allowance: async () => 0n,
      approve: async () => ({ wait: async () => ({}) }),
    }),
    getOppositeSlot: (slot) => (slot === 'token0' ? 'token1' : 'token0'),
    getDecimals: (slot) => 18,
    getSymbol: (slot) => (slot === 'token0' ? 'TKN0' : 'TKN1'),
    getAddress: (slot) => (slot === 'token0' ? '0xtoken0' : '0xtoken1'),
  };

  const mockSigner = overrides.signer ?? {
    address: '0xmockuser',
    sendTransaction: async () => ({ hash: '0xmocktx', wait: async () => ({}) }),
  };

  const defaultAggregatedPosition = {
    token0: { collateral: 0, debt: 0, asset: 0, net: 0, usdNet: 0, usdPrice: 1 },
    token1: { collateral: 0, debt: 0, asset: 0, net: 0, usdNet: 0, usdPrice: 1 },
  };

  const mockLendingProviderManager = overrides.lendingProviderManager ?? {
    readAggregatedPosition: () => defaultAggregatedPosition,
    getNonZeroProviders: () => [],
    getActiveMarketTargetLtv: () => ({ token0: 0.8, token1: 0.8 }),
    readLendingPosition: () => ({ position: {}, tradingLtv: 0.7, targetLtv: 0.8, providerId: 'mock' }),
  };

  return new ActionContext({
    tokenService: mockTokenService,
    signer: mockSigner,
    lendingProviderManager: mockLendingProviderManager,
    chain: overrides.chain ?? 'base',
    approveToken: overrides.approveToken ?? false,
    requireLido: overrides.requireLido ?? false,
    signalPrice: overrides.signalPrice ?? null,
    cfg: overrides.cfg ?? {},
    fetchPosition: overrides.fetchPosition ?? (async () => mockLendingProviderManager.readAggregatedPosition({ userAddress: mockSigner.address })),
    determinePosition: overrides.determinePosition ?? (() => 'NEUTRAL'),
    swapExecutor: overrides.swapExecutor ?? null,
  });
}
