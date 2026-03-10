# Discovery Pipeline — Data Update Guide

The discovery system scans lending protocols, DEX pools, flash loan sources, and cross-DEX APIs to identify viable arbitrage pair candidates. Each step runs independently and writes timestamped intermediate files to `raw/` that are never overwritten. The merge step assembles the latest raw data into a final snapshot.

## Pipeline Overview

```
Step 1: Lending    →  raw/{chain}_{protocol}_{ts}.json    (per protocol)
Step 2: DEX        →  raw/{chain}_dex_{adapter}_{ts}.json  (per DEX)
Step 3: Flash Loan →  raw/{chain}_flash_{ts}.json
Step 4: Cross-DEX  →  raw/{chain}_{source}_{ts}.json       (defillama/dexscreener/gecko)
Step 5: Merge      →  merged/{ts}/{chain}.json              (assembles latest raw data)
Step 6: Report     →  docs/discovery/{chain}-snapshot.md
```

All raw data accumulates in `discovery/snapshots/raw/` with timestamp suffixes. Merge reads the latest file per `{chain}_{type}` key from `raw/` and writes to `merged/{ts}/`. The `--timestamp` flag is optional everywhere (auto-generated if omitted).

## Storage Layout

```
discovery/snapshots/
├── raw/                              ← All intermediate fetches (timestamped, never overwritten)
│   ├── mainnet_aave_20260309_075105.json
│   ├── mainnet_aave_20260310_120000.json   ← newer fetch
│   ├── mainnet_morpho_20260309_075105.json ← still latest
│   └── ...
├── merged/                           ← Assembled snapshots
│   ├── 20260310_120000/
│   │   ├── mainnet.json
│   │   ├── base.json
│   │   └── arbitrum.json
│   └── latest -> 20260310_120000
├── latest -> merged/20260310_120000  ← Top-level compat symlink
└── flash_loan_history.ndjson         ← Append-only time series
```

## Quick Start — Full Update

```bash
CHAIN=mainnet  # or base, arbitrum

# Step 1: Lending (all protocols)
node discovery/run-pipeline.js --chain $CHAIN --protocol all

# Step 2: DEX pools (all adapters)
node discovery/run-pipeline.js --chain $CHAIN --dex all

# Step 3: Flash loan liquidity
node discovery/run-pipeline.js --chain $CHAIN --flash-loan all

# Step 4: Cross-DEX enrichment (optional)
node discovery/run-pipeline.js --chain $CHAIN --cross-dex all

# Step 5: Merge latest raw data into final snapshot
node discovery/run-pipeline.js --chain $CHAIN --merge

# Step 6: Generate markdown report
node discovery/run-pipeline.js --chain $CHAIN --report
```

## Incremental Updates

The key benefit of the modular pipeline: you can re-run any step without re-running others. The old raw data is preserved, and merge always picks the latest.

### Refresh a single lending protocol
```bash
node discovery/run-pipeline.js --chain mainnet --protocol aave

# Re-merge to include it (picks latest aave + latest everything else from raw/)
node discovery/run-pipeline.js --chain mainnet --merge
```

### Add a new DEX adapter
```bash
node discovery/run-pipeline.js --chain mainnet --dex balancer

# Re-merge
node discovery/run-pipeline.js --chain mainnet --merge
```

### Refresh only flash loan data
```bash
node discovery/run-pipeline.js --chain mainnet --flash-loan all
node discovery/run-pipeline.js --chain mainnet --merge
```

### Refresh a single flash loan adapter
```bash
node discovery/run-pipeline.js --chain mainnet --flash-loan spark
node discovery/run-pipeline.js --chain mainnet --merge
```

### Refresh only cross-DEX data
```bash
node discovery/run-pipeline.js --chain mainnet --cross-dex defillama
node discovery/run-pipeline.js --chain mainnet --merge
```

## Step Details

### Step 1: Lending Protocols (`--protocol`)

```bash
node discovery/run-pipeline.js --chain <chain> --protocol <name|all> [--timestamp <ts>]
```

**Prerequisites:** RPC URL configured in `.env` (`RPC_URL_MAINNET`, `RPC_URL_BASE`, `RPC_URL_ARBITRUM`)

