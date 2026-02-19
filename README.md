# Leveraged Stablecoin Arbitrage Execution

Automated mean-reversion trading system for Uniswap V3 pools with leveraged lending positions. Monitors pool prices via WebSocket Swap events, computes mean-reversion signals from historical data, and executes leveraged trades through DeFi lending protocols (Aave, Morpho) and DEX aggregators (ParaSwap, KyberSwap, Odos).

## Requirements

- Node.js 18+ (ESM, `"type": "module"`)
- HTTPS + WebSocket RPC endpoints for target chains (QuickNode or similar)
- The Graph API key for Uniswap V3 subgraphs
- A funded wallet exported via `WALLETS_JSON` in `.env`
- Rust + wasm-pack (optional, for WASM-accelerated threshold computation)

## Supported Chains

| Chain | Chain ID | RPC Env Vars |
| --- | --- | --- |
| Base | 8453 | `RPC_URL_BASE`, `WS_RPC_URL_BASE` |
| Ethereum | 1 | `RPC_URL_MAINNET`, `WS_RPC_URL_MAINNET` |
| Arbitrum | 42161 | `RPC_URL_ARBITRUM`, `WS_RPC_URL_ARBITRUM` |

Chain IDs are defined in `config/chains.js` alongside average block times (used by the block-based strategy).

## Quick Start

### 1. Install dependencies

```bash
npm install
```

### 1b. Build WASM module (optional, recommended)

Builds the Rust WASM module for ~14x faster threshold computation. Falls back to JS if skipped.

```bash
# Prerequisites: Rust (rustup) and wasm-pack
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
cargo install wasm-pack
rustup target add wasm32-unknown-unknown

# Build
npm run build:wasm
```

### 2. Configure environment

Copy `.env.sample` to `.env` and populate:

| Key | Purpose |
| --- | --- |
| `RPC_URL_{CHAIN}` / `WS_RPC_URL_{CHAIN}` | HTTPS and WebSocket RPC endpoints per chain (`BASE`, `MAINNET`, `ARBITRUM`). |
| `UNISWAP_SUBGRAPH_URL_{CHAIN}` | The Graph endpoints for Uniswap V3 on each chain. |
| `LIDO_SUBGRAPH_URL`, `LIDO_ADDRESS`, `LIDO_FILE` | Used when `requireLido` is enabled for a pair. |
| `WALLETS_JSON` | JSON array of signing wallets (`[{"sk":"0x...","pk":"0x..."}]`); `walletIndex` selects the entry. |
| `ZERO_X_API_KEY` | 0x/Matcha API key (optional, adapter implemented but disabled). |
| `INCH_API_KEY` | 1inch API key (optional, requires KYC, adapter implemented but disabled). |

### 3. Define trading pairs via `config.csv`

`index.js` reads a row per pool when launched with `--config-csv`.

#### Required Columns

| Column | Meaning |
| --- | --- |
| `chain` | `base`, `mainnet`, or `arbitrum`. |
| `token0`, `token1` | Token addresses as expected by the pool. |
| `poolAddress` | Uniswap V3 pool contract. |
| `timeWindowDays` | Lookback window in days (required for `minuteBin` strategy, optional for `blockLastPrice`). |
| `highPercentile`, `lowPercentile` | Percentile bands that gate the mean-reversion signal. |
| `binSize` | Seconds per aggregation bucket. |
| `walletIndex` | Index into `WALLETS_JSON`. |
| `requireLido` | `true` to also fetch/merge Lido data for that pair. |
| `safetyMarginPercent` | Buffer below the liquidation LTV. |
| `roundingMarginPercent` | Extra cushion when rounding borrow targets. |
| `targetNumTrades` | Number of leverage/deleverage cycles, used for computing target LTV. |
| `approveToken` | Whether to push token approvals before each swap. |
| `rollingRateLimitPeriodSec` | RPC throttling window in seconds (must match for all rows). |
| `rollingRateLimitNumRequest` | RPC max calls per window (must match for all rows). |
| `logFile` | `true` to write a per-pair log file; `false` to print to console. |
| `flashLoan` | Flash loan mode: `token0`, `token1`, `both`, or `none`. |
| `estimateGas` | `true` to use gas estimation RPC calls; `false` to use fixed gas limits (must match for all rows). |

