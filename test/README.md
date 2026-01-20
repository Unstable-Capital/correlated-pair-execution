# Test Suite

This directory contains centralized tests for the trading execution system.

## Directory Structure

```
test/
├── unit/                    # Unit tests with mocked dependencies
│   └── targetBps/           # TargetBps slippage method tests
├── integration/             # Integration tests (fork + mocks)
│   └── targetBps/           # Flash loan + targetBps tests
├── e2e/                     # End-to-end smoke tests
└── helpers/                 # Shared test utilities
    ├── mockAggregator.js    # Mock aggregator quotes
    ├── forkUtils.js         # Anvil fork management
    └── testConfig.js        # Test configuration
```

## Existing Tests (Module-Specific)

Tests that are tightly coupled to specific modules remain in their respective directories:

| Location | Description |
|----------|-------------|
| `aggregator/test/` | Aggregator adapter tests, slippage config |
| `leverage/test/aave/` | Aave lending operations |
| `leverage/test/morpho/` | Morpho lending operations |
| `leverage/test/position-errors/` | Position error handling |
| `leverage/flashLoan/test/` | Flash loan executor tests |
| `services/test/` | Signal and position services |

## Running Tests

### Prerequisites

1. **Environment Variables**
   ```bash
   export BASE_RPC="https://mainnet.base.org"
   export PRIVATE_KEY="your-test-wallet-private-key"
   ```

2. **Anvil (for fork tests)**
   ```bash
   # Install Foundry
   curl -L https://foundry.paradigm.xyz | bash
   foundryup
   ```

### Unit Tests

Unit tests run without network access and use mocked dependencies.

```bash
# Run all unit tests
node --test test/unit/**/*.test.js

# Run specific test file
node --test test/unit/targetBps/targetPriceCalculation.test.js
```

### Integration Tests

Integration tests require an Anvil fork running.

```bash
# Terminal 1: Start Anvil fork (note: --gas-price matches Base L2)
anvil --fork-url $BASE_RPC --fork-block-number 12345678 --port 8545 --gas-price 1000000

# Terminal 2: Run integration tests
node --test test/integration/**/*.test.js
```

### E2E Smoke Tests

Smoke tests run against a fork with real aggregator APIs.

```bash
# Start Anvil fork first (with correct gas price for Base L2):
anvil --fork-url $BASE_RPC --port 8545 --gas-price 1000000

# Then run smoke tests:
node test/e2e/smokeTestTargetBps.js
```

## Test Categories

### 1. Unit Tests (`test/unit/`)

- **No network access** - fully mocked
- **Fast execution** - milliseconds
- **Deterministic** - same result every run
- **All edge cases** - easy to create specific scenarios

### 2. Integration Tests (`test/integration/`)

- **Fork + mock aggregator** - real chain state, controlled quotes
- **Tests full flow** - flash loans, lending, swaps
- **Deterministic** - controlled quote prices
- **Good for regression** - catches integration issues

### 3. E2E Smoke Tests (`test/e2e/`)

- **Everything real** - fork + real aggregator APIs
- **Small amounts** - minimize risk
- **Log-based validation** - verify expected behavior
- **Not for CI** - prices change, non-deterministic

## Writing New Tests

### Unit Test Template

```javascript
import { describe, it, beforeEach, mock } from 'node:test';
import assert from 'node:assert';

describe('Feature', () => {
  beforeEach(() => {
    // Setup mocks
  });

  it('should do something', () => {
    // Test
    assert.strictEqual(actual, expected);
  });
});
```

### Integration Test Template

```javascript
import { describe, it, before, after } from 'node:test';
import { startAnvil, stopAnvil } from '../helpers/forkUtils.js';
import { mockAggregatorQuote } from '../helpers/mockAggregator.js';

describe('Integration Feature', () => {
  let anvil;

  before(async () => {
    anvil = await startAnvil();
  });

  after(() => stopAnvil(anvil));

  it('should work end-to-end', async () => {
    mockAggregatorQuote({ price: 1.005 });
    // Test
  });
});
```

## Fork Testing Best Practices

Fork tests run against real on-chain state via Anvil. They're powerful but have unique pitfalls.