**Inputs:** On-chain data via RPC (multicall batches)

**Outputs:** `raw/{chain}_{protocol}_{ts}.json` — array of `LendingMarket` objects with collateral/loan tokens, LTV, liquidation threshold, supply/borrow USD, utilization, APR/APY. Aave and Spark markets include eMode fields (`eModeLtv`, `eModeLiquidationThreshold`, `eModeLabel`) when both tokens share an eMode category.

**Available protocols:**
| Protocol | Name | Chains | Notes |
|----------|------|--------|-------|
| Aave V3 | `aave` | mainnet, base, arbitrum | eMode support |
| Morpho V1 | `morpho` | mainnet, base, arbitrum | |
| Compound V3 | `compound-v3` | mainnet, base, arbitrum | |
| Silo V1 | `silo` | mainnet, base, arbitrum, optimism | |
| Fluid Lending | `fluid` | mainnet, base, arbitrum | |
| SparkLend | `spark` | mainnet | eMode support |
| Sky Lending | `sky` | mainnet | |
| Euler V2 | `euler` | mainnet | |
| Maple | `maple` | mainnet | Supply-only |
| Fira | `fira` | mainnet | Morpho Blue fork (UZR), 0% rate |
| Dolomite | `dolomite` | mainnet, arbitrum | Margin trading, shared pool |

### Step 2: DEX Pools (`--dex`)

```bash
node discovery/run-pipeline.js --chain <chain> --dex <name|all> [--timestamp <ts>]
```

**Prerequisites:** Step 1 must be complete (reads lending data to derive correlated pairs and token prices)

**Inputs:** On-chain pool data via RPC + Balancer API (for Balancer V2/V3)

**Outputs:** `raw/{chain}_dex_{adapter}_{ts}.json` — per-pair pool data with TVL, reserves, fee, activity status

**Available DEX adapters:**
| DEX | Name | Chains |
|-----|------|--------|
| Uniswap V3 | `uniswap-v3` | mainnet, base, arbitrum |
| Uniswap V4 | `uniswap-v4` | mainnet, base, arbitrum |
| Uniswap V2 / SushiSwap V2 | `uniswap-v2-family` | mainnet, arbitrum |
| SushiSwap V3 | `sushiswap-v3` | mainnet, base, arbitrum |
| Curve | `curve` | mainnet, base, arbitrum |
| PancakeSwap V3 | `pancakeswap-v3` | mainnet, base, arbitrum |
| Aerodrome (stable/volatile) | `aerodrome` | base |
| Aerodrome Slipstream (CL) | `aerodrome-slipstream` | base |
| Balancer (V2+V3) | `balancer` | mainnet, base, arbitrum |
| Camelot | `camelot` | arbitrum |
| Fluid DEX | `fluid-dex` | mainnet, base, arbitrum |

### Step 3: Flash Loan Liquidity (`--flash-loan`)

```bash
node discovery/run-pipeline.js --chain <chain> --flash-loan <name|all> [--timestamp <ts>]
```

**Prerequisites:** Step 1 must be complete (reads lending data for token list)

**Inputs:** On-chain token balances at vault/pool addresses

**Outputs:** `raw/{chain}_flash_{ts}.json` — per-token liquidity from each provider. Also appends to `flash_loan_history.ndjson` for time-series tracking.

**Available flash loan adapters (all zero-fee):**
| Provider | Name | Chains | Notes |
|----------|------|--------|-------|
| Balancer | `balancer` | mainnet, base, arbitrum | Vault balance |
| Morpho | `morpho` | mainnet, base, arbitrum | Blue contract balance |
| Uniswap V4 | `uniswap-v4` | mainnet, base, arbitrum | PoolManager singleton balance |
| SparkLend | `spark` | mainnet | Aave fork, fee set to 0 by governance |
| MakerDAO | `maker` | mainnet | DAI flash mint only ($500M debt ceiling) |
| Euler V2 | `euler` | mainnet | Stub — needs vault aggregation |

Only zero-fee providers are included. Aave V3 (0.05% fee) is excluded — it has the deepest liquidity but the fee erodes arbitrage margins.

