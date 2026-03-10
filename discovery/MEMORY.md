# Discovery System Memory

## Lending Protocol Coverage (updated 2026-03-09)

### Active Adapters (11 protocols)
| Protocol | Total TVL | Adapter | Markets | Chains | Notes |
|----------|-----------|---------|---------|--------|-------|
| Aave V3 | $26.15B | `lending/aave.js` | shared cross-join | mainnet, base, arbitrum | eMode support (ETH correlated, stablecoins, BTC pairs) |
| Morpho V1 | $6.94B | `lending/morpho.js` | isolated | mainnet, base, arbitrum | SDK + on-chain + GraphQL |
| Sky Lending | $6.90B | `lending/sky.js` | 10 markets | mainnet | MakerDAO CDP, Vat/Jug/Spot/IlkRegistry |
| Maple | $2.06B | `lending/maple.js` | 19 pools | mainnet | Supply-only, no on-chain LTV (institutional) |
| SparkLend | $1.95B | `lending/spark.js` | 50 pairs | mainnet | Aave V3 fork, eMode support |
| Compound V3 | $1.27B | `lending/compoundV3.js` | isolated | mainnet, base, arbitrum | Hardcoded Comet addresses |
| Fluid Lending | $988M | `lending/fluid.js` | 95 markets | mainnet, base, arbitrum | VaultResolver, filters smart vaults |
| Euler V2 | $485M | `lending/euler.js` | 1,612 markets | mainnet | evkFactoryPerspective (749 vaults) |
| Fira | $453M | `lending/fira.js` | 1 market | mainnet | Own Morpho Blue deployment (UZR), bUSD0→USD0, 88% LTV, 0% rate |
| Dolomite | $257M | `lending/dolomite.js` | shared | mainnet, arbitrum | DolomiteMargin singleton, Par/Wei index, 81 mainnet + 342 arb pairs |
| Silo V1 | $45.1M | `lending/silo.js` | isolated | mainnet, arb, base, optimism | May need V2 update |

### Remaining Lending Candidates (not yet covered)
| Cooler Loans | $194M | $194M | — | — | Olympus DAO | Low |
| Cap | $181M | $181M | — | — | Needs investigation | Medium |
| Liquity V1 | $151M | $151M | — | — | CDP, single collateral ETH→LUSD | Low |
| Aave V2 | $132M | $103M | — | — | Legacy, reuse aave.js pattern | Low |
| Compound V2 | $132M | $132M | — | — | Legacy cToken model | Low |
| Curve LlamaLend | $67.6M | $64M | — | — | LLAMMA liquidation | Medium |
| Moonwell | $48.4M | — | $45M | — | Compound fork on Base | Medium |
| Fraxlend | $30.5M | $29M | — | — | Isolated pairs | Low |

## DEX Coverage (updated 2026-03-09)

### Active DEX Adapters (11 + 3 cross-DEX)
| DEX | Adapter | TVL | Chains |
|-----|---------|-----|--------|
| Curve | `dex/curve.js` | $1.80B | ETH, Base, Arb |
| Uniswap V3 | `dex/uniswapV3.js` | $1.59B | ETH, Base, Arb |
| Uniswap V2 | `dex/uniswapV2.js` | $881M | ETH, Arb (includes SushiSwap V2) |
| Uniswap V4 | `dex/uniswapV4.js` | $639M | ETH, Base, Arb |
| Aerodrome | `dex/aerodrome.js` | $313M | Base |
| Aerodrome Slipstream | `dex/aerodromeSlipstream.js` | — | Base (concentrated liquidity) |
| PancakeSwap V3 | `dex/pancakeswapV3.js` | $308M | ETH, Base, Arb |
| Balancer (V2+V3) | `dex/balancer.js` | V2:$45M V3:$88M | ETH, Arb, Base (unified) |
| SushiSwap V3 | `dex/sushiswapV3.js` | $84M | ETH, Arb, Base (Uni V3 fork) |
| Camelot | `dex/camelot.js` | $25M | Arb |
| Fluid DEX | `dex/fluid.js` | — | ETH, Base, Arb |
| DefiLlama | `dex/defillama.js` | (cross-DEX TVL enrichment) | |
| DexScreener | `dex/dexscreener.js` | (cross-DEX enrichment) | |
| GeckoTerminal | `dex/geckoterminal.js` | (cross-DEX enrichment) | |

