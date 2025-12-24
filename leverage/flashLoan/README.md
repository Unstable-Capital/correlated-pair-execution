# Flash Loan Leverage/Deleverage

Atomic leverage and deleverage operations using flash loans.

## Overview

This module provides:
- **0% fee flash loans** via Balancer or Morpho
- **Atomic execution** - entire leverage/deleverage in one transaction
- **Aggregator integration** - uses existing swap infrastructure for best rates
- **Multi-protocol support** - works with Aave and Morpho lending

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                     JS Layer (Off-chain)                     │
├─────────────────────────────────────────────────────────────┤
│  quoteHelper.js     - Get optimized swap quotes             │
│  executor.js        - Contract interaction wrapper          │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                  Solidity (On-chain)                         │
├─────────────────────────────────────────────────────────────┤
│  FlashLoanExecutor.sol                                       │
│    ├── Flash loan from Balancer/Morpho (0% fee)             │
│    ├── Swap via DEX aggregator (KyberSwap, Odos, etc.)      │
│    └── Supply/Borrow from Aave/Morpho                        │
└─────────────────────────────────────────────────────────────┘
```

## Testing Steps

### Phase 0: Fork Testing (Recommended First!)

Test the entire flow on a local fork of Base mainnet. **No real funds required.**

```bash
# Terminal 1: Start Anvil fork (downloads state on-demand, very fast)
anvil --fork-url https://mainnet.base.org --port 8545

# Terminal 2: Run the fork test
node leverage/flashLoan/test/forkTest.js
```

This will:
1. Deploy FlashLoanExecutor to the local fork
2. Set up credit delegation
3. Fetch a real swap quote from KyberSwap
4. Execute the flash loan leverage
5. Verify the Aave position was created

Uses Anvil's test account with 10,000 fake ETH - zero real funds needed.

### Phase 1: Quote Testing (No Contract Required)

Test the aggregator integration without deploying anything:

```bash
# Test quote fetching
node leverage/flashLoan/test/testFlashLoan.js quote

# Test multiple token pairs
node leverage/flashLoan/test/testFlashLoan.js pairs

# Simulate full leverage operation
node leverage/flashLoan/test/testFlashLoan.js simulate
```

**Expected output for `quote`:**
- Quotes from multiple aggregators (KyberSwap, Odos, etc.)
- Comparison table showing output amounts and gas costs
- Best quote selected with contract-ready parameters

### Phase 2: Contract Deployment

#### Prerequisites
1. Install Foundry: `curl -L https://foundry.paradigm.xyz | bash`
2. Initialize Foundry in the project: `forge init --no-commit`

#### Install Dependencies
```bash
# Create lib directory for Foundry dependencies
mkdir -p lib

# Install OpenZeppelin
forge install OpenZeppelin/openzeppelin-contracts --no-commit

# Install Balancer interfaces (optional, for types)
forge install balancer/balancer-v2-monorepo --no-commit
```

#### Compile Contract
```bash
forge build
```

#### Deploy to Testnet First (Recommended)
```bash
# Deploy to Base Sepolia testnet
forge create \
  --rpc-url https://sepolia.base.org \
  --private-key $PRIVATE_KEY \
  leverage/flashLoan/contracts/FlashLoanExecutor.sol:FlashLoanExecutor \
  --constructor-args \
    0xBA12222222228d8Ba445958a75a0704d566BF2C8 \  # Balancer Vault
    0x... \  # Aave Pool (testnet address)
    0x... \  # Morpho Blue (testnet address)
```

#### Deploy to Mainnet
```bash
# Deploy to Base mainnet
forge create \
  --rpc-url https://mainnet.base.org \
  --private-key $PRIVATE_KEY \
  leverage/flashLoan/contracts/FlashLoanExecutor.sol:FlashLoanExecutor \
  --constructor-args \
    0xBA12222222228d8Ba445958a75a0704d566BF2C8 \  # Balancer Vault
    0xA238Dd80C259a72e81d7e4664a9801593F98d1c5 \  # Aave Pool
    0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb     # Morpho Blue
```

### Phase 3: Contract Testing

1. **Update config** in `test/testFlashLoan.js`:
```javascript
const CONFIG = {
  // ... other config
  executorAddress: '0x...', // Your deployed contract address
};
```

2. **Verify contract info**:
```bash
node leverage/flashLoan/test/testFlashLoan.js simulate
```

3. **Execute small test transaction**:
```bash
# Start with very small amount (0.001 ETH)
node leverage/flashLoan/test/testFlashLoan.js execute
```

### Phase 4: Integration Testing

Test with your existing position:

```javascript
import { FlashLoanExecutor, FlashLoanProvider, LendingProtocol } from './leverage/flashLoan/executor.js';

const executor = new FlashLoanExecutor(CONTRACT_ADDRESS, signingWallet);

// Execute leverage
await executor.leverage({
  chain: 'base',
  flashLoanProvider: FlashLoanProvider.BALANCER,
  lendingProtocol: LendingProtocol.AAVE,
  borrowToken: WETH_ADDRESS,
  collateralToken: wstETH_ADDRESS,
  flashLoanAmount: ethers.parseEther('1.0').toString(),
  swapMeta: {
    fromDecimals: 18,
    fromSymbol: 'WETH',
    fromPriceUsd: 3000,
    toDecimals: 18,
    toSymbol: 'wstETH',
    toPriceUsd: 3600
  }
});
```

## Known Addresses

### Base Mainnet
| Contract | Address |
|----------|---------|
| Balancer Vault | `0xBA12222222228d8Ba445958a75a0704d566BF2C8` |
| Aave V3 Pool | `0xA238Dd80C259a72e81d7e4664a9801593F98d1c5` |
| Morpho Blue | `0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb` |
| WETH | `0x4200000000000000000000000000000000000006` |
| wstETH | `0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452` |

### Arbitrum Mainnet
| Contract | Address |
|----------|---------|
| Balancer Vault | `0xBA12222222228d8Ba445958a75a0704d566BF2C8` |
| Aave V3 Pool | `0x794a61358D6845594F94dc1DB02A252b5b4814aD` |

## Troubleshooting

### "SwapFailed" error
- Check that the swap calldata is for the correct recipient (contract address)
- Verify slippage is not too tight
- Try a different aggregator

### "InsufficientOutput" error
- Increase slippage tolerance
- Check for price movement between quote and execution

### "InvalidFlashLoanCaller" error
- Flash loan callback is being called by wrong address
- Verify Balancer Vault / Morpho Blue addresses are correct

## Security Considerations

1. **Owner-only**: All execution functions are restricted to contract owner
2. **Reentrancy protection**: Uses OpenZeppelin's ReentrancyGuard
3. **Slippage protection**: Validates minimum output from swaps
4. **No token storage**: Contract doesn't hold tokens between transactions

## Future Enhancements

- [ ] Hook into existing `leverage()` / `deleverage()` functions with `useFlashLoan` flag
- [ ] Add Morpho flash loan support (currently Balancer only tested)
- [ ] Gas estimation for flash loan operations
- [ ] Support for partial leverage/deleverage
