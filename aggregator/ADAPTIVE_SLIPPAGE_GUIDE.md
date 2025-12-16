# Adaptive Slippage System - Usage Guide

## Overview

The adaptive slippage system automatically:
1. Uses baseline slippage from config file per token pair
2. Adjusts slippage based on historical adapter success rates
3. Compares quotes accounting for historical actual slippage
4. Logs all swap executions to a persistent JSON file
5. Learns and improves over time using EWMA (Exponentially Weighted Moving Average)

---

## File Structure

```
aggregator/
├── slippageConfig.js          # Config loader
├── slippageHistory.js         # History manager with EWMA tracking
├── swapUtils.js               # Updated executeSwap with adaptive slippage
├── config/
│   └── slippageConfig.csv     # Baseline slippage per token pair
└── data/
    └── slippage-history.json  # Persistent history (auto-created)
```

---

## 1. Configure Baseline Slippage

Edit `config/slippageConfig.csv`:

```csv
chain,fromToken,toToken,fromSymbol,toSymbol,baselineSlippage,notes
base,0x4200000000000000000000000000000000000006,0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913,WETH,USDC,0.3,WETH to USDC on Base
base,0x4200000000000000000000000000000000000006,0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452,WETH,wstETH,0.2,WETH to wstETH on Base
```

**Format:**
- `chain`: Network (base, ethereum, arbitrum, etc.)
- `fromToken`: Source token address (lowercase)
- `toToken`: Destination token address (lowercase)
- `fromSymbol`: Human-readable source token symbol
- `toSymbol`: Human-readable destination token symbol
- `baselineSlippage`: Initial slippage percentage (e.g., 0.3 = 0.3%)
- `notes`: Optional description

---

## 2. Slippage Adjustment Parameters

In `aggregator/swapUtils.js`:

```javascript
const SLIPPAGE_ADJUSTMENT = {
  multiplier: 1.5,              // Multiplier for slippage adjustment
  successRateHigh: 0.95,        // Above this, can try tighter slippage
  successRateLow: 0.88,         // Below this, need more slippage
  minSlippage: 0.05,            // Minimum 0.05%
  maxSlippage: 2.0              // Maximum 2.0%
};
```

**How it works:**
- If adapter success rate < 88%: `slippage *= 1.5` (increase)
- If adapter success rate > 95%: `slippage /= 1.5` (decrease)
- Bounded between 0.05% and 2.0%

---

## 3. Using executeSwap

### Basic Usage (Uses Config)

```javascript
import { executeSwap } from './aggregator/swapUtils.js';

const result = await executeSwap(
  'base',                        // chain
  '0x4200...0006',              // fromToken (WETH)
  '0x8335...2913',              // toToken (USDC)
  '30000000000000',             // amount (wei)
  signingWallet,                // signer
  null,                         // protocols: null = all adapters
  null,                         // slippage: null = use config file
  false,                        // removeApproval
  true,                         // approveToken
  {                             // metadata (optional)
    fromSymbol: 'WETH',
    toSymbol: 'USDC',
    fromDecimals: 18,
    toDecimals: 6,
    fromPriceUsd: 3087,
    toPriceUsd: 1,
    nativeTokenPriceUsd: 3087   // For gas accounting (or omit to fetch from Chainlink)
  }
);
```

### Override Slippage

```javascript
const result = await executeSwap(
  'base',
  fromToken,
  toToken,
  amount,
  signingWallet,
  null,      // protocols: null = all
  0.5,       // slippage: 0.5% (overrides config)
  false,
  true,
  meta
);
```

### Use Specific Adapters

```javascript
const result = await executeSwap(
  'base',
  fromToken,
  toToken,
  amount,
  signingWallet,
  ['odos', 'kyberswap'],  // Only use Odos and KyberSwap
  null,                   // Use config slippage
  false,
  true,
  meta
);
```

---

## 4. Quote Comparison with Historical Adjustment

The system now compares **net expected output** instead of raw quoted output:

```
Net Output = (Quoted Output × (1 - Historical Actual Slippage%)) - Gas Cost
```

**Example logs:**

