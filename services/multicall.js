/**
 * Multicall utility for batching on-chain read operations.
 *
 * Uses Multicall3 contract (deployed at same address on all major EVM chains)
 * to batch multiple contract calls into a single RPC request.
 *
 * Benefits:
 * - Reduces RPC calls (N calls -> 1 call)
 * - Atomic snapshot of state (all calls read from same block)
 * - Per-call error handling (one failure doesn't abort others)
 */

import { Contract, Interface } from 'ethers';

// Multicall3 is deployed at this address on all major chains
// https://github.com/mds1/multicall#deployments
const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';

// Minimal ABI for aggregate3 function
const MULTICALL3_ABI = [
  {
    name: 'aggregate3',
    type: 'function',
    stateMutability: 'view',
    inputs: [
      {
        name: 'calls',
        type: 'tuple[]',
        components: [
          { name: 'target', type: 'address' },
          { name: 'allowFailure', type: 'bool' },
          { name: 'callData', type: 'bytes' },
        ],
      },
    ],
    outputs: [
      {
        name: 'returnData',
        type: 'tuple[]',
        components: [
          { name: 'success', type: 'bool' },
          { name: 'returnData', type: 'bytes' },
        ],
      },
    ],
  },
  {
    name: 'getBlockNumber',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: 'blockNumber', type: 'uint256' }],
  },
];

/**
 * Call definition for multicall.
 * @typedef {Object} MulticallCall
 * @property {string} name - Unique identifier for this call (for error reporting)
 * @property {string} target - Contract address to call
 * @property {Interface|Array} abi - Contract ABI or ethers Interface
 * @property {string} method - Method name to call
 * @property {Array} [args=[]] - Method arguments
 * @property {boolean} [allowFailure=true] - Whether to allow this call to fail
 */

/**
 * Result of a multicall operation.
 * @typedef {Object} MulticallResult
 * @property {string} name - Call identifier
 * @property {boolean} success - Whether call succeeded
 * @property {*} [value] - Decoded return value (if success)
 * @property {string} [error] - Error message (if failed)
 * @property {string} [rawData] - Raw return data bytes
 */

/**
 * Summary of multicall results.
 * @typedef {Object} MulticallSummary
 * @property {Array<MulticallResult>} results - All results
 * @property {Object<string, *>} values - Map of name -> decoded value for successes
 * @property {Object<string, string>} errors - Map of name -> error message for failures
 * @property {boolean} allSucceeded - True if all calls succeeded
 * @property {Array<string>} failedNames - Names of failed calls
 * @property {number} blockNumber - Block number at which calls were executed
 */

/**
 * Execute multiple contract read calls in a single RPC request.
 *
 * @param {import('ethers').Provider} provider - Ethers provider
 * @param {Array<MulticallCall>} calls - Calls to execute
 * @param {Object} [options] - Options
 * @param {string} [options.context='Multicall'] - Context for logging
 * @param {boolean} [options.logErrors=true] - Whether to log individual call errors
 * @param {string} [options.multicallAddress] - Override Multicall3 address
 * @param {number} [options.blockTag] - Read at a specific block number (avoids stale "latest" reads after tx confirmation)
 * @returns {Promise<MulticallSummary>} Results summary
 *
 * @example
 * const { values, errors, allSucceeded } = await multicall(provider, [
 *   {
 *     name: 'token0-balance',
 *     target: token0Address,
 *     abi: erc20Abi,
 *     method: 'balanceOf',
 *     args: [userAddress],
 *   },
 *   {
 *     name: 'token1-balance',
 *     target: token1Address,
 *     abi: erc20Abi,
 *     method: 'balanceOf',
 *     args: [userAddress],
 *   },
 *   {
 *     name: 'aave-position',
 *     target: aavePoolAddress,
 *     abi: aavePoolAbi,
 *     method: 'getUserAccountData',
 *     args: [userAddress],
 *   },
 * ], { context: 'Position Fetch' });
 *
 * console.log('Token0 balance:', values['token0-balance']);
 */