### Step 4: Cross-DEX Enrichment (`--cross-dex`)

```bash
node discovery/run-pipeline.js --chain <chain> --cross-dex <defillama|dexscreener|gecko|all> [--timestamp <ts>]
```

**Prerequisites:** Steps 1 and 2 should be complete (reads lending + DEX data to identify coverage gaps)

**Inputs:** External API calls (DefiLlama yields API, DexScreener API, GeckoTerminal API)

**Outputs:** `raw/{chain}_{source}_{ts}.json` — per-pair TVL comparison and uncovered protocol detection

### Step 5: Merge (`--merge`)

```bash
node discovery/run-pipeline.js --chain <chain> --merge [--timestamp <ts>]
```

**Prerequisites:** Step 1 required. Steps 2-4 optional (merge uses whatever raw files exist)

**Inputs:** Latest raw file per `{chain}_{type}` key from `raw/`

**Outputs:** `merged/{ts}/{chain}.json` — final merged snapshot with candidates sorted by lending market count. Also updates the `latest` symlink.

**No network calls** except a `getBlockNumber()` call to record the current block, and an Aave oracle fallback for tokens missing USD prices.

### Step 6: Report (`--report`)

```bash
node discovery/run-pipeline.js --chain <chain> --report [--timestamp <ts>]
```

**Prerequisites:** Step 5 must be complete (`merged/{ts}/{chain}.json` must exist)

**Inputs:** Merged snapshot (defaults to `merged/latest` if no timestamp given)

**Outputs:** `docs/discovery/{chain}-snapshot.md` and optionally `docs/discovery/cross-chain-overview.md` (when multiple chains share a timestamp)

## Multi-Chain Update

```bash
for chain in mainnet base arbitrum; do
  node discovery/run-pipeline.js --chain $chain --protocol all
  node discovery/run-pipeline.js --chain $chain --dex all
  node discovery/run-pipeline.js --chain $chain --flash-loan all
  node discovery/run-pipeline.js --chain $chain --cross-dex all
done

# Merge all with shared timestamp
ts=$(date +%Y%m%d_%H%M%S)
for chain in mainnet base arbitrum; do
  node discovery/run-pipeline.js --chain $chain --merge --timestamp $ts
  node discovery/run-pipeline.js --chain $chain --report --timestamp $ts
done
```

## Parallel Execution

Steps can be parallelized where they share no write targets:

```bash
# Run lending protocols in parallel (each writes a separate raw file)
node discovery/run-pipeline.js --chain mainnet --protocol aave &
node discovery/run-pipeline.js --chain mainnet --protocol morpho &
node discovery/run-pipeline.js --chain mainnet --protocol euler &
wait

# Then DEX + flash loan in parallel
node discovery/run-pipeline.js --chain mainnet --dex all &
node discovery/run-pipeline.js --chain mainnet --flash-loan all &
wait

# Then merge + report
node discovery/run-pipeline.js --chain mainnet --merge
node discovery/run-pipeline.js --chain mainnet --report
```

## Multi-IP Cross-DEX Enrichment

GeckoTerminal has a strict 30 req/min rate limit. Use separate outbound IPs to
multiply throughput. The server has `bind.so` at `/usr/local/lib/bind.so` which
binds outbound traffic via `LD_PRELOAD` + `BIND_ADDR`.

Available IPs:
- `178.156.251.219` — primary
- `5.161.26.57` — floating IP

