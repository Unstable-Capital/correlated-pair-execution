/**
 * Pool adapter registry.
 *
 * Factory function that creates the appropriate pool adapter based on DEX type.
 */
import { UniswapV3PoolAdapter } from './uniswapV3.js';
import { AerodromeSlipstreamPoolAdapter } from './aerodromeSlipstream.js';
import { CurvePoolAdapter } from './curve.js';
import { FluidPoolAdapter } from './fluid.js';

/**
 * Create a pool adapter for the given DEX type.
 *
 * @param {string} dex - DEX type: 'uniswap-v3', 'curve', 'fluid-dex'
 * @param {Object} [opts={}] - Adapter-specific options
 * @param {string} [opts.token0Address] - Token0 address (required for curve)
 * @param {string} [opts.token1Address] - Token1 address (required for curve)
 * @param {number} [opts.token0Decimals] - Token0 decimals (required for curve, fluid-dex)
 * @param {number} [opts.token1Decimals] - Token1 decimals (required for curve, fluid-dex)
 * @param {Object} [opts.coinMapping] - Curve coin index → token slot mapping (optional)
 * @returns {IPoolAdapter}
 */
export function createPoolAdapter(dex, opts = {}) {
  switch (dex) {
    case 'uniswap-v3':
    case 'pancakeswap-v3':
      return new UniswapV3PoolAdapter();

    case 'aerodrome-slipstream':
      return new AerodromeSlipstreamPoolAdapter();

    case 'curve':
      return new CurvePoolAdapter(
        opts.token0Address,
        opts.token1Address,
        opts.token0Decimals,
        opts.token1Decimals,
        opts.coinMapping,
        opts.poolVariant
      );

    case 'fluid-dex':
      return new FluidPoolAdapter(
        opts.token0Decimals,
        opts.token1Decimals
      );

    default:
      throw new Error(`Unknown DEX type: ${dex}. Valid types: uniswap-v3, aerodrome-slipstream, pancakeswap-v3, curve, fluid-dex`);
  }
}
