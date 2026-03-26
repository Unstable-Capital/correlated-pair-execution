/**
 * Base interface for DEX pool swap event adapters.
 *
 * Each adapter knows how to:
 * - Provide the ABI fragment for its pool's swap event
 * - Parse the swap event args into a normalized swap object
 * - Fetch historical swap data (from subgraph or eth_getLogs)
 *
 * Normalized swap object shape (live events):
 *   { sender, recipient, amount0, amount1, sqrtPriceX96, liquidity, tick, midPrice }
 *
 * For Uniswap V3, sqrtPriceX96/liquidity/tick are native values and midPrice is null
 * (DataStore computes it from sqrtPriceX96).
 * For non-Uniswap adapters, sqrtPriceX96/liquidity/tick are set to '0' and midPrice
 * is computed directly from the swap amounts.
 */
export class IPoolAdapter {
  /**
   * ABI fragment(s) for the swap event. Used to create the ethers Contract.
   * @returns {Array} ethers-compatible ABI array (JSON or human-readable)
   */
  get eventAbi() {
    throw new Error('IPoolAdapter.eventAbi is abstract — subclass must implement');
  }

  /**
   * Event name to subscribe to on the Contract.
   * @returns {string}
   */
  get eventName() {
    return 'Swap';
  }

  /**
   * Protocol name for cache file paths. Used in rawDataPath(chain, protocol, poolAddress).
   * Must be stable across versions (changing it orphans existing cache files).
   * @returns {string} e.g. 'uniswap', 'curve', 'aerodrome-slipstream', 'fluid-dex'
   */
  get historyProtocol() {
    throw new Error('IPoolAdapter.historyProtocol is abstract — subclass must implement');
  }

  /**
   * Whether this adapter needs an ethers Provider for historical fetch (eth_getLogs).
   * Subgraph-based adapters return false; eth_getLogs-based adapters return true.
   * @returns {boolean}
   */
  get needsProvider() {
    return false;
  }

  /**
   * Parse the raw event args into a normalized swap object.
   * Called with the spread args from ethers' event listener:
   *   pool.on(eventName, (...args) => adapter.parseSwapEvent(...args))
   *
   * @param  {...any} args - Event arguments (positional, last arg is the ethers Event/Log)
   * @returns {{ sender: string, recipient: string, amount0: string, amount1: string,
   *             sqrtPriceX96: string, liquidity: string, tick: string, midPrice: number|null }}
   */
  parseSwapEvent(...args) {
    throw new Error('IPoolAdapter.parseSwapEvent is abstract — subclass must implement');
  }

  /**
   * Fetch historical swap records for a block range.
   * Called by parallelChunkFetch — each invocation handles one chunk.
   *
   * Records must include an `id` field for dedup (subgraph provides it;
   * eth_getLogs adapters synthesize as `${txHash}-${logIndex}`).
   *
   * @param {string} chain - Chain name ('base', 'mainnet', 'arbitrum')
   * @param {string} poolAddress - Pool contract address
   * @param {number} blockFrom - Start block (inclusive)
   * @param {number} blockTo - End block (inclusive)
   * @param {Object} opts
   * @param {import('ethers').Provider} [opts.provider] - Required if needsProvider is true
   * @param {Object} [opts.tokenInfo] - { token0: { decimals, address, symbol }, token1: { ... } }
   * @returns {Promise<Array<Object>>} - Array of swap records
   */
  async fetchHistoricalSwaps(chain, poolAddress, blockFrom, blockTo, opts) {
    throw new Error('IPoolAdapter.fetchHistoricalSwaps is abstract — subclass must implement');
  }

  /**
   * Max blocks per eth_getLogs call. Override in subclass if the adapter needs
   * tighter limits (e.g., high-volume pools that return too many logs).
   * Only used when getSubgraphUrl() returns null (eth_getLogs path).
   * @returns {number|null} null = use swapCache default (100_000)
   */
  get maxBlocksPerChunk() {
    return null;
  }

  /**
   * Get the subgraph URL for this adapter on a given chain.
   * Used by swapCache to call getIndexerBlock(). Returns null for eth_getLogs adapters.
   * @param {string} chain
   * @returns {string|null}
   */
  getSubgraphUrl(chain) {
    return null;
  }
}
