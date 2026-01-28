# Trading Execution Code Standards

## Philosophy
For trading applications, **precision and explicit failure are non-negotiable**. Silent failures cause financial loss.

1. **Fail Fast, Fail Loud** - Throw errors, never use silent defaults
2. **Single Type per Context** - Minimize type conversions
3. **No Silent Nulls** - Every null must be intentional
4. **Explicit Over Clever** - Clarity over brevity
5. **Idempotent Operations** - Safe to retry without side effects
6. **State Awareness** - Know valid vs error states before acting

---

## Quick Reference

### Types
| Data | Type | Example |
|------|------|---------|
| On-chain amounts (wei) | BigInt | `1234567890n` |
| Contract params | String | `"1234567890"` |
| USD/percentages/ratios | Number | `1234.56` |
| Protocol constants | Number | `RAY = 1e27`, `WAD = 1e18` |

**Rule**: Convert at boundaries only, never mid-logic.

```javascript
// ❌ BAD
const net = (Number(collateral) - Number(debt)).toString();
const usd = Number(net) * price;

// ✅ GOOD
const collateral = Number(ethers.formatUnits(raw, decimals));
const net = collateral - debt;  // Stay in Number
```

**Protocol constants**: Define once, use consistently.
```javascript
const RAY = 1e27;  // Aave ray units
const WAD = 1e18;  // Standard 18 decimals
const supplyApy = Number(liquidityRate) / RAY;
```

---

### Numeric Precision

| Context | Precision | Example |
|---------|-----------|---------|
| Trade execution | Full (BigInt/string) | `ethers.parseUnits(amount, decimals)` |
| Intermediate calcs | Keep all digits | `collateral * price` (no rounding) |
| USD display | 2-4 decimals | `$1234.56` |
| Percentages | 2-4 decimals | `85.50%` |
| Token display | 6-8 decimals | `1.234567 WETH` |

**Rule 1: Round ONLY at display, never mid-calculation**
```javascript
// ❌ BAD - rounding mid-calculation
const step1 = (collateral * price).toFixed(2);
const step2 = Number(step1) * ltv;  // Error compounds!

// ✅ GOOD - full precision until display
const maxBorrow = collateral * price * ltv;  // Full precision
console.log(`Max borrow: $${maxBorrow.toFixed(2)}`);  // Round for display
```

**Rule 2: Division last**
```javascript
// ❌ BAD - early division loses precision
const pricePerUnit = totalValue / totalUnits;
const userValue = pricePerUnit * userUnits;

// ✅ GOOD - multiply first, divide last
const userValue = (totalValue * userUnits) / totalUnits;
```

**Rule 3: Use epsilon for comparisons**
```javascript
// ❌ BAD - floating point equality unreliable
if (currentLtv === targetLtv) { ... }

// ✅ GOOD - tolerance-based comparison
const LTV_TOLERANCE = 0.001;  // 0.1%
if (Math.abs(currentLtv - targetLtv) < LTV_TOLERANCE) { ... }
```

**Rule 4: Match token decimals for contract calls**
```javascript
// parseUnits takes STRING, not Number - use toFixed() to convert
const borrowAmountWei = ethers.parseUnits(
  amount.toFixed(tokenDecimals),  // "1.234567" for 6 decimals (USDC)
  tokenDecimals                    // 6 for USDC, 18 for WETH
);  // Returns BigInt
```

**Rule 5: Preserve raw wei for exact-match contract calls**

When position data originates from on-chain queries and will be used in contract calls that must match exact on-chain state (e.g., swap amounts that must equal actual balance):

```javascript
// Provider: store raw wei alongside formatted values
return {
  token0: {
    collateral: ethers.formatUnits(collateralWei, decimals),  // for display/math
    collateralWei: collateralWei.toString(),                   // for contracts
  }
};

// Consumer: use raw wei for contract calls
const amount = BigInt(position.collateralWei);  // ✅ Exact - no precision loss

// ❌ BAD - Number round-trip loses precision for large values
const amount = ethers.parseUnits(String(position.collateral), decimals);
```

Note: `toFixed()` (Rule 4) is safe for computed values with buffers/slippage. Use raw wei (Rule 5) when the contract call must match exact on-chain state.

