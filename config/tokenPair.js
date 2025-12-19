/**
 * TokenPair - Immutable container for static token metadata.
 * Created once at startup, passed to functions that need token info.
 *
 * This separates static metadata (address, symbol, decimals) from
 * dynamic position data (balances, prices) which lives in LendingProviderManager.
 */
export class TokenPair {
  /**
   * @param {Object} token0Config - {address, symbol, decimals}
   * @param {Object} token1Config - {address, symbol, decimals}
   */
  constructor(token0Config, token1Config) {
    if (!token0Config?.address || !token0Config?.symbol || token0Config?.decimals == null) {
      throw new Error('TokenPair: token0Config requires address, symbol, and decimals');
    }
    if (!token1Config?.address || !token1Config?.symbol || token1Config?.decimals == null) {
      throw new Error('TokenPair: token1Config requires address, symbol, and decimals');
    }

    this.token0 = Object.freeze({
      address: token0Config.address,
      symbol: token0Config.symbol,
      decimals: Number(token0Config.decimals),
    });

    this.token1 = Object.freeze({
      address: token1Config.address,
      symbol: token1Config.symbol,
      decimals: Number(token1Config.decimals),
    });

    Object.freeze(this);
  }

  /**
   * Get token metadata by slot
   * @param {'token0' | 'token1'} slot
   * @returns {{address: string, symbol: string, decimals: number}}
   */
  get(slot) {
    if (slot !== 'token0' && slot !== 'token1') {
      throw new Error(`TokenPair.get: invalid slot '${slot}', must be 'token0' or 'token1'`);
    }
    return slot === 'token0' ? this.token0 : this.token1;
  }

  /**
   * Get the opposite token's metadata
   * @param {'token0' | 'token1'} slot
   * @returns {{address: string, symbol: string, decimals: number}}
   */
  getOpposite(slot) {
    if (slot !== 'token0' && slot !== 'token1') {
      throw new Error(`TokenPair.getOpposite: invalid slot '${slot}', must be 'token0' or 'token1'`);
    }
    return slot === 'token0' ? this.token1 : this.token0;
  }

  /**
   * Get the opposite slot name
   * @param {'token0' | 'token1'} slot
   * @returns {'token0' | 'token1'}
   */
  getOppositeSlot(slot) {
    if (slot !== 'token0' && slot !== 'token1') {
      throw new Error(`TokenPair.getOppositeSlot: invalid slot '${slot}', must be 'token0' or 'token1'`);
    }
    return slot === 'token0' ? 'token1' : 'token0';
  }

  /**
   * Create TokenPair from tokenContracts object (for backward compatibility)
   * @param {Object} tokenContracts - Legacy tokenContracts object
   * @returns {TokenPair}
   */
  static fromTokenContracts(tokenContracts) {
    return new TokenPair(
      {
        address: tokenContracts.addresses?.token0 || tokenContracts.token0?.target,
        symbol: tokenContracts.token0Symbol,
        decimals: tokenContracts.token0Decimals,
      },
      {
        address: tokenContracts.addresses?.token1 || tokenContracts.token1?.target,
        symbol: tokenContracts.token1Symbol,
        decimals: tokenContracts.token1Decimals,
      }
    );
  }
}