### DEX Registration
DEX adapters require manual registration in `dex/index.js` (unlike lending adapters which are auto-discovered).

## Aave E-Mode Categories (updated 2026-03-09)

E-Mode gives higher LTV when both collateral and debt are in the same category.
Stored as `eModeLtv`, `eModeLiquidationThreshold`, `eModeLabel` on market objects.
Uses V3.1 interface (`getEModeCategoryCollateralConfig` + `getEModeCategoryLabel`) with V3.0 fallback.
Per-reserve eMode category extracted from Pool `getConfiguration()` bitmap (bits 168-175).

### Mainnet (10 categories)
- Cat 1: ETH correlated — 93% LTV (WETH, wstETH, cbETH, rETH, weETH, osETH, ETHx)
- Cat 2: sUSDe Stablecoins — 90% LTV
- Cat 3: rsETH/ETH/wstETH/ETHx — 93% LTV
- Cat 4-6: LBTC pairs (WBTC, cbBTC, tBTC) — 84% LTV
- Cat 7: eBTC/WBTC — 83% LTV
- Cat 8-10: Pendle PT stablecoins — 90-91% LTV
- **No stablecoin eMode (USDC/USDT) on mainnet**

### Base (10 categories)
- Cat 1: ETH correlated — 90% LTV (WETH, cbETH, wstETH, weETH)
- Cat 2: ezETH/wstETH — 93% LTV
- Cat 4: LBTC/cbBTC — 82% LTV
- Cat 7: weETH/WETH — 93% LTV
- Cat 8: wstETH/WETH — 93% LTV
- Cat 9: cbETH/WETH — 93% LTV
- Cat 10: cbBTC stablecoins — 80% LTV

### Arbitrum (7 categories)
- Cat 1: **Stablecoins — 93% LTV** (DAI, USDC, USDT, EURS) ← only chain with stablecoin eMode
- Cat 2: ETH correlated — 93% LTV (WETH, wstETH, weETH)
- Cat 7: wstETH/WETH — 94% LTV

## Flash Loan Adapters (updated 2026-03-09)

6 zero-fee adapters in `discovery/flash-loan/`, auto-discovered by `loadAdapters()`.

| Provider | Adapter | Chains | Method |
|----------|---------|--------|--------|
| Balancer | `flash-loan/balancer.js` | ETH, Base, Arb | balanceOf(vault) |
| Morpho | `flash-loan/morpho.js` | ETH, Base, Arb | balanceOf(morphoBlue) |
| Uniswap V4 | `flash-loan/uniswapV4.js` | ETH, Base, Arb | balanceOf(PoolManager) |
| SparkLend | `flash-loan/spark.js` | ETH | balanceOf(spToken) via DataProvider |
| MakerDAO | `flash-loan/maker.js` | ETH | max() on DSS Flash (DAI only) |
| Euler V2 | `flash-loan/euler.js` | ETH | Stub (needs vault aggregation) |

Only zero-fee providers included. Aave V3 (0.05%) excluded.
CLI: `--flash-loan <name|all>` (modular like `--protocol` and `--dex`).

## Storage Layout (updated 2026-03-09)

```
discovery/snapshots/
├── raw/                              ← All intermediate fetches (timestamped, never overwritten)
│   ├── {chain}_{protocol}_{YYYYMMDD_HHMMSS}.json
│   ├── {chain}_dex_{adapter}_{YYYYMMDD_HHMMSS}.json
│   ├── {chain}_flash_{YYYYMMDD_HHMMSS}.json
│   ├── {chain}_{source}_{YYYYMMDD_HHMMSS}.json  (defillama, dexscreener, gecko)
│   └── ...
├── merged/                           ← Assembled snapshots
│   ├── {YYYYMMDD_HHMMSS}/
│   │   ├── mainnet.json
│   │   ├── base.json
│   │   └── arbitrum.json
│   └── latest -> {newest timestamp}
├── latest -> merged/{newest}         ← Top-level compat symlink
└── flash_loan_history.ndjson         ← Append-only time series
```