---

### Null Handling

**No defensive coalescing on required data:**
```javascript
// ❌ BAD
const price = position.token0?.price ?? 0;

// ✅ GOOD
if (position.token0?.price == null) {
  throw new MissingDataError('token0 price required', { position });
}
const price = position.token0.price;
```

**Limit optional chaining to 1 level:**
```javascript
// ❌ BAD
const id = this.markets?.best?.token0?.id;

// ✅ GOOD - validate each level
if (!this.markets) throw new StateError('Markets not initialized');
if (!this.markets.best) throw new StateError('Best markets not calculated');
const id = this.markets.best.token0.id;
```

---

### Error Handling

**Use custom errors with context:**
```javascript
throw new InsufficientCollateralError('Insufficient collateral', {
  required: requiredCollateral,
  available: collateralValue,
  token: 'token0'
});
```

**Catch at boundaries, not in logic:**
```javascript
// ❌ BAD - catch inside calculation
function calc(pos) {
  try { return pos.debt / pos.collateral; }
  catch { return 0; }
}

// ✅ GOOD - validate, let it throw, catch at boundary
function calc(pos) {
  if (pos.collateral === 0) throw new ValidationError('Zero collateral');
  return pos.debt / pos.collateral;
}
```

**Structured logging:**
```javascript
// Format: [Module:Submodule] Action: message
console.error('[Aave:Supply] Failed:', { error: e.message, context: e.context });
```

---

### Validation

**Check denominators before division:**
```javascript
// ❌ BAD
const price = total ? shares / total : 0;

// ✅ GOOD
if (total === 0) throw new PriceError('Cannot divide by zero', { shares, total });
const price = shares / total;
```

**Validate numbers:**
```javascript
if (!Number.isFinite(value)) {
  throw new ValidationError('Value must be finite', { value });
}
```

---

### Async

**Always await contract calls:**
```javascript
// ❌ BAD
tokenContract.approve(spender, amount);

// ✅ GOOD
const tx = await tokenContract.approve(spender, amount);
await tx.wait();
```

**Use Promise.all for independent calls:**
```javascript
const [balance0, balance1] = await Promise.all([
  token0.balanceOf(user),
  token1.balanceOf(user)
]);
```

---

### Retry & Rate Limiting

**Wrap external calls with retry:**
```javascript
await retry(async () => {
  const tx = await token.approve(spender, amount);
  await tx.wait();
}, {
  onRetry: (err, attempt) => console.error(`[Approve] retry ${attempt}:`, err.message)
});
```

**Rate limit RPC calls:**
```javascript
// Use named queues per endpoint
await rateLimiter.execute('mainnet-rpc', () => provider.getBlock());
```

**RPC call placement:**
1. **Read-only calls:**
   - At program start: standalone or multicall, either is fine
   - During trading cycle: if no sequential dependency, **must** batch into multicall (sequential awaits are slow)
2. **Write (stateful) calls:** if approval required, add `approveToken=false` option to skip per-call approval (batch approvals at program start instead)

---

### State Management

**Define valid vs error states explicitly:**
```javascript
const Position = {
  // Error states - require unwinding
  MULTI_MARKET: 'MULTI_MARKET',
  BOTH_DEBT: 'BOTH_DEBT',

  // Valid states - can operate
  NEUTRAL: 'NEUTRAL',
  TOKEN0_LEVERAGED: 'TOKEN0_LEVERAGED',
};

function determinePosition(data) {
  if (hasMultipleMarkets(data)) return Position.MULTI_MARKET;
  // ... validate before returning valid state
}
```

**Check state before action:**
```javascript
// ❌ BAD - act without state check
await leverage(position);

// ✅ GOOD - validate state first
const state = determinePosition(position);
if (isErrorState(state)) {
  throw new StateError('Cannot leverage in error state', { state, position });
}
await leverage(position);
```

---

### Trading Safety

**Slippage bounds:**
```javascript
const SLIPPAGE = {
  min: 0.05,   // 0.05% floor
  max: 2.0,   // 2% ceiling
  default: 0.5
};

if (slippage < SLIPPAGE.min || slippage > SLIPPAGE.max) {
  throw new ValidationError('Slippage out of bounds', { slippage, bounds: SLIPPAGE });
}
```