```bash
FIP="BIND_ADDR=5.161.26.57 LD_PRELOAD=/usr/local/lib/bind.so"
PIP="BIND_ADDR=178.156.251.219 LD_PRELOAD=/usr/local/lib/bind.so"

# DefiLlama: 1 request total, no IP splitting needed
node discovery/run-pipeline.js --chain mainnet --cross-dex defillama
node discovery/run-pipeline.js --chain base --cross-dex defillama
node discovery/run-pipeline.js --chain arbitrum --cross-dex defillama

# DexScreener: 300 req/min, split chains across IPs for speed
env $PIP node discovery/run-pipeline.js --chain mainnet --cross-dex dexscreener &
env $FIP node discovery/run-pipeline.js --chain base --cross-dex dexscreener &
wait
env $PIP node discovery/run-pipeline.js --chain arbitrum --cross-dex dexscreener

# GeckoTerminal: 30 req/min — MUST split across IPs
env $PIP node discovery/run-pipeline.js --chain mainnet --cross-dex gecko &
env $FIP node discovery/run-pipeline.js --chain base --cross-dex gecko &
wait
env $PIP node discovery/run-pipeline.js --chain arbitrum --cross-dex gecko

# Re-merge and regenerate reports
ts=$(date +%Y%m%d_%H%M%S)
for chain in mainnet base arbitrum; do
  node discovery/run-pipeline.js --chain $chain --merge --timestamp $ts
  node discovery/run-pipeline.js --chain $chain --report --timestamp $ts
done
```

## Query Flash Loan History

```bash
node discovery/run-pipeline.js --query-flash-loan --chain base --token WETH
```

Shows historical flash loan availability from `flash_loan_history.ndjson`.

## Token Categorization

Tokens are classified into categories (ETH, USD, BTC) via `discovery/token-categories.js`, which reads from versioned JSON files in `discovery/token-categories/`. The `latest` symlink always points to the current version.

### Workflow

```bash
# 1. Extract uncategorized tokens from raw lending data (no RPC calls)
node discovery/extract-uncategorized.js --chain all

# 2. LLM categorization (in Claude Code)
/categorize-tokens                          # all uncategorized
/categorize-tokens --min-supply-usd 1000000 # only high-TVL tokens

# 3. Human reviews discovery/token-categories/latest

# 4. Re-run pipeline to pick up new pairs
for chain in mainnet base arbitrum; do
  node discovery/run-pipeline.js --chain $chain --dex all
  node discovery/run-pipeline.js --chain $chain --flash-loan all
  node discovery/run-pipeline.js --chain $chain --merge
  node discovery/run-pipeline.js --chain $chain --report
done
```

### Token Categories JSON Format

Each token entry contains:

| Field | Description |
|-------|-------------|
| `symbol` | Lowercase token symbol |
| `chains` | Per-chain data: `{ mainnet: { address, supplyUsd, borrowUsd, protocols }, base: null, arbitrum: ... }` |
| `category` | `ETH`, `USD`, `BTC`, `-` (skip), or `null` (uncategorized) |
| `confidence` | `high`, `medium`, `low`, or `null` |
| `reason` | Why this classification (e.g., "Elixir USD stablecoin") |
| `source` | Info source (e.g., "coingecko", "manual") |
| `reviewFlag` | `skip`, `glance`, `review`, `careful-review`, or `null` |

## Analysis Scripts

### Filter Pairs (`filter-pairs.js`)

```bash
node discovery/filter-pairs.js --input snapshots/merged/latest/mainnet.json \
  --min-ltv 90 --min-supply-tvl 100000 \
  --min-dex-tvl 100000 --min-dex-tvl-share 50 \
  --min-flash-loan-usd 100000
```

Filters merged snapshot candidates by configurable criteria. Within a category (lending/DEX/flash loan), criteria are AND'd on the same entry. Categories are also AND'd. Output is the same JSON schema — pass it to `render-markdown.py` for reports. The filter criteria are stored in `meta.filterCriteria` and auto-appended to the output filename (e.g., `mainnet-snapshot_ltv90_supply100K.md`).

| Flag | Description |
|------|-------------|
| `--min-ltv <pct>` | Minimum LTV % (uses eMode if available) |
| `--min-supply-tvl <usd>` | Minimum supply TVL in USD |
| `--min-dex-tvl <usd>` | Minimum DEX pool TVL in USD |
| `--min-dex-tvl-share <pct>` | Minimum pool TVL as % of pair's total DEX TVL |
| `--min-flash-loan-usd <usd>` | Minimum flash loan liquidity in USD (zero-fee only) |

### Render Markdown (`render-markdown.py`)

```bash
python3 discovery/render-markdown.py [path-to-merged-or-filtered-json]
python3 discovery/render-markdown.py [path-to-merged-dir]     # cross-chain overview
```