export async function multicall(provider, calls, options = {}) {
  const {
    context = 'Multicall',
    logErrors = true,
    multicallAddress = MULTICALL3_ADDRESS,
    blockTag,
    maxBatchSize = 200,
  } = options;

  if (!calls || calls.length === 0) {
    return {
      results: [],
      values: {},
      errors: {},
      allSucceeded: true,
      failedNames: [],
      blockNumber: 0,
    };
  }

  // Build interfaces for each unique ABI
  const interfaces = new Map();
  for (const call of calls) {
    if (!interfaces.has(call.abi)) {
      const iface = call.abi instanceof Interface ? call.abi : new Interface(call.abi);
      interfaces.set(call.abi, iface);
    }
  }

  // Encode call data
  const encodedCalls = calls.map((call) => {
    const iface = interfaces.get(call.abi);
    const callData = iface.encodeFunctionData(call.method, call.args || []);
    return {
      target: call.target,
      allowFailure: call.allowFailure !== false, // Default to true
      callData,
    };
  });

  // Execute multicall — split into batches if exceeding maxBatchSize
  const multicallContract = new Contract(multicallAddress, MULTICALL3_ABI, provider);
  const callOverrides = blockTag != null ? { blockTag } : {};

  let rawResults;
  let blockNumber = 0;
  try {
    if (encodedCalls.length <= maxBatchSize) {
      [rawResults, blockNumber] = await Promise.all([
        multicallContract.aggregate3(encodedCalls, callOverrides),
        blockTag != null ? Promise.resolve(Number(blockTag)) : multicallContract.getBlockNumber(),
      ]);
    } else {
      const batches = [];
      for (let i = 0; i < encodedCalls.length; i += maxBatchSize) {
        batches.push(encodedCalls.slice(i, i + maxBatchSize));
      }
      const batchResults = await Promise.all(
        batches.map(async (batch, idx) => {
          try {
            return await multicallContract.aggregate3(batch, callOverrides);
          } catch (batchErr) {
            if (logErrors) console.error(`[${context}] Batch ${idx + 1}/${batches.length} failed: ${batchErr.message}`);
            return batch.map(() => ({ success: false, returnData: '0x' }));
          }
        })
      );
      rawResults = batchResults.flat();
      blockNumber = blockTag != null ? Number(blockTag) : await multicallContract.getBlockNumber();
    }
  } catch (err) {
    // Multicall itself failed (e.g., contract not deployed, network error)
    console.error(`[${context}] Multicall RPC failed: ${err.message}`);
    throw new Error(`[${context}] Multicall RPC failed: ${err.message}`);
  }

  // Decode results
  const results = [];
  const values = {};
  const errors = {};
  const failedNames = [];

  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    const raw = rawResults[i];
    const iface = interfaces.get(call.abi);

    if (raw.success) {
      try {
        const decoded = iface.decodeFunctionResult(call.method, raw.returnData);
        // If single return value, unwrap from array
        const value = decoded.length === 1 ? decoded[0] : decoded;
        results.push({
          name: call.name,
          success: true,
          value,
          rawData: raw.returnData,
        });
        values[call.name] = value;
      } catch (decodeErr) {
        // Decode failed despite success flag
        const errorMsg = `Decode failed: ${decodeErr.message}`;
        results.push({
          name: call.name,
          success: false,
          error: errorMsg,
          rawData: raw.returnData,
        });
        errors[call.name] = errorMsg;
        failedNames.push(call.name);
        if (logErrors) {
          console.error(`[${context}] ${call.name} decode error: ${errorMsg}`);
        }
      }
    } else {
      // Call failed - try to decode revert reason
      let errorMsg = 'Call reverted';
      try {
        // Try to decode as Error(string) revert
        if (raw.returnData && raw.returnData.length > 10) {
          const errorIface = new Interface(['function Error(string)']);
          const decoded = errorIface.decodeFunctionResult('Error', raw.returnData);
          errorMsg = decoded[0] || 'Call reverted';
        }
      } catch {
        // Couldn't decode revert reason
        errorMsg = raw.returnData?.length > 2
          ? `Call reverted with data: ${raw.returnData.slice(0, 66)}...`
          : 'Call reverted (no data)';
      }

      results.push({
        name: call.name,
        success: false,
        error: errorMsg,
        rawData: raw.returnData,
      });
      errors[call.name] = errorMsg;
      failedNames.push(call.name);

      if (logErrors) {
        console.error(`[${context}] ${call.name} failed: ${errorMsg}`);
      }
    }
  }

  return {
    results,
    values,
    errors,
    allSucceeded: failedNames.length === 0,
    failedNames,
    blockNumber: Number(blockNumber),
  };
}

