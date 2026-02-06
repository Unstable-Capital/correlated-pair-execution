/**
 * Quote Comparison Module
 *
 * Provides utilities for fetching, comparing, and ranking aggregator quotes.
 */

export { raceToThreshold, MIN_QUOTES_THRESHOLD } from './raceToThreshold.js';
export {
  calculateSingleQuoteNetValue,
  calculateQuoteNetValues,
  getQuoteNetValue,
  sortQuotesByNetValue,
  findWouldBeRank,
  formatQuoteForLog,
  logQuoteComparison,
  logLateQuote,
} from './quoteProcessor.js';