Renders merged/filtered snapshot JSON as markdown tables with per-protocol directional lending data, DEX pool TVL, flash loan liquidity, and cross-DEX comparison columns (DeFiLlama, GeckoTerminal, DexScreener). Filters pools below $10K TVL. When the input has `filterCriteria`, the output filename gets a descriptive suffix.

### DEX Gap Analysis (`dex-gap-analysis.js`)

```bash
node discovery/dex/dex-gap-analysis.js [path-to-merged-dir]
node discovery/dex/dex-gap-analysis.js                        # uses latest
```

Compares our on-chain DEX TVL against three external providers (DeFiLlama, GeckoTerminal, DexScreener) to identify DEXes we're missing or under-reporting. For each pair-DEX combo, flags gaps where the difference exceeds $100K AND 20% of the larger value. Outputs per-pair breakdown, per-chain summary by DEX, and a global summary.

**Note:** Yield aggregator wrappers (Aura, Convex, Beefy, Stake-DAO) appear as gaps but are NOT real DEXes — they wrap existing Balancer/Curve LP positions.

## DEX Coverage Assessment

Gap analysis (run via `dex-gap-analysis.js`) compared our 11 on-chain DEX adapters against DeFiLlama, GeckoTerminal, and DexScreener. The reported $4.4B total gap is almost entirely noise:

| Gap Source | Amount | Explanation |
|-----------|--------|-------------|
| Curve multi-coin pools | ~$1.4B | External sources attribute full 3pool/TriCrypto TVL to each token pair |
| GeckoTerminal misclassification | ~$541M | Uniswap V3 pools tagged as V4 on Arbitrum |
| Yield aggregator wrappers | ~$200M | Aura, Convex, Beefy, Stake-DAO wrap existing Balancer/Curve LP — not independent liquidity |

The only genuinely missing DEXes are Bunni ($13M), mStable ($11M), and KyberSwap ($2.4M) — all too small to matter. Maverick and DODO have some stablecoin pools but negligible TVL on our target chains. Our adapter set covers all major AMMs with meaningful correlated-pair liquidity across Ethereum, Base, and Arbitrum.

## Display Format

The markdown reports show per-protocol directional data:
- `→80%` — normal LTV, collateralize token0, borrow token1
- `←E90%` — eMode LTV (higher), collateralize token1, borrow token0
- Supply/borrow values always in token0/token1 order

eMode is only available on Aave V3 and SparkLend (Aave fork). Key categories:
- **Mainnet**: ETH correlated (93%), sUSDe stablecoins (90%), BTC pairs (83-84%). No stablecoin eMode.
- **Base**: ETH correlated (90%), pair-specific ETH (93%), LBTC/cbBTC (82%)
- **Arbitrum**: Stablecoins (93%), ETH correlated (93-94%)

## Lending Protocol Coverage

Our 11 adapters cover **96.2% of lending TVL** ($42.75B / $44.45B) across all Lending, CDP, and Leveraged Lending protocols with ≥$10M TVL on Ethereum, Base, and Arbitrum (per DefiLlama).

| Protocol | TVL | Covered |
|----------|-----|---------|
| Aave V3 | $22.9B | Yes |
| Sky Lending | $6.9B | Yes |
| Morpho V1 | $5.8B | Yes |
| Maple | $2.0B | Yes |
| SparkLend | $2.0B | Yes |
| Compound V3 | $1.2B | Yes |
| Fluid Lending | $801M | Yes |
| Fira | $453M | Yes |
| Euler V2 | $405M | Yes |
| Dolomite | $257M | Yes |
| Silo V1 | $45M | Yes |
| *24 others* | *$1.69B combined* | No |

The uncovered $1.69B is spread across 24 protocols, the largest being Cooler Loans ($194M, Olympus-specific), Cap ($173M), and Liquity V1 ($155M, single-collateral ETH→LUSD). None of these support the multi-collateral stablecoin pairs we target. The remaining protocols are either legacy (Aave V2, Compound V2), single-asset CDPs, or niche protocols under $100M — none would add actionable arbitrage pairs.

Run `node discovery/lending/lending-gap-analysis.js` to regenerate this comparison against live DefiLlama data.