**Validate swap outputs:**
```javascript
// ❌ BAD - trust quote blindly
const output = await swap(amount);

// ✅ GOOD - validate output vs quote
const output = await swap(amount);
const minExpected = quote * (1 - slippage);
if (output < minExpected) {
  throw new SwapError('Output below minimum', { output, minExpected, slippage });
}
```

**Gas limits:**
- Default: Use fixed gas limits from `config/gas.js` (faster, skips `eth_estimateGas` RPC)
- Set `estimateGas=true` for unknown operations where fixed limits may fail
- New contract write APIs should accept `estimateGas` param and add corresponding fixed limit to `config/gas.js`

```javascript
// config/gas.js - define fixed limits with safety buffer
export const gasLimits = {
  aaveSupply: 2_000_000,
  morphoSupplyVault: 2_000_000,
  approve: 500_000,
};

// Function signature - accept estimateGas param
async function aaveSupply({ ..., estimateGas = false }) {
  const gasLimit = getGasLimit('aaveSupply', estimateGas);
  // gasLimit is null when estimateGas=true (ethers will estimate)
  const txOptions = gasLimit ? { gasLimit } : {};
  const tx = await pool.supply(...args, txOptions);
}
```

---

### Anvil Fork Testing

**Restart Anvil between test scenarios to avoid nonce issues:**

Ethers.js internally caches nonces for wallet addresses. When using Anvil's `evm_snapshot`/`evm_revert`, the blockchain state resets but ethers.js retains the cached nonce, causing "nonce too low" errors.

```javascript
// ❌ BAD - snapshot/revert causes nonce mismatch with ethers.js cache
const snapshot = await provider.send('evm_snapshot', []);
await runTest1();
await provider.send('evm_revert', [snapshot]);  // State resets but nonce cache doesn't!
await runTest2();  // FAILS: "nonce too low"

// ❌ ALSO BAD - fresh provider doesn't help (nonce cached by address, not provider)
const freshProvider = new ethers.JsonRpcProvider(rpcUrl);
const freshWallet = new ethers.Wallet(privateKey, freshProvider);
await runTest2();  // STILL FAILS: nonce cached globally

// ✅ GOOD - restart Anvil entirely for fresh state
async function restartAnvil() {
  execSync('pkill -9 anvil 2>/dev/null');
  await sleep(1000);
  // Note: --gas-price 1000000 (0.001 gwei) matches Base L2 gas prices
  // Without this, Anvil defaults to 1 gwei causing 1000x higher gas costs
  execSync('anvil --fork-url https://mainnet.base.org --port 8545 --gas-price 1000000 --silent &');
  await sleep(4000);
  return new ethers.JsonRpcProvider('http://127.0.0.1:8545');
}

// For multi-scenario tests, restart Anvil before each scenario
for (const testFn of tests) {
  const provider = await restartAnvil();
  const wallet = new ethers.Wallet(privateKey, provider);
  await testFn(wallet);
}
```

---

## Pre-Commit Checklist

### Type Safety
- [ ] No multiple type conversions of same value
- [ ] Protocol constants (RAY, WAD) defined once
- [ ] All numbers validated with `Number.isFinite()`
- [ ] All divisions check for zero denominator
- [ ] No `.toFixed()` mid-calculation (only at display)
- [ ] Contract amounts use correct token decimals

### Null/Error Handling
- [ ] No optional chaining deeper than 1 level
- [ ] No nullish coalescing (`??`, `||`) on required data
- [ ] Errors use custom classes with context
- [ ] Required parameters throw if null
- [ ] No try-catch inside calculation logic

### Async & External Calls
- [ ] All contract calls awaited
- [ ] External calls wrapped with retry
- [ ] RPC calls rate-limited
- [ ] Errors logged with structured context
- [ ] Contract write APIs accept `estimateGas` param with fixed limit in `config/gas.js`

### Trading Safety
- [ ] Position state validated before action
- [ ] Slippage within defined bounds
- [ ] Swap outputs validated against quotes

### Testing
- [ ] Anvil fork tests restart Anvil between scenarios (not just snapshot/revert)
- [ ] No snapshot/revert with ethers.js (nonce caching issue)