#### Optional Columns

| Column | Default | Meaning |
| --- | --- | --- |
| `strategyType` | `minuteBin` | Aggregation strategy: `minuteBin` (time-based) or `blockLastPrice` (block-based). |
| `windowBlocks` | -- | Number of blocks for lookback (required for `blockLastPrice` strategy). |
| `thresholdMethod` | `percentile` | Signal threshold method: `percentile` (from distribution) or `bps` (fixed deviation). |
| `signalBps` | -- | BPS deviation from mean for signal threshold (required for `thresholdMethod=bps`). |
| `slippageMethod` | `adaptive` | Swap slippage calculation: `adaptive` (fixed %) or `targetBps` (mean-based). |
| `executionSignalBpsDiff` | -- | BPS adjustment from signal price for execution (required for `slippageMethod=targetBps`). Positive=stricter, Negative=looser, Zero=at signal price. |
| `manualSignal` | `false` | Start in manual signal mode (automatic signals disabled, use REPL to trigger). |
| `skipOutlierRemoval` | `false` | Skip outlier removal in mean calculation. |

Signal and slippage are independently configurable. Example: use percentile thresholds for signals but targetBps for execution filtering.

#### Strategy Modes

**Time-based (`minuteBin`)** -- aggregates swaps into fixed time buckets:
```csv
chain,...,timeWindowDays,binSize,strategyType,windowBlocks
base,...,7,120,minuteBin,
```

**Block-based (`blockLastPrice`)** -- aggregates swaps by block number:
```csv
chain,...,timeWindowDays,binSize,strategyType,windowBlocks
base,...,,120,blockLastPrice,3600
```
Note: `timeWindowDays` can be empty when using `blockLastPrice`.

### 4. Run the trade executor

```bash
node index.js --config-csv
```

This command will:
1. Backfill historical swaps and (optionally) Lido data for each row.
2. Start WebSocket listeners for live Uniswap V3 Swap events and block headers.
3. Evaluate the mean-reversion signal and dispatch trades via `services/executor.js`.
4. Persist NDJSON data plus logs under a timestamped folder in the repo root.

#### Environment Variables

| Variable | Purpose |
| --- | --- |
| `DRY_RUN=true` | Compute signals but skip execution. |
| `DURATION_SECONDS=N` | Auto-stop after N seconds. |

### 5. Aggregator CLI for manual swaps

The `aggregator/cli.js` binary exposes quote + swap helpers:

```bash
# Quote from a supported adapter
node aggregator/cli.js quote \
  --protocol kyberswap \
  --chain base \
  --from 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2 \
  --to   0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0 \
  --amount 1e18 \
  --slippage 0.3

# Build + sign a swap
node aggregator/cli.js swap \
  --protocol kyberswap \
  --chain base \
  --from 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2 \
  --to   0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0 \
  --amount 1e18 \
  --wallet-index 0 \
  --approve-token
```

## Interactive REPL Commands

When running, an interactive terminal provides runtime control:

| Command | Aliases | Description |
| --- | --- | --- |
| `pair <N>` | | Switch to pair N (0-indexed). |
| `pairs` | `list` | List all available pairs. |
| `signal` | `s` | Display current threshold info and computed signal. |
| `signal run` | | Run cycle with computed signal. |
| `signal run <SIG>` | | Run cycle with forced signal (e.g., `TOKEN0_BUY`). |
| `signal arm <SIG>` | | Arm signal to trigger on next block (manual mode). |
| `position` | `pos` | Show position from cached provider state. |
| `position refresh` | | Fetch fresh position from chain (RPC calls). |
| `markets` | `m` | Show all available markets (Aave, Morpho lending, Morpho vaults) with stats. |
| `unwind [id\|idx]` | `u` | List or close positions in a market. |
| `setmarket <role> <id>` | `sm` | Set best market for a role (`token0_borrow`, `token1_borrow`, `token0_earn`, `token1_earn`). |
| `recompute` | `rc` | Recompute best markets from current position (use after unwinding orphans). |
| `config` | `cfg` | Show configuration of active pair. |
| `config update <key> <val>` | | Update a config value at runtime. |
| `config restore <key\|all>` | | Restore config to startup value. |
| `quote <SIG> [adapter] [amt]` | `qt` | Test aggregator quotes with timing and slippage analysis. |
| `pause` | `p` | Pause automatic cycles (active pair only). |
| `resume` | `r` | Resume automatic cycles (active pair only). |
| `quiet` | | Enable quiet mode (suppress system logs). |
| `verbose` | `v` | Disable quiet mode (show all system logs). |
| `rpc` | | Show RPC call timing stats. |
| `rpc reset` | | Reset RPC timing stats. |
| `stop` | `exit`, `quit`, `q` | Stop the system gracefully. |
| `help` | `h`, `?` | Show available commands. |

