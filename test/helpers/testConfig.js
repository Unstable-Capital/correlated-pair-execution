/**
 * Test Configuration
 *
 * Centralized configuration for all tests.
 */

export const TEST_CONFIG = {
  // Chain configuration
  chain: 'base',
  rpcUrl: process.env.RPC_URL_BASE || process.env.BASE_RPC || 'http://localhost:8545',
  forkBlockNumber: process.env.FORK_BLOCK || 'latest',

  // Test wallet (use a dedicated test wallet!)
  // Can use WALLETS_JSON file or PRIVATE_KEY directly
  privateKey: process.env.PRIVATE_KEY,
  walletsJson: process.env.WALLETS_JSON,
  defaultWalletIndex: 3, // Wallet that owns the flash loan executor

  // Flash loan executor (from .env)
  flashLoanExecutorAddress: process.env.FLASH_LOAN_EXECUTOR_ADDRESS,

  // Token addresses (Base)
  tokens: {
    WETH: '0x4200000000000000000000000000000000000006',
    wstETH: '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452',
    USDC: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    cbETH: '0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22',
  },

  // Token decimals
  decimals: {
    WETH: 18,
    wstETH: 18,
    USDC: 6,
    cbETH: 18,
  },

  // Test amounts (small for safety)
  testAmounts: {
    WETH: '0.001',      // ~$3
    wstETH: '0.001',    // ~$3.5
    USDC: '5',          // $5
  },

  // TargetBps test scenarios
  // executionSignalBpsDiff is relative to signal: positive = stricter, negative = looser
  // For BPS mode: effectiveBps = signalBps + executionSignalBpsDiff
  targetBpsScenarios: {
    standard: {
      meanPrice: 1.0,
      signalBps: 50,
      executionSignalBpsDiff: -20, // Execute at 30 bps from mean (50 - 20)
    },
    tight: {
      meanPrice: 1.0,
      signalBps: 20,
      executionSignalBpsDiff: -10, // Execute at 10 bps from mean (20 - 10)
    },
    wide: {
      meanPrice: 1.0,
      signalBps: 100,
      executionSignalBpsDiff: -25, // Execute at 75 bps from mean (100 - 25)
    },
  },

  // Anvil configuration
  anvil: {
    port: 8545,
    host: 'localhost',
  },
};

/**
 * Get provider URL for tests
 */
export function getProviderUrl() {
  return `http://${TEST_CONFIG.anvil.host}:${TEST_CONFIG.anvil.port}`;
}

/**
 * Validate test environment
 */
export function validateTestEnv(requireExecutor = false) {
  const errors = [];
  const warnings = [];

  if (!process.env.RPC_URL_BASE && !process.env.BASE_RPC) {
    errors.push('RPC_URL_BASE or BASE_RPC environment variable not set');
  }

  if (!process.env.PRIVATE_KEY && !process.env.WALLETS_JSON) {
    warnings.push('PRIVATE_KEY or WALLETS_JSON not set (needed for execution tests)');
  }

  if (requireExecutor && !process.env.FLASH_LOAN_EXECUTOR_ADDRESS) {
    errors.push('FLASH_LOAN_EXECUTOR_ADDRESS not set (required for flash loan tests)');
  }

  if (errors.length > 0) {
    console.error('Test environment validation failed:');
    errors.forEach(e => console.error(`  - ${e}`));
    return false;
  }

  if (warnings.length > 0) {
    console.warn('Test environment warnings:');
    warnings.forEach(w => console.warn(`  - ${w}`));
  }

  return true;
}

/**
 * Get RPC URL for tests
 */
export function getRpcUrl() {
  return process.env.RPC_URL_BASE || process.env.BASE_RPC || 'http://localhost:8545';
}

export default TEST_CONFIG;