### 1. Verify Addresses Before Use

Address configs can have nested structures. Always validate paths exist:

```javascript
// ❌ BAD - assumes path exists
const aavePool = address.base.aavePoolProxy;  // undefined!

// ✅ GOOD - use correct path and validate
const aavePool = address.base.aave?.poolProxy;
if (!aavePool) {
  throw new Error('Aave pool address not configured for base');
}
```

### 2. Check Liquidity Before Borrowing

Fork tests inherit real on-chain state. Borrowing may fail if the market lacks liquidity.
Use GraphQL queries to check available liquidity before attempting borrows:

```javascript
import { loadMorphoPools } from '../leverage/morpho.js';

/**
 * Find a Morpho market with sufficient borrow liquidity
 * @param {Array} markets - Markets from loadMorphoPools
 * @param {BigInt} minLiquidityWei - Minimum required liquidity in wei
 */
function findMarketWithLiquidity(markets, minLiquidityWei) {
  for (const market of markets) {
    // totalSupplyAssets and totalBorrowAssets are strings in wei
    const totalSupply = BigInt(market.totalSupplyAssets || '0');
    const totalBorrow = BigInt(market.totalBorrowAssets || '0');
    const available = totalSupply - totalBorrow;

    if (available >= minLiquidityWei) {
      const availableEth = ethers.formatEther(available);
      console.log(`Found market ${market.id.slice(0, 20)}... with ${availableEth} liquidity`);
      return { market, availableLiquidity: available };
    }
  }
  return null;
}

// In test setup:
const borrowAmount = ethers.parseEther('0.01');  // BigInt in wei
const minLiquidityWei = (borrowAmount * 3n) / 2n;  // 50% buffer using BigInt math

const markets = await loadMorphoPools(ADDRESSES.wstETH, ADDRESSES.WETH, 'base');
const result = findMarketWithLiquidity(markets, minLiquidityWei);

if (!result) {
  console.log('⚠️ Skipping borrow test - no market has sufficient liquidity');
  return;
}

// Safe to borrow from this market
await morpho.borrow(result.market.marketParams, borrowAmount, 0, wallet.address, wallet.address);
```

For Aave, check reserve data:

```javascript
import { aavePoolProxyImplAbi } from '../config/abis/index.js';

async function getAaveLiquidity(provider, poolAddress, asset) {
  const pool = new ethers.Contract(poolAddress, aavePoolProxyImplAbi, provider);
  const reserveData = await pool.getReserveData(asset);

  // availableLiquidity = total aToken supply - total debt
  // For variable debt: reserveData.currentVariableDebt
  return {
    totalLiquidity: reserveData.totalAToken,
    totalDebt: reserveData.currentVariableDebt,
    available: reserveData.totalAToken - reserveData.currentVariableDebt
  };
}
```

### 3. Storage Slot Manipulation for Token Funding

Use `anvil_setStorageAt` to fund wallets with tokens without depending on whales:

```javascript
/**
 * Set ERC20 token balance directly via storage manipulation
 * @param {number} balanceSlot - Storage slot for balances mapping
 *   - Standard ERC20: slot 0
 *   - Proxy contracts (wstETH, etc.): often slot 1
 */
async function setTokenBalance(provider, token, wallet, amount, balanceSlot = 0) {
  // Calculate storage slot: keccak256(abi.encode(wallet, slot))
  const slot = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ['address', 'uint256'],
      [wallet, balanceSlot]
    )
  );

  await provider.send('anvil_setStorageAt', [
    token,
    slot,
    ethers.zeroPadValue(ethers.toBeHex(amount), 32)
  ]);
}

// Usage - note different slots for different tokens:
await setTokenBalance(provider, WETH_ADDRESS, wallet, ethers.parseEther('10'), 0);
await setTokenBalance(provider, WSTETH_ADDRESS, wallet, ethers.parseEther('10'), 1);  // Proxy!
```

**Finding the correct storage slot:**