**Modifiable config keys:** `highPercentile`, `lowPercentile`, `signalBps`, `executionSignalBpsDiff`, `thresholdMethod`, `slippageMethod`, `dryRun`, `flashLoan`, `approveToken`.

## Architecture

### Signal Detection and Execution Pipeline

1. **Data collection** -- `subscribeSwap.js` listens for Uniswap V3 `Swap` events via WebSocket; `subscribeBlocks.js` subscribes to `newHeads` for block timestamps (cached in `BlockTimestampCache` to eliminate `getBlock` RPC calls).
2. **Aggregation** -- Strategies (`MinuteBinStrategy`, `BlockLastPriceStrategy`) bin swap data into price series.
3. **Mean and thresholds** -- `ArithmeticMeanStrategy` computes mean and percentile/BPS thresholds with optional outlier removal.
4. **Signal** -- `PositionStateMachine.determineSignal()` classifies current price relative to thresholds into four signals: `TOKEN0_BUY`, `TOKEN1_MEAN_REVERT`, `TOKEN0_MEAN_REVERT`, `TOKEN1_BUY`.
5. **Position determination** -- `PositionStateMachine.determinePosition()` reads lending provider state to classify current portfolio (e.g., `NEUTRAL`, `TOKEN0_SUPPLY`, `TOKEN0_FULLY_LEVERAGED`).
6. **Action selection** -- State machine maps (position, signal) pairs to actions (e.g., `LONG_TOKEN0`, `CLOSE_LONG_TOKEN1_AND_SUPPLY`). Flash loan mode enables combined actions that skip the `NEUTRAL` resting state.
7. **Execution** -- `ActionRegistry` dispatches to handlers: `LeverageHandler`, `SupplyWithdrawHandler`, `ErrorFixHandler`.

### Aggregator System

Modular adapter pattern in `aggregator/adapters/`. Each adapter exports `getQuote()` and optionally `getSwap()`:

| Adapter | Status | Notes |
| --- | --- | --- |
| ParaSwap | Active | Full quote + swap |
| KyberSwap | Active | Full quote + swap |
| Odos | Active | Full quote + swap |
| UniswapDirect | Active (quote-only) | On-chain QuoterV2 `staticCall` via pool. Used for comparison, not execution. |
| Matcha/0x | Implemented, disabled | Requires `ZERO_X_API_KEY`. |
| 1inch | Implemented, disabled | Requires `INCH_API_KEY` (KYC required). |

**Race-to-threshold** (`aggregator/quoteComparison/raceToThreshold.js`): When fetching quotes for execution, adapters race in parallel. Execution proceeds as soon as `MIN_QUOTES_THRESHOLD` (default 2) resolve successfully, without waiting for slower adapters. Late results are reported via callbacks for logging. Quote comparison and ranking is handled by `quoteProcessor.js`.

### Lending Provider Abstraction

The `leverage/providers/` module provides a unified interface for DeFi lending:

- `ILendingProviderManager` -- interface contract
- `LendingProviderManager` -- manages multiple providers, selects best markets
- `AaveProvider` -- Aave V3 integration (USD-based LTV calculations)
- `MorphoLendingProvider` -- Morpho Blue lending markets (ratio-based LTV using oracle price)
- `MorphoEarningProvider` -- Morpho Blue vaults (earn-only, no borrowing)

Market selection considers liquidity, rates, and position state. The REPL `markets` command displays all providers with current stats.

### Flash Loan Execution

The `leverage/flashLoan/` module enables atomic leverage/deleverage:

