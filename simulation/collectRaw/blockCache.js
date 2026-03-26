/**
 * Re-export from shared block cache module.
 * Simulation and production now share the same subgraph-first block timestamp cache.
 * Cache files stored in raw_data/ (shared location).
 */
export { ensureBlocksCached, getBlockTimestamp } from '../../services/rawDataCache/blockCache.js';