```javascript
// Discover slot by checking a known whale's balance
async function findBalanceSlot(provider, token, knownHolder, knownBalance) {
  for (let slot = 0; slot < 20; slot++) {
    const storageSlot = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ['address', 'uint256'],
        [knownHolder, slot]
      )
    );
    const value = await provider.send('eth_getStorageAt', [token, storageSlot, 'latest']);
    const storedBalance = BigInt(value);

    if (storedBalance === knownBalance) {
      console.log(`Found balance at slot ${slot}`);
      return slot;
    }
  }
  throw new Error('Could not find balance slot');
}
```

### 4. Verify Anvil Connection Before Tests

```javascript
async function verifyAnvilConnection(provider) {
  try {
    const blockNumber = await provider.getBlockNumber();
    console.log(`Connected to Anvil at block ${blockNumber}`);
    return true;
  } catch (err) {
    console.error('Anvil not running. Start with:');
    console.error('  anvil --fork-url $RPC_URL_BASE --port 8545');
    return false;
  }
}

// In test setup:
if (!await verifyAnvilConnection(provider)) {
  process.exit(1);
}
```

### 5. Use Fresh Wallets Per Test

Avoid state pollution between tests:

```javascript
function createFundedWallet(provider) {
  const wallet = ethers.Wallet.createRandom().connect(provider);

  // Fund with ETH for gas
  await provider.send('anvil_setBalance', [
    wallet.address,
    '0x56BC75E2D63100000'  // 100 ETH
  ]);

  return wallet;
}

// Each test gets isolated state:
it('test 1', async () => {
  const wallet = await createFundedWallet(provider);
  // ... test with fresh wallet
});

it('test 2', async () => {
  const wallet = await createFundedWallet(provider);
  // ... independent of test 1
});
```

### 6. Document RPC Requirements

```javascript
/**
 * Integration test for LendingProviderManager.build()
 *
 * Tests on-chain market discovery and provider selection via Anvil fork.
 * Run: node test/integration/services/LendingProviderManager.test.js
 *
 * Requires:
 * - Anvil fork running on localhost:8545
 * - Start with: anvil --fork-url $RPC_URL_BASE --port 8545 --gas-price 1000000
 */
```

### 7. Set Gas Price to Match Target Chain

Anvil defaults to 1 gwei gas price, but L2s like Base have much lower gas prices (~0.001 gwei). This mismatch causes "insufficient funds for gas" errors even with adequate ETH balances.

**Always set gas price when starting Anvil:**

```bash
# Command line
anvil --fork-url $BASE_RPC --port 8545 --gas-price 1000000  # 0.001 gwei
```

```javascript
// Programmatic startup (forkUtils.js pattern)
const anvil = spawn('anvil', [
  '--fork-url', rpcUrl,
  '--port', port.toString(),
  '--gas-price', '1000000',  // 0.001 gwei - matches Base mainnet
  '--silent',
]);
```

**Why this matters:**
- Base mainnet gas price: ~0.001 gwei (1,000,000 wei)
- Anvil default gas price: 1 gwei (1,000,000,000 wei)
- Difference: 1000x higher gas costs on default Anvil

A transaction estimating 500k gas:
- On Base: ~0.0005 ETH
- On default Anvil: ~0.5 ETH

**Auto-fund wallets on fork for extra safety:**

```javascript
// After Anvil starts, fund test wallet with ETH
if (!useMainnet) {
  await provider.send('anvil_setBalance', [
    wallet.address,
    '0x8AC7230489E80000',  // 10 ETH in hex
  ]);
}
```

### Common Fork Test Pitfalls

| Issue | Cause | Solution |
|-------|-------|----------|
| "insufficient funds for gas" | Anvil default gas price (1 gwei) vs L2 (~0.001 gwei) | Use `--gas-price 1000000` when starting Anvil |
| "insufficient liquidity" | Market has no funds to borrow | Check liquidity via GraphQL before borrowing |
| "nonce too low" | Ethers.js caches nonces after snapshot/revert | Restart Anvil instead of using snapshots |
| Token balance not changing | Wrong storage slot for proxy contracts | Find correct slot using known whale balance |
| "execution reverted" | Address path returns undefined | Validate address configs before use |
| Flaky tests | On-chain state varies by fork block | Pin fork block or check state before assertions |