- Write functions → `raw/` with auto-timestamp suffix
- Read functions → scan `raw/`, pick latest file per `{chain}_{type}` key
- `--merge` → reads latest raw data, writes to `merged/{timestamp}/`
- `--report` → reads from `merged/latest` by default
- `--timestamp` optional everywhere (auto-generated if omitted)

## Price Enrichment (updated 2026-03-09)

Euler, Fluid, and Silo adapters don't have on-chain USD oracles — their `totalSupplyUsd`/`totalBorrowUsd` are null.
The merge step (`--merge`) enriches these via `enrichNullUsdValues()` + `fetchOraclePrices()` in `run-pipeline.js`:

1. **Cross-protocol pass** (no RPC): Uses prices from Aave/Morpho/Compound/Spark (which embed Chainlink prices).
   Catches ~95% of tokens since most are shared across protocols. (~2,900 values enriched across 3 chains)
2. **Aave oracle fallback** (1 multicall = 26 CU): Queries `AaveOracle.getAssetPrice()` for remaining tokens.
   Only works for tokens with Chainlink feeds — exotic tokens (PT, small DeFi) may remain unpriced.

## Analysis Scripts (updated 2026-03-10)

| Script | Location | Purpose |
|--------|----------|---------|
| `run-pipeline.js` | `discovery/run-pipeline.js` | CLI entry point for all pipeline steps (fetch, merge, report) |
| `filter-pairs.js` | `discovery/filter-pairs.js` | Filters merged snapshot by LTV, TVL, DEX, flash loan criteria |
| `render-markdown.py` | `discovery/render-markdown.py` | Renders merged/filtered snapshot as markdown tables |
| `snapshot-io.js` | `discovery/snapshot-io.js` | Read/write helpers for raw and merged snapshot files |
| `token-categories.js` | `discovery/token-categories.js` | Reads from versioned JSON, exports classification functions |
| `extract-uncategorized.js` | `discovery/extract-uncategorized.js` | Scans raw lending files, appends new tokens to categories JSON |
| `dex-gap-analysis.js` | `discovery/dex/dex-gap-analysis.js` | Compares our DEX TVL vs 3 external providers |

## Token Categorization (added 2026-03-10)
- **Data-driven**: Categories stored in versioned JSON at `discovery/token-categories/`, symlink `latest` → current
- **No hardcoded arrays**: `token-categories.js` reads from JSON, exports `classifyToken()`, `findCorrelatedPairs()`
- **Workflow**: `extract-uncategorized.js` → `/categorize-tokens` skill (LLM) → human review → re-run pipeline
- **PT regex**: Supports 1-2 digit days (`\d{1,2}`), auto-classifies PT tokens by underlying
- **Incremental**: LLM skill only processes `category: null` entries by default, supports `--min-supply-usd` filter

## Architecture Notes
- **ILendingAdapter interface**: `name`, `supportedChains`, `discoverMarkets(chain, provider)`
- **IDexAdapter interface**: `name`, `supportedChains`, `findPools(pairs, chain, provider, tokenPrices)`
- **Output**: Normalized `LendingMarket` / `DexPool` objects with optional eMode fields
- **Data fetching**: Prefer multicall batches via `services/multicall.js` (Multicall3 at `0xcA11bde05977b3631167028862bE2a173976CA11`)
- **ethers v6**: Uses `ethers.parseUnits()`, `ethers.formatUnits()`, `contract.method.staticCall()`
- **Lending auto-discovery**: `run-pipeline.js` auto-discovers lending adapters from `discovery/lending/` (filters out interface files)
- **DEX manual registration**: DEX adapters must be imported and added to `ALL_ADAPTERS` in `dex/index.js`
- **Balancer unified adapter**: V2+V3 merged into `dex/balancer.js` — single API call, splits by poolId length (66=V2 bytes32, 42=V3 address)
- **DEX parallel execution**: `runDex()` in `run-pipeline.js` runs all adapters via `Promise.allSettled` in parallel
- **Display format**: Protocol column shows directional LTV — `→80%` normal, `→E90%` eMode. Only Aave/Spark have eMode.
- **Native ETH**: Fluid DEX uses `0xEeee...EEeE` → mapped to WETH via `WETH_BY_CHAIN`. Uniswap V4 uses `address(0)` → mapped from WETH for pool ID computation.