- `FlashLoanExecutor` -- JS wrapper for the on-chain `FlashLoanExecutor.sol` contract
- Supports Balancer and Morpho Blue as flash loan sources
- Supports Aave and Morpho as lending protocols
- Three contribution scenarios: debt token, collateral token, or existing position
- Combined actions (`WITHDRAW_AND_LONG_*`, `CLOSE_LONG_*_AND_SUPPLY`) eliminate intermediate `NEUTRAL` state
- `quoteHelper.js` -- optimized quote fetching with gas-aware net value ranking
- Fixed gas limits in `config/gas.js` save ~400ms per operation by skipping `eth_estimateGas`

### Multicall Infrastructure

`services/multicall.js` uses the Multicall3 contract (same address on all EVM chains) to batch on-chain read operations:

- Reduces N RPC calls to 1
- Atomic snapshot (all calls read from same block)
- Per-call error handling (one failure does not abort others)

### Config System

- `config/configParser.js` -- parses CLI flags and CSV rows into normalized config objects
- `config/configValidation.js` -- shared validation helpers used at startup and for runtime updates via the REPL `config update` command. Supports live modification of signal parameters, slippage methods, flash loan mode, and more without restarting.

## Repo Structure

```
config/
  abis/            ABIs: aave, chainlink, erc20, flashLoanExecutor, lido, uniswap, wsteth
  addresses.js     Contract addresses by chain (tokens, Aave pools)
  chains.js        Chain IDs and average block times
  configParser.js  CLI/CSV config parsing
  configValidation.js  Validation helpers + runtime config update support
  gas.js           Fixed gas limits by operation type
  historical.js    Historical fetch settings
  index.js         Re-exports all config modules
  urls.js          RPC, WebSocket, subgraph URLs
  slippageConfig.csv  Per-pair adaptive slippage configuration

aggregator/
  adapters/
    kyberswap.js   KyberSwap adapter (quote + swap)
    paraswap.js    ParaSwap adapter (quote + swap)
    odos.js        Odos adapter (quote + swap)
    uniswapDirect.js  Uniswap V3 QuoterV2 on-chain quote (quote-only, no execution)
    matcha.js      Matcha/0x adapter (implemented, disabled - needs API key)
    1inch.js       1inch adapter (implemented, disabled - needs API key + KYC)
  quoteComparison/
    raceToThreshold.js  Race N adapters, proceed after threshold met
    quoteProcessor.js   Quote ranking, net value calculation, logging
    index.js       Re-exports
  utils/           Transaction helpers (sendTx, extractSettledAmount, parse, getTxs)
  list.js          Active adapter registry + approval address helper
  swapUtils.js     Core swap orchestration (quote fetching, execution, slippage)
  slippageConfig.js  Adaptive slippage configuration
  slippageHistory.js  Slippage history tracking
  aggregatorFunctions.js  Shared aggregator utilities
  cli.js           Standalone CLI for manual quote/swap operations

services/
  SignalExecutor.js      Main execution flow: thresholds -> signal -> position -> action
  positionStateMachine.js  Stateless state machine: signal + position -> action mapping
  meanRevertSignal.js    Signal helpers and re-exports
  constants.js           Signal, Position, Action enums
  strategies/
    aggregation/         MinuteBinStrategy, BlockLastPriceStrategy, AggregationStrategy (base)
    mean/                ArithmeticMeanStrategy, MeanStrategy (base)
  actions/
    ActionRegistry.js    Dispatches actions to appropriate handlers
    ActionContext.js     Shared context for action execution
    LeverageHandler.js   Flash loan leverage/deleverage actions
    SupplyWithdrawHandler.js  Supply/withdraw to lending providers
    ErrorFixHandler.js   Corrective actions for error positions
    index.js             Re-exports
  swap/
    SwapExecutor.js      Aggregator swap execution
    SlippageStrategy.js  Slippage calculation strategies
    ISwapExecutor.js     Interface definition
    swapConstants.js     Swap-related constants
  repl.js            Interactive REPL with all runtime commands
  executor.js        Pipeline orchestration (data -> signal -> execution loop)
  pairInitializer.js Pair setup: providers, markets, subscriptions
  dataStore.js       In-memory swap data storage
  cleanDataManager.js  Data cleaning and outlier removal
  subscribeSwap.js   WebSocket subscription to Uniswap V3 Swap events
  subscribeBlocks.js WebSocket subscription to newHeads block headers
  BlockTimestampCache.js  Promise-based cache for block timestamps (eliminates getBlock RPC)
  multicall.js       Multicall3 batching for on-chain reads
  TokenService.js    Unified token metadata, balances, and contract instances
  PositionCache.js   Position data caching
  rateLimiter.js     RPC rate limiting with rolling windows
  serialQueue.js     Sequential task execution queue
  wallets.js         Wallet parsing from WALLETS_JSON
  logger.js          Structured logging (trade logs, milestones, console output)
  retry.js           Retry with exponential backoff
  asyncUtils.js      Async utility helpers
  fetchHistorical.js Historical swap data backfill
  fetchHistoricalLido.js  Lido data backfill
  lidoFetcher.js     Lido state fetcher
  utils.js           General utilities (position fetching, gas overrides, etc.)

leverage/
  flashLoan/
    executor.js      FlashLoanExecutor class (JS wrapper for contract)
    quoteHelper.js   Quote fetching with gas-aware ranking for flash loans
    index.js         Flash loan module entry point
    contracts/
      FlashLoanExecutor.sol  Solidity contract for atomic leverage/deleverage
  providers/
    ILendingProviderManager.js  Interface for lending provider management
    manager.js       LendingProviderManager (multi-provider orchestration)
    aaveProvider.js  Aave V3 provider (USD-based calculations)
    morphoLendingProvider.js  Morpho Blue lending provider (ratio-based)
    morphoEarningProvider.js  Morpho Blue vault/earning provider
    base.js          BaseProvider, LendingBehavior, EarningBehavior mixins
    index.js         Re-exports
  aave.js            Low-level Aave V3 contract interactions
  morpho.js          Low-level Morpho Blue contract interactions
  flashLoanLeverage.js  High-level leverage/deleverage orchestration
  operations.js      Operation sequencing (supply, borrow, repay, withdraw flows)
  leverageCalculator.js  USD-based and ratio-based leverage calculations
  legacy.js          Legacy leverage utilities
  utils.js           Leverage utility helpers

scripts/
  analyzeBlockSwapTiming.js  Block/swap timing analysis tool
  rpcLatency.js      RPC latency benchmarking

test/
  unit/              Unit tests
  integration/       Integration tests
  e2e/               End-to-end tests
  live/              Live network tests
  benchmark/         Performance benchmarks
  swapTiming/        Swap timing analysis tests
  fixtures/          Test fixtures
  helpers/           Test helpers

wasm/
  compute-stats/
    src/lib.rs       Rust source: compute_stats_fast + compute_stats_mad
    Cargo.toml       Crate config (wasm-bindgen, opt-level 3, LTO)
    build.sh         Build script
    pkg/             Built WASM artifacts (generated by wasm-pack)

index.js             Entry point: wires configs, data fetchers, signals, execution
config.csv           Pool configuration (consumed with --config-csv)
errors.js            Custom error types
foundry.toml         Foundry config for Solidity contract compilation
```

