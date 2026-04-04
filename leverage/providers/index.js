// Re-export everything from the modular provider files

// Interfaces
export {
  ILendingProviderManager,
  createMockLendingProviderManager,
} from "./ILendingProviderManager.js";

// Base classes and utilities
export {
  BaseProvider,
  LendingBehavior,
  EarningBehavior,
  applyMixins,
  logProviderTokenPosition,
  createProviderId,
} from "./base.js";

// Aave provider
export { AaveProvider, createAaveProvider } from "./aaveProvider.js";

// Morpho lending provider
export {
  MorphoLendingProvider,
  createMorphoLendingProvider,
  createMorphoLendingProviders,
} from "./morphoLendingProvider.js";

// Morpho earning provider
export {
  MorphoEarningProvider,
  createMorphoEarningProvider,
  createMorphoEarningProviders,
} from "./morphoEarningProvider.js";

// Euler lending provider
export { EulerLendingProvider } from "./eulerProvider.js";

// Euler earning provider
export { EulerEarningProvider } from "./eulerEarningProvider.js";

// Fluid lending provider
export { FluidLendingProvider } from "./fluidLendingProvider.js";

// Manager (implements ILendingProviderManager)
export { LendingProviderManager } from "./manager.js";
