# Simulation Pipeline

## Quick Start

```bash
# 1. Fetch swap history for a pair
node simulation/collectRaw/fetchHistory.js --pair mainnet:curve:0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7

# 2. Fetch exchange rates for yield-bearing tokens (requires archive RPC)
node simulation/collectRaw/fetchExchangeRates.js --start-block 18850000 --end-block 24682000

# 3. Run simulation (auto-discovers all pairs from cached data)
node simulation/runSimulation/runSimulation.js

# 4. Generate plots
python3 simulation/plot/plotSimulation.py simulation_output/<timestamp>_sim
```

## Folder Structure

```
simulation/
├── collectRaw/                    # Data collection
│   ├── fetchHistory.js            #   CLI: fetch swap history per pool
│   ├── fetchExchangeRates.js      #   CLI: fetch yield token exchange rates
│   ├── exchangeRateCache.js       #   rate collection + yield token registry
│   ├── rateLookup.js              #   in-memory rate interpolation (Float64Array)
│   ├── swapCache.js               #   incremental NDJSON swap cache
│   ├── blockCache.js              #   block timestamp cache
│   ├── ISwapHistoryAdapter.js     #   adapter interface
│   ├── uniswapV3.js               #   Uniswap V3 subgraph adapter
│   ├── curve.js                   #   Curve subgraph adapter
│   ├── balancer.js                #   Balancer subgraph adapter
│   └── fluid.js                   #   Fluid DEX eth_getLogs adapter
├── runSimulation/                 # Simulation engine
│   ├── runSimulation.js           #   CLI: auto-discovers pairs, runs TWAP simulation
│   ├── tradeSimulator.js          #   dual state machine (signals + trades)
│   └── summarize.js               #   CSV/JSON/MD output, monthly/quarterly stats
├── plot/                          # Visualization
│   └── plotSimulation.py          #   matplotlib 4-panel charts
├── snapshots/
│   ├── history/                   #   cached swap NDJSON + meta.json per pool
│   └── rates/                     #   cached exchange rate NDJSON per token
└── fees/                          # Fee adjustment
    ├── feeProvider.js             #   fetch pool fees (Curve, Fluid)
    └── feeAdjuster.js             #   directional mid-price fee correction
```

## Data Model

### Swap Cache (`snapshots/history/`)

Each pool has a pair of files: `{chain}_{dex}_{pool}_swaps.ndjson` + `.meta.json`.

**meta.json fields:**
- `tokenAddresses` — on-chain token0/token1 addresses (ground truth, set at fetch time)
- `tokenSymbols` — resolved symbol names (derived from addresses)
- `tokenDecimals` — token decimal counts
- `oldestBlock` / `newestBlock` — block range of cached data
- `recordCount` — number of swap records

Token addresses are the canonical source of truth for token ordering. They are set by the DEX adapter at fetch time:
- **Uniswap V3**: from `pool.token0()` / `pool.token1()`
- **Fluid DEX**: from `DexResolver.getDexTokens(pool)`
- **Curve**: from the `tokenInfo` passed via discovery snapshot (the adapter's `mapSwapDirection` orients all swaps to match)

### Exchange Rate Cache (`snapshots/rates/`)

One file per yield-bearing token: `mainnet_rate_{TOKEN}.ndjson`. Each line: `{"blockNumber": N, "rate": 1.1534}`. Sampled every 600 blocks via archive Multicall3.

## Pipeline Details

### Step 1: Fetch Swap History

```bash
node simulation/collectRaw/fetchHistory.js --pair <chain>:<dex>:<poolAddress> [--start-block N] [--end-block N]
```

Resolves token info from discovery snapshots. Stores `tokenAddresses`, `tokenSymbols`, and `tokenDecimals` in meta.json. Incremental — re-running extends the cached range.

### Step 2: Fetch Exchange Rates

```bash
node simulation/collectRaw/fetchExchangeRates.js --start-block N --end-block N [--tokens wstETH,rETH,...]
```

Requires archive RPC (`RPC_URL_MAINNET`). Defaults to all 7 yield tokens.

**Yield token registry** (in `exchangeRateCache.js`):

| Token | Contract | Method | Decimals |
|-------|----------|--------|----------|
| wstETH | `0x7f39C581...` | `stEthPerToken()` | 18 |
| rETH | `0xae78736C...` | `getExchangeRate()` | 18 |
| rsETH | `0x03c68933...` (Chainlink) | `latestRoundData()` | 18 |
| osETH | `0x2A261e60...` | `convertToAssets(1e18)` | 18 |
| sUSDe | `0x9D39A5DE...` | `convertToAssets(1e18)` | 18 |
| syrupUSDC | `0x80ac24aA...` | `convertToAssets(1e6)` | 6 |
| LBTC | `0xb415eAA3...` (Chainlink) | `latestRoundData()` | 8 |

To add a new yield token: add an entry to `RATE_TOKENS` in `exchangeRateCache.js` with the contract address, method, and decimals. Re-run the fetch. The simulation will automatically detect and apply it.

### Step 3: Run Simulation

```bash
node simulation/runSimulation/runSimulation.js [options]
```

**Auto-discovers pairs** from `snapshots/history/*.meta.json`. No config file needed. Token symbols are resolved from stored `tokenAddresses` via on-chain `symbol()` calls (cached). Falls back to stored `tokenSymbols` for legacy meta files.

**Options:**
- `--pools 0xbebc,0xe080` — filter to specific pool address prefixes
- `--window-days 7,14,30` — TWAP windows (default: 14)
- `--threshold-bps 5,10` — signal thresholds (default: 10)
- `--exec-delays 0,1,2` — execution delays in blocks (default: 1)
- `--no-plots` — skip plot data generation

**Detrending:** For yield-bearing tokens (matched against `RATE_TOKENS` registry by symbol), applies `detrendedRatio = rawMid * (r1 / r0)` before `invertPrice`, where `r0`/`r1` are exchange rates interpolated at each swap block. Non-yield tokens use rate = 1.0. Intersection clipping restricts analysis to blocks covered by rate data.

**Fee correction:** For Curve and Fluid pools, fetches pool fee rates at startup and applies directional mid-price correction based on swap direction (`token0Amount` sign).

**Validation:** If a yield token is detected but its rate file is missing, the simulation errors with the exact `fetchExchangeRates.js` command to run.

### Step 4: Plot

```bash
python3 simulation/plot/plotSimulation.py simulation_output/<timestamp>_sim [--dpi 300]
```

Generates 4-panel PNGs: ratio/TWAP chart + 3 monthly stats tables (overall, short, long).

## Output

Each run produces `simulation_output/{timestamp}_sim/` containing:
- `strategy_summary_all.csv` — one row per pair/config
- `quarterly_summary.csv` + `quarterly_summary.md` — per-pair quarterly breakdown
- `{chain}_{dex}_{token0}_{token1}/{window}/` — per-pair trade CSVs, signal CSVs, plot PNGs