## Testing

```bash
npm test              # Unit tests only
npm run test:unit     # Unit tests
npm run test:integration  # Integration tests
npm run test:fork     # Fork tests (requires RPC)
npm run test:all      # All tests
```

Uses Node.js built-in test runner (`node --test`).

## Dependencies

Key runtime dependencies:

| Package | Purpose |
| --- | --- |
| `ethers` | Ethereum provider, contract interactions, ABI encoding |
| `viem` / `wagmi` | Used by Morpho SDK integrations |
| `@morpho-org/*` | Morpho Blue SDK (API, on-chain, liquidation) |
| `axios` | HTTP client for aggregator API calls |
| `commander` | CLI argument parsing |
| `graphql` / `graphql-request` / `graphql-tag` | Subgraph queries for historical data |
| `jstat` | Statistical functions (percentiles, distributions) |
| `dotenv` | Environment variable loading |
| `evm-maths` | EVM math utilities (used by Morpho SDK) |

## Sample configuration and offline tests

Portfolio copy. Trading CSVs outside the test fixtures contain column headers only. Supply your own configuration and endpoints for the operations you intend to run. Research paths are relative to the repository root. Local fork tests that use a signer read a disposable local Anvil key from `ANVIL_TEST_PRIVATE_KEY`. Never supply a funded key to local test suites.