```
[Swap] Quotes comparison (3 received):
───────────────────────────────────────────────────────────────────────────────────────────────
   1. ParaSwap   → 0.088341 USDC      (   $0.09) - Gas:  $0.0004 = Net:    $0.09 [adj: -0.15%]
   2. KyberSwap  → 0.088378 USDC      (   $0.09) - Gas:  $0.0019 = Net:    $0.09
   3. Odos       → 0.088412 USDC      (   $0.09) - Gas:  $0.0028 = Net:    $0.09
───────────────────────────────────────────────────────────────────────────────────────────────
```

The `[adj: -0.15%]` shows the historical slippage adjustment applied to that adapter's quote.

---

## 5. History Tracking

### File Location
```
aggregator/data/slippage-history.json
```

### Structure

```json
{
  "meta": {
    "version": "1.0.0",
    "totalSwaps": 50
  },
  "adapters": {
    "kyberswap": {
      "totalSwaps": 20,
      "successfulSwaps": 19,
      "failedSwaps": 1,
      "ewma": {
        "quotedSlippage": 0.3,
        "actualSlippage": 0.15,      // Historical avg actual slippage
        "successRate": 0.95,          // 95% success rate
        "gasUsedGwei": 150.5
      },
      "tokenPairs": {
        "base:0x4200...0006:0x8335...2913": {
          "swaps": 10,
          "successes": 9,
          "ewma": {
            "actualSlippage": 0.12,   // Token-pair specific
            "successRate": 0.90
          }
        }
      },
      "recent": [
        // Last 10 swaps with full details
      ]
    }
  },
  "tokenPairs": {
    // Global token pair stats across all adapters
  }
}
```

### Viewing Stats

```javascript
import { getSlippageHistoryManager } from './aggregator/slippageHistory.js';

const history = getSlippageHistoryManager();
const stats = history.getStats();

console.log(stats);
// {
//   total: 50,
//   adapters: {
//     kyberswap: {
//       swaps: 20,
//       successes: 19,
//       failures: 1,
//       successRate: "95.0%",
//       avgActualSlippage: "0.150%"
//     },
//     ...
//   }
// }
```

---

## 6. EWMA Learning System

### How EWMA Works

```javascript
// Alpha = 0.1 (default)
// This means: 10% weight to new data, 90% weight to historical data

New EWMA = (0.1 × New Value) + (0.9 × Old EWMA)

// Example:
// Old actualSlippage EWMA: 0.20%
// New swap actual slippage: 0.30%
// New EWMA = 0.1 × 0.30 + 0.9 × 0.20 = 0.21%
```

**Properties:**
- Smooth adaptation (not jumpy)
- Recent swaps have more influence
- Old data never completely forgotten
- Memory efficient (just 3-4 numbers per adapter)

### Adaptation Speed

```javascript
alpha = 0.05  → Very slow, stable (requires ~20 swaps to adapt)
alpha = 0.1   → Balanced (requires ~10 swaps to adapt) ← DEFAULT
alpha = 0.3   → Fast, responsive (requires ~3-4 swaps to adapt)
```

To change: Edit `slippageHistory.js`:
```javascript
instance = new SlippageHistoryManager(0.1); // Change alpha here
```

---

## 7. Automatic Adjustments

### Success Rate Based

```javascript
// ParaSwap success rate: 85% (below 88% threshold)
[Slippage] ParaSwap success rate 85.0% is low, increasing slippage: 0.3% → 0.45%

// KyberSwap success rate: 97% (above 95% threshold)
[Slippage] KyberSwap success rate 97.0% is high, decreasing slippage: 0.3% → 0.20%
```

### Historical Slippage

If an adapter consistently has 0.15% actual slippage when quoted 0.3%, the system:
1. Adjusts **net expected output** down by 0.15% for quote comparison
2. This adapter may rank lower despite higher quoted output
3. Leads to selecting more reliable adapters

---

## 8. Adding New Token Pairs

### Programmatically

```javascript
import { addTokenPairToConfig } from './aggregator/slippageConfig.js';

addTokenPairToConfig({
  chain: 'base',
  fromToken: '0x...',
  toToken: '0x...',
  fromSymbol: 'USDC',
  toSymbol: 'DAI',
  baselineSlippage: 0.1,
  notes: 'Stablecoin pair - low slippage'
});
```

