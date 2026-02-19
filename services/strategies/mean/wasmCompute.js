/**
 * WASM compute module loader for statistics computation.
 *
 * Loads the Rust-compiled WASM module that provides:
 * - compute_stats_fast: O(n) sum loop for skipOutlierRemoval + BPS mode
 * - compute_stats_mad: Full MAD outlier removal (quickselect + z-threshold)
 *
 * The wasm-pack generated module loads synchronously on import.
 * Call initWasm() once at startup; use getWasm() in hot paths.
 */

let wasmModule = null;

export async function initWasm() {
  if (wasmModule) return wasmModule;
  const wasm = await import('../../../wasm/compute-stats/pkg/compute_stats.js');
  wasmModule = wasm;
  return wasm;
}

export function getWasm() {
  if (!wasmModule) throw new Error('WASM not initialized — call initWasm() first');
  return wasmModule;
}