/**
 * Create a reusable multicall builder for a specific provider.
 * Useful when making multiple multicalls with the same setup.
 *
 * @param {import('ethers').Provider} provider - Ethers provider
 * @param {Object} [defaultOptions] - Default options for all calls
 * @returns {Object} Multicall builder with fluent API
 *
 * @example
 * const mc = createMulticaller(provider, { context: 'Position' });
 *
 * const results = await mc
 *   .add('balance0', token0, erc20Abi, 'balanceOf', [user])
 *   .add('balance1', token1, erc20Abi, 'balanceOf', [user])
 *   .execute();
 */
export function createMulticaller(provider, defaultOptions = {}) {
  const calls = [];

  const builder = {
    /**
     * Add a call to the batch.
     * @param {string} name - Unique identifier
     * @param {string} target - Contract address
     * @param {Interface|Array} abi - Contract ABI
     * @param {string} method - Method name
     * @param {Array} [args=[]] - Method arguments
     * @param {boolean} [allowFailure=true] - Allow this call to fail
     * @returns {Object} Builder for chaining
     */
    add(name, target, abi, method, args = [], allowFailure = true) {
      calls.push({ name, target, abi, method, args, allowFailure });
      return builder;
    },

    /**
     * Add multiple calls at once.
     * @param {Array<MulticallCall>} newCalls - Calls to add
     * @returns {Object} Builder for chaining
     */
    addAll(newCalls) {
      calls.push(...newCalls);
      return builder;
    },

    /**
     * Execute all queued calls.
     * @param {Object} [options] - Override default options
     * @returns {Promise<MulticallSummary>} Results
     */
    async execute(options = {}) {
      const result = await multicall(provider, calls, { ...defaultOptions, ...options });
      calls.length = 0; // Clear for reuse
      return result;
    },

    /**
     * Get current call count.
     * @returns {number}
     */
    get count() {
      return calls.length;
    },

    /**
     * Clear all queued calls.
     * @returns {Object} Builder for chaining
     */
    clear() {
      calls.length = 0;
      return builder;
    },
  };

  return builder;
}

/**
 * Convenience: Batch multiple balanceOf calls.
 *
 * @param {import('ethers').Provider} provider - Ethers provider
 * @param {Array<{name: string, token: string}>} tokens - Token addresses with names
 * @param {string} userAddress - Address to check balances for
 * @param {Object} [options] - Multicall options
 * @returns {Promise<Object<string, bigint>>} Map of name -> balance
 */
export async function batchBalanceOf(provider, tokens, userAddress, options = {}) {
  const erc20BalanceOfAbi = ['function balanceOf(address) view returns (uint256)'];

  const calls = tokens.map(({ name, token }) => ({
    name,
    target: token,
    abi: erc20BalanceOfAbi,
    method: 'balanceOf',
    args: [userAddress],
  }));

  const { values } = await multicall(provider, calls, {
    context: 'BatchBalanceOf',
    ...options,
  });

  return values;
}

// Export the multicall address for reference
export { MULTICALL3_ADDRESS };