### Manually

Edit `config/slippageConfig.csv` and add a line:
```csv
base,0x...,0x...,USDC,DAI,0.1,Stablecoin pair
```

---

## 9. Best Practices

### Baseline Slippage Guidelines

```javascript
// Stable-to-Stable
USDC → USDT:     0.05% - 0.10%
DAI → USDC:      0.05% - 0.10%

// Blue Chip
WETH → USDC:     0.20% - 0.40%
WETH → wstETH:   0.15% - 0.30%

// Volatile
WETH → ALT:      0.50% - 1.00%
ALT → ALT:       1.00% - 2.00%
```

### When to Use What

```javascript
// Use config slippage (null)
executeSwap(..., null, null, ...)  // Best for production, learns over time

// Use specific slippage
executeSwap(..., null, 0.5, ...)   // When you have specific requirements

// Use specific adapters
executeSwap(..., ['odos'], null, ...)  // When testing or preferring specific DEX
```

### Monitoring

Check history file periodically:
```bash
cat aggregator/data/slippage-history.json | jq '.adapters | to_entries[] | {name: .key, success_rate: .value.ewma.successRate}'
```

---

## 10. Troubleshooting

### Slippage Too Tight (Many Failures)

**Symptoms:** Success rate < 80%, frequent failures

**Solutions:**
1. Increase baseline in config file
2. Lower `successRateLow` threshold in SLIPPAGE_ADJUSTMENT
3. Increase `multiplier` for faster adjustments

### Slippage Too Loose (Overpaying)

**Symptoms:** Success rate > 98%, large quote vs actual differences

**Solutions:**
1. Decrease baseline in config file
2. Raise `successRateHigh` threshold
3. Let EWMA adapt naturally (takes time)

### History File Growing Large

**Current:** Keeps last 10 swaps per adapter

**To adjust:** Edit `slippageHistory.js`:
```javascript
if (adapterData.recent.length > 10) {  // Change 10 to desired size
  adapterData.recent.shift();
}
```

---

## 11. Example Workflow

### First Swap (No History)

```
1. Load baseline from config: 0.3%
2. No historical data → use 0.3% for all adapters
3. Fetch quotes with 0.3% slippage
4. Compare raw quotes (no adjustment)
5. Execute best quote
6. Record outcome to history
```

### After 10 Swaps

```
1. Load baseline from config: 0.3%
2. Check historical success rates:
   - ParaSwap: 85% (low) → adjust to 0.45%
   - KyberSwap: 95% (good) → keep at 0.3%
   - Odos: 98% (high) → adjust to 0.20%
3. Fetch quotes with adjusted slippage
4. Compare quotes with historical slippage adjustment:
   - KyberSwap quoted 100 USDC, historical slippage 0.15% → expect 99.85 USDC
   - Odos quoted 99.9 USDC, historical slippage 0.05% → expect 99.85 USDC
5. Subtract gas costs from expected amounts
6. Execute best net quote
7. Record outcome to history
8. EWMA updates automatically
```

---

## 12. Advanced: Custom Success Rate Targets

To optimize for different networks or use cases, adjust thresholds:

```javascript
// For Ethereum Mainnet (high gas cost, prefer success)
const SLIPPAGE_ADJUSTMENT = {
  multiplier: 1.5,
  successRateHigh: 0.98,  // Very high bar
  successRateLow: 0.92,   // Higher minimum
  minSlippage: 0.1,
  maxSlippage: 3.0
};

// For L2s (low gas cost, optimize price)
const SLIPPAGE_ADJUSTMENT = {
  multiplier: 1.5,
  successRateHigh: 0.92,  // Lower bar for tightening
  successRateLow: 0.85,   // More aggressive
  minSlippage: 0.05,
  maxSlippage: 1.5
};
```

---

## Summary

The adaptive slippage system:
- ✅ Starts with user-configured baselines
- ✅ Learns from every swap execution
- ✅ Adjusts per adapter based on success rates
- ✅ Accounts for historical actual slippage in quote comparison
- ✅ Automatically tightens/loosens slippage over time
- ✅ Persistent across program restarts
- ✅ No user intervention needed after initial config

**Result:** Better execution prices with maintained reliability!
