# Leveraged Stablecoin Arbitrage Execution

Automated mean-reversion trading system for multi-DEX pools (Uniswap V3, Curve, Fluid, Aerodrome Slipstream, PancakeSwap V3) with leveraged lending positions. Monitors pool prices via WebSocket Swap events, computes mean-reversion signals from historical data, and executes leveraged trades through DeFi lending protocols (Aave, Morpho, Compound V3, Euler, Fluid) and DEX aggregators (ParaSwap, KyberSwap, Odos). Uses atomic flash loans (Balancer, Morpho) to combine withdraw/supply and leverage/deleverage in a single transaction.

## Try the offline tests

From the repository root, with Node.js 20 or later, run:

```sh
node --test \
  test/unit/services/asyncUtils.test.js \
  test/unit/services/serialQueue.test.js \
  test/unit/services/constants.test.js \
  test/unit/services/rawDataCache/helpers.test.js
```

These tests exercise parallel task execution, serialized scheduling, position and action constants, and historical-data cache helpers. They use Node's built-in test modules and local fixtures. No dependency installation, accounts, RPC endpoints or signing keys are required for this command.

## Portfolio configuration

The code retains the historical execution engine, protocol adapters and backtesting pipeline. Production portfolio rows, calibrated slippage values and operational telemetry were removed. The corresponding CSVs contain only their column headers. Synthetic test fixtures and public token or protocol contract identifiers remain. Local data-path examples are relative to the repository root.

Blockchain RPC, indexers and aggregator APIs are optional integrations beyond the offline tests. A fork test that signs must use a disposable key for its local Anvil instance via `ANVIL_TEST_PRIVATE_KEY`. The Solidity integrations use the public, pinned OpenZeppelin Contracts and forge-std submodules.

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
| `RPC_URL_{CHAIN}_SEND` | Optional MEV-protected transaction submission endpoint. |
| `UNISWAP_SUBGRAPH_URL_{CHAIN}` | The Graph endpoints for Uniswap V3 on each chain. |
| `UNISWAP_V4_SUBGRAPH_URL_{CHAIN}` | Uniswap V4 subgraphs (optional, used by pool adapters). |
| `CURVE_SUBGRAPH_URL_MAINNET`, `BALANCER_SUBGRAPH_URL_MAINNET` | Subgraphs for Curve/Balancer pool adapters. |
| `BLOCKS_SUBGRAPH_URL_{CHAIN}` | Blocks subgraph for bulk historical block timestamp resolution (supports `rawDataCache/blockCache.js`). |
| `BLUE_API_URL` | Morpho Blue GraphQL API (default: `https://blue-api.morpho.org/graphql`). |
| `WALLETS_JSON` | JSON array of signing wallets (`[{"sk":"0x...","pk":"0x..."}]`); `walletIndex` selects the entry. |
| `FLASH_LOAN_EXECUTOR_ADDRESS_{CHAIN}_WALLET{N}` | Per-wallet deployed executor address. Falls back to `FLASH_LOAN_EXECUTOR_ADDRESS_{CHAIN}` (per-chain) and finally `FLASH_LOAN_EXECUTOR_ADDRESS` (global). Auto-deployed on startup if missing (see `services/deployExecutor.js`). |
| `QUOTE_FLOATING_IPS` | Comma-separated IPs for aggregator IP rotation (`aggregator/ipPool.js`); assigned to pairs via `quoteIpIndices`. |
| `ZERO_X_API_KEY` | 0x/Matcha API key (optional, adapter implemented but disabled). |
| `INCH_API_KEY` | 1inch API key (optional, requires KYC, adapter implemented but disabled). |
| `TENDERLY_ACCESS_KEY`, `TENDERLY_ACCOUNT`, `TENDERLY_PROJECT` | Tenderly API credentials for reverted-tx debugging. |

### 3. Define trading pairs via `config.csv`

`index.js` reads a row per pool when launched with `--config-csv`.

#### Required Columns

| Column | Meaning |
| --- | --- |
| `chain` | `base`, `mainnet`, or `arbitrum`. |
| `token0`, `token1` | Token addresses as expected by the pool. |
| `poolAddress` | Pool contract address. |
| `timeWindowDays` | Lookback window in days (required for `minuteBin` strategy, blank for `blockLastPrice`). |
| `walletIndex` | Index into `WALLETS_JSON`. |
| `requireLido` | `true` to enable Lido rate detrending (equivalent to `detrend=wsteth`). |
| `safetyMarginPercent` | Buffer below the liquidation LTV. |
| `roundingMarginPercent` | Extra cushion when rounding borrow targets. |
| `targetNumTrades` | Number of leverage/deleverage cycles, used for computing target LTV. |
| `approveToken` | Whether to push token approvals before each swap. |
| `rollingRateLimitPeriodSec` | RPC throttling window in seconds (must match for all rows). |
| `rollingRateLimitNumRequest` | RPC max calls per window (must match for all rows). |
| `logFile` | `true` to write a per-pair log file; `false` to print to console. |
| `flashLoan` | Flash loan mode: `token0`, `token1`, `both`, or `none`. |
| `estimateGas` | `true` to use gas estimation RPC calls; `false` to use fixed gas limits (must match for all rows). |
| `thresholdMethod` | Signal threshold method: `percentile` or `bps`. |
| `slippageMethod` | Swap slippage calculation: `adaptive` (fixed %) or `targetBps` (mean-based). |

#### Conditionally-Required Columns

| Column | Required When | Meaning |
| --- | --- | --- |
| `highPercentile`, `lowPercentile` | `thresholdMethod=percentile` | Percentile bands that gate the mean-reversion signal. |
| `signalBps` | `thresholdMethod=bps` | BPS deviation from mean for signal threshold. |
| `binSize` | `strategyType=minuteBin` | Seconds per aggregation bucket. |
| `windowBlocks` | `strategyType=blockLastPrice` | Number of blocks for lookback. |
| `executionSignalBpsDiff` | `slippageMethod=targetBps` | BPS adjustment from signal price for execution. Positive=stricter, Negative=looser, Zero=at signal price. |

#### Optional Columns

| Column | Default | Meaning |
| --- | --- | --- |
| `strategyType` | `minuteBin` | Aggregation: `minuteBin` (time-based) or `blockLastPrice` (block-based). |
| `mode` | `trade` | `trade` executes live; `dataCollection` records signals/quotes without trading (see DC mode columns below). |
| `dex` | `uniswap-v3` | Pool adapter: `uniswap-v3`, `curve`, `fluid-dex`, `aerodrome-slipstream`, `pancakeswap-v3`. See `services/poolAdapters/`. |
| `detrend` | -- | Comma-separated rate symbols for price detrending (e.g. `wsteth`). Rate metadata in `config/rateTokens.js`. |
| `borrowDirection` | `both` | Restrict expected borrow directions: `token0`, `token1`, or `both`. |
| `flashLoanExecutorAddress` | -- | Per-pair override for the on-chain executor address. |
| `quoteIpIndices` | -- | Comma-separated indices into `QUOTE_FLOATING_IPS` for aggregator IP rotation. |
| `quoteNetGas` | `false` | Rank quotes by net value (output − gas cost in USD) instead of raw output. |
| `manualSignal` | `false` | Start in manual signal mode (automatic signals disabled, use REPL to trigger). |
| `skipOutlierRemoval` | `false` | Skip outlier removal in mean calculation. |

Signal and slippage are independently configurable. Example: use percentile thresholds for signals but targetBps for execution filtering.

#### Data Collection (DC) Mode Columns

Used only when `mode=dataCollection`. DC mode sweeps many (windowBlocks, BPS) combinations per block using virtual positions (no on-chain execution) and logs signals + quote deviations to NDJSON.

| Column | Meaning |
| --- | --- |
| `dcWindowBlocks` | Comma-separated lookback window sizes in blocks to sweep. |
| `dcBpsValues` | Comma-separated BPS deviations to sweep. |
| `dcQuoteAmountsToken0`, `dcQuoteAmountsToken1` | Comma-separated swap sizes to quote per direction. |
| `dcOutputFile` | Output NDJSON filename (stored under the run folder). |
| `dcFetchQuotes` | `true` to fetch aggregator quotes; `false` for signals-only. |
| `dcQuoteBlocksDefault`, `dcQuoteBlocksOverrides` | Quote-fetch frequency (every N blocks, with per-combo overrides). |
| `dcSamplePeriodMinutes` | Historical sampling period for threshold computation. |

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
node index.js --config-csv config.csv
```

This command will:
1. Backfill historical swaps and (optionally) detrend rates for each row via `services/rawDataCache/`.
2. Start WebSocket listeners for live pool Swap events and block headers (one chain-shared block subscription via `services/chainWss.js`).
3. Evaluate the mean-reversion signal and dispatch trades via `services/executor.js`.
4. Persist NDJSON data plus logs under a timestamped folder (`YYYYMMDD_HHMMSS_<runType>/`) with a `latest_<runType>` symlink.

#### CLI Flags

| Flag | Default | Purpose |
| --- | --- | --- |
| `--config-csv <path>` | -- | Path to the pair config CSV. |
| `--run-type <test\|dc\|live>` | `test` | Run category; appended to the output folder name and used for the `latest_<runType>` symlink. |
| `--resume` | off | Resume into `latest_<runType>` instead of creating a new folder. |
| `--dc-no-resume` | off | In DC mode, do not auto-resume even if a prior run exists. |
| `--command-file <path>` | -- | Execute REPL commands from a file instead of reading from stdin. |
| `--command-chain <chain>` | -- | Restrict command-file execution to pairs on a given chain. |
| `--command-wallet <index>` | -- | Restrict command-file execution to pairs on a given wallet. |
| `--command-pairs <indices>` | -- | Restrict command-file execution to comma-separated CSV row indices. |

Per-pair flags (one of each repeated per pair) exist for every CSV column — see `config/configParser.js` for the authoritative list. The `--config-csv` form is preferred for multi-pair runs.

#### Environment Variables

| Variable | Purpose |
| --- | --- |
| `DRY_RUN=true` | Compute signals but skip execution. |
| `SINGLE_CYCLE=true` | Run one signal cycle then exit. |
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
| `signal inject <BPS>` | | Inject a synthetic swap at a BPS offset from mean (DC mode only). |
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
| `ip` | | Show/assign aggregator IP pool slots (`QUOTE_FLOATING_IPS`). |
| `status` | `st` | Show current pair status. |
| `stop` | `exit`, `quit`, `q` | Stop the system gracefully. |
| `help` | `h`, `?` | Show available commands. |

**Modifiable config keys:** `highPercentile`, `lowPercentile`, `signalBps`, `executionSignalBpsDiff`, `thresholdMethod`, `slippageMethod`, `dryRun`, `flashLoan`, `approveToken`.

## Architecture

### Signal Detection and Execution Pipeline

1. **Data collection** -- `subscribeSwap.js` listens for pool `Swap` events via a DEX-specific adapter in `services/poolAdapters/` (`uniswapV3`, `curve`, `fluid`, `aerodromeSlipstream`). `chainWss.js` owns one shared WebSocket per chain that intercepts raw `newHeads` to populate `BlockTimestampCache` and forward blocks to subscribers.
2. **Aggregation** -- Strategies (`MinuteBinStrategy`, `BlockLastPriceStrategy`) bin swap data into price series, stored in the struct-of-arrays `CleanDataArray` for cache-friendly sweeping.
3. **Mean and thresholds** -- `ArithmeticMeanStrategy` computes mean and percentile/BPS thresholds with optional MAD-based outlier removal. Optional `detrend` tokens (e.g. `wsteth`) are resolved by `rateFetcher.js` and applied to the price series.
4. **Signal** -- `PositionStateMachine.determineSignal()` classifies current price relative to thresholds into four signals: `TOKEN0_BUY`, `TOKEN1_MEAN_REVERT`, `TOKEN0_MEAN_REVERT`, `TOKEN1_BUY`.
5. **Position determination** -- `PositionStateMachine.determinePosition()` reads lending provider state to classify current portfolio (e.g., `NEUTRAL`, `TOKEN0_SUPPLY`, `TOKEN0_FULLY_LEVERAGED`).
6. **Action selection** -- State machine maps (position, signal) pairs to actions (e.g., `LONG_TOKEN0`, `CLOSE_LONG_TOKEN1_AND_SUPPLY`). Flash loan mode enables combined actions that skip the `NEUTRAL` resting state.
7. **Execution** -- `ActionRegistry` dispatches to handlers: `LeverageHandler`, `SupplyWithdrawHandler`, `ErrorFixHandler`.

### Aggregator System

Modular adapter pattern in `aggregator/adapters/`. Each adapter exports `getQuote()` and optionally `swap()`. Only adapters registered in `aggregator/list.js` participate in races; others exist as implementations gated on credentials:

| Adapter | Status | Notes |
| --- | --- | --- |
| ParaSwap | Active | Full quote + swap; supports `getSlippage` callback for targetBps mode. |
| KyberSwap | Active | Full quote + swap; supports `getSlippage` callback for targetBps mode. |
| Odos | Active | Full quote + swap; slippage locked in first API call, filtered post-quote. |
| UniswapDirect | Quote-only | On-chain QuoterV2 `staticCall`. Fire-and-forget informational comparison, not counted in the race threshold. |
| Matcha (0x) | Disabled | Implementation present; requires `ZERO_X_API_KEY`. |
| 1inch | Disabled | Implementation present; requires `INCH_API_KEY` (KYC). |

**Race-to-threshold** (`aggregator/quoteComparison/raceToThreshold.js`): Adapters race in parallel. Execution proceeds as soon as `MIN_QUOTES_THRESHOLD` (default 2) resolve successfully. Late results fire callbacks for logging. Quote ranking (raw output or net-of-gas via `quoteNetGas`) lives in `quoteProcessor.js`.

**IP rotation** (`aggregator/ipPool.js`): When `QUOTE_FLOATING_IPS` is set, quote fetches can be bound to specific source IPs via `quoteIpIndices` per pair. Use the REPL `ip` command to inspect/reassign slots. Pairs are bound at initialization via `bindPairIPs()`.

### Lending Provider Abstraction

The `leverage/providers/` module provides a unified interface for DeFi lending. All concrete providers inherit from `BaseProvider` (in `base.js`), which also defines `LendingBehavior` and `EarningBehavior` mixins:

- `ILendingProviderManager` / `LendingProviderManager` -- interface and orchestrator that discovers markets and selects the best per role.
- `AaveProvider` -- Aave V3 (USD-based LTV via Chainlink).
- `MorphoLendingProvider`, `MorphoEarningProvider` -- Morpho Blue lending + ERC4626 vaults (ratio-based LTV via oracle).
- `CompoundV3Provider` -- Compound V3 markets.
- `EulerProvider`, `EulerEarningProvider` -- Euler V2 lending + earn.
- `FluidLendingProvider` -- Fluid lending.

Market selection considers liquidity, rates, and existing position state. The REPL `markets`, `setmarket`, and `recompute` commands expose manual control.

### Flash Loan Execution

The `leverage/flashLoan/` module enables atomic leverage/deleverage:

- `FlashLoanExecutor` -- JS wrapper for the on-chain `FlashLoanExecutor.sol` contract.
- Flash loan sources: Balancer, Morpho Blue (`FlashLoanProvider` enum).
- Supported lending protocols: Aave, Morpho Blue, Compound V3, Euler, Fluid (`LendingProtocol` enum).
- Combined-operation supply targets: Aave, Morpho ERC4626 vault (`SupplyProtocol` enum).
- Four on-chain operations (`Operation` enum): `LEVERAGE`, `DELEVERAGE`, `WITHDRAW_AND_LEVERAGE`, `DELEVERAGE_AND_SUPPLY`.
- Three user-contribution scenarios: debt token, collateral token, or existing position.
- Combined actions (`WITHDRAW_AND_LONG_*`, `CLOSE_LONG_*_AND_SUPPLY`) eliminate intermediate `NEUTRAL` state.
- `quoteHelper.js` -- optimized quote fetching with gas-aware net value ranking.
- Fixed gas limits in `config/gas.js` save ~400ms per operation by skipping `eth_estimateGas`.
- `services/deployExecutor.js` auto-deploys `FlashLoanExecutor.sol` if the per-chain/per-wallet address is missing from `.env`; `envWriter.js` persists the new address.

### Multicall Infrastructure

`services/multicall.js` uses the Multicall3 contract (same address on all EVM chains) to batch on-chain read operations:

- Reduces N RPC calls to 1
- Atomic snapshot (all calls read from same block)
- Per-call error handling (one failure does not abort others)

### Data Collection (DC) Mode

When `mode=dataCollection` is set on a row, the pair runs without an on-chain wallet or lending providers. Instead, `DataCollectionExecutor` sweeps every (`windowBlocks`, BPS) combination on each finalized block:

1. **Signal phase** -- For each combo, slice the clean data window, run `ArithmeticMeanStrategy.getThresholdInfo()`, feed through a `VirtualPositionTracker` (using `PositionStateMachine` in flash-loan mode), record triggered combos.
2. **Quote phase** -- Group triggered combos by swap direction; fetch one aggregator quote per group via `QuoteCoordinator` (wait for all adapters, not just 2).
3. **Log phase** -- Append `signal`, `quote`, `threshold_entry`, `in_threshold`, `inject`, `legend`, `session_start`, `session_stop` records to the output NDJSON via `NdjsonLogger`.

The `signal inject <BPS>` REPL command injects synthetic swaps for benchmarking. See the DC-specific CSV columns above.

### Raw Data Cache

`services/rawDataCache/` provides persistent on-disk NDJSON caching under `raw_data/`:

- `swapCache.js` -- per-pool swap cache with incremental forward/backward cursor fetching (no 5000-entity skip limit).
- `rateCache.js` -- generic historical rate cache (replaces the old Lido-specific fetcher).
- `blockCache.js` / `blockTimestamps.js` -- subgraph-first block timestamp resolution with RPC fallback (used by DC mode and historical backfills).
- `cursorFetch.js` -- unlimited cursor pagination with parallel chunk fetch and shared-semaphore concurrency.
- `helpers.js` -- atomic meta save, fetch-range computation, NDJSON I/O.

### Config System

- `config/configParser.js` -- parses CLI flags and CSV rows into normalized config objects; defines `ALL_CONFIG_KEYS`, `REQUIRED_KEYS`, and `VALID_RUN_TYPES`.
- `config/configValidation.js` -- shared validation helpers used at startup and for runtime updates via the REPL `config update` command. Supports live modification of signal parameters, slippage methods, flash loan mode, and more without restarting.
- `config/rateTokens.js` -- metadata for `detrend` symbols (e.g. `wsteth`).
- `config/slippageConfig.csv` -- per-pair baseline slippage overrides.

## Repo Structure

```
config/
  abis/                ABIs: aave, chainlink, erc20, flashLoanExecutor, lido, uniswap, wsteth
  addresses.js         Contract addresses by chain (tokens, Aave pools)
  chains.js            Chain IDs and average block times
  configParser.js      CLI/CSV config parsing (ALL_CONFIG_KEYS, VALID_RUN_TYPES)
  configValidation.js  Validation helpers + runtime config update support
  gas.js               Fixed gas limits by operation type
  rateTokens.js        Metadata for `detrend` rate tokens
  urls.js              RPC, WebSocket, subgraph URLs; executor address resolution
  slippageConfig.csv   Per-pair adaptive slippage configuration

aggregator/
  adapters/
    kyberswap.js, paraswap.js, odos.js   Active (quote + swap)
    uniswapDirect.js                     Quote-only (QuoterV2 staticCall)
    matcha.js, 1inch.js                  Disabled (need API keys)
  quoteComparison/
    raceToThreshold.js  Race N adapters, proceed after threshold met
    quoteProcessor.js   Quote ranking (raw or net-of-gas), net value calc, late-quote logging
    index.js            Re-exports
  utils/                Transaction helpers (sendTx, extractSettledAmount, parse, getTxs)
  list.js               Active adapter registry + approval address helper
  ipPool.js             Source-IP rotation for aggregator quotes (QUOTE_FLOATING_IPS)
  swapUtils.js          Core swap orchestration (quote fetching, execution, slippage)
  slippageConfig.js     Adaptive slippage configuration
  slippageHistory.js    Slippage history tracking
  aggregatorFunctions.js  Shared aggregator utilities
  cli.js                Standalone CLI for manual quote/swap operations

services/
  SignalExecutor.js      Main execution flow: thresholds -> signal -> position -> action
  positionStateMachine.js  Stateless state machine: signal + position -> action mapping
  meanRevertSignal.js    Signal helpers and re-exports
  constants.js           Signal, Position, Action enums
  strategies/
    aggregation/         MinuteBinStrategy, BlockLastPriceStrategy, AggregationStrategy (base)
    mean/                ArithmeticMeanStrategy, MeanStrategy (base), wasmCompute (WASM loader)
  actions/
    ActionRegistry.js    Dispatches actions to appropriate handlers
    ActionContext.js     Immutable context for action execution
    ActionHandler.js     Abstract base class
    LeverageHandler.js   Flash loan leverage/deleverage actions
    SupplyWithdrawHandler.js  Supply/withdraw to lending providers
    ErrorFixHandler.js   Corrective actions for error positions
  swap/
    SwapExecutor.js      Aggregator swap execution
    SlippageStrategy.js  Slippage calculation strategies
    ISwapExecutor.js     Interface definition
    swapConstants.js     Swap-related constants
  poolAdapters/          Per-DEX pool adapters for Swap event decoding and price parsing:
    IPoolAdapter.js      Interface
    registry.js          Factory keyed on `dex` config value
    uniswapV3.js, curve.js, fluid.js, aerodromeSlipstream.js  Implementations
  rawDataCache/          Persistent on-disk NDJSON cache (see Raw Data Cache section)
    cursorFetch.js       Unlimited cursor pagination + parallel chunk fetch
    swapCache.js         Per-pool swap cache
    rateCache.js         Generic historical rate cache (replaces old Lido fetcher)
    blockCache.js, blockTimestamps.js   Historical block timestamp resolution (subgraph + RPC)
    helpers.js           Atomic meta save, range computation, NDJSON I/O
  dataCollection/        DC mode (mode=dataCollection)
    DataCollectionExecutor.js  Sweeps (windowBlocks, BPS) combos per block
    VirtualPositionTracker.js  Per-combo virtual position state (no RPC)
    QuoteCoordinator.js  Wraps getComparedQuotes; waits for all adapters
    NdjsonLogger.js      Re-export of shared logger
    initializeDCPair.js  DC pair setup (no wallet/signer/lending)
  repl.js                Interactive REPL with all runtime commands
  executor.js            Pipeline orchestration (data -> signal -> execution loop)
  pairInitializer.js     Pair setup: providers, markets, subscriptions
  pairHelpers.js         Shared init helpers (detrend parsing, etc.)
  dataStore.js           In-memory swap data storage
  cleanDataManager.js    Data cleaning and outlier removal
  CleanDataArray.js      Struct-of-arrays container (TypedArrays) for clean data
  chainWss.js            Per-chain unified WebSocket manager (shared newHeads subscription)
  subscribeSwap.js       Pool Swap-event subscription (via poolAdapters)
  subscribeBlocks.js     newHeads subscription helpers
  BlockTimestampCache.js Promise-based cache for live block timestamps from newHeads
  testEthSubscribe.js    WebSocket eth_subscribe diagnostic utility
  multicall.js           Multicall3 batching for on-chain reads
  TokenService.js        Unified token metadata, balances, and contract instances
  PositionCache.js       Position data caching
  rateFetcher.js         Generic live exchange-rate fetcher (wstETH, etc.)
  rateLimiter.js         RPC rate limiting with rolling windows
  serialQueue.js         Sequential task execution queue
  wallets.js             Wallet parsing from WALLETS_JSON
  logger.js              Structured logging (trade logs, milestones, console output)
  NdjsonLogger.js        Fire-and-forget NDJSON writer (shared)
  deployExecutor.js      Auto-deploy FlashLoanExecutor if address missing
  envWriter.js           Serialized .env writer for concurrent pair deploys
  retry.js               Retry with exponential backoff
  asyncUtils.js          Async utility helpers
  fetchHistorical.js     Historical swap entry point (delegates to rawDataCache)
  utils.js               General utilities (position fetching, gas overrides, etc.)

leverage/
  flashLoan/
    executor.js                  FlashLoanExecutor class (JS wrapper for contract)
    quoteHelper.js               Quote fetching with gas-aware ranking for flash loans
    index.js                     Flash loan module entry point; liquidity checks
    contracts/FlashLoanExecutor.sol  Solidity contract for atomic operations
    scripts/Deploy.s.sol         Foundry deploy script
    README.md                    Contract-level documentation
  providers/
    ILendingProviderManager.js   Interface
    manager.js                   LendingProviderManager (multi-provider orchestration)
    base.js                      BaseProvider, LendingBehavior, EarningBehavior mixins
    aaveProvider.js              Aave V3 (USD-based)
    morphoLendingProvider.js     Morpho Blue lending (ratio-based)
    morphoEarningProvider.js     Morpho Blue vaults
    compoundV3Provider.js        Compound V3
    eulerProvider.js             Euler V2 lending
    eulerEarningProvider.js      Euler V2 earn
    fluidLendingProvider.js      Fluid lending
    index.js                     Re-exports
  aave.js                Low-level Aave V3 contract interactions
  morpho.js              Low-level Morpho Blue contract interactions
  compoundV3.js          Low-level Compound V3 interactions
  euler.js               Low-level Euler V2 interactions
  fluid.js               Low-level Fluid interactions
  flashLoanLeverage.js   High-level flash-loan leverage/deleverage orchestration
  operations.js          Operation sequencing (supply, borrow, repay, withdraw flows)
  leverageCalculator.js  USD-based and ratio-based leverage calculations
  legacy.js              Retained GraphQL helpers
  utils.js               Leverage utility helpers

scripts/
  analyzeBlockSwapTiming.js  Block/swap timing analysis
  rpcLatency.js              RPC latency benchmarking
  check-balances.cjs         Multicall3-based wallet + lending balance report
  generate-test-wallets.js   Derive BIP-44 test wallets from a mnemonic
  prepare-wallets.js         Unwind positions + fund test wallets
  revoke-approvals.js        Revoke token + aToken + variableDebtToken + Morpho approvals
  lib/                       Shared helpers (positionUnwinder, walletFunder, walletScanner)
  dc-analysis/quoteDeviation.js  Analyze DC-mode quote deviation NDJSON

test/
  unit/           Unit tests (48 files; mocks only, no network)
  integration/    Integration tests (38 files; Anvil fork + mocks)
  e2e/            End-to-end tests (fork + real aggregator APIs)
  live/           Live-network tests (read-only subscriptions)
  benchmark/      Performance benchmarks
  swapTiming/     Swap timing analysis tests
  fixtures/       Test fixtures (swapFixtures.js, testConfig.csv)
  helpers/        Test helpers (forkUtils, mockAggregator, testConfig, positionHelper, checkBalance)
  README.md       Detailed test documentation

wasm/
  compute-stats/
    src/lib.rs       Rust source: compute_stats_fast, compute_stats_mad,
                     compute_stats_multi_window, compute_twap
    Cargo.toml       Crate config (wasm-bindgen, opt-level 3, LTO)
    pkg/             Built WASM artifacts (generated by `npm run build:wasm`)

index.js             Entry point: wires configs, data fetchers, signals, execution
errors.js            Custom error types
foundry.toml         Foundry config for Solidity contract compilation
```

## Testing

```bash
npm test                  # Unit tests (no network)
npm run test:unit         # Same as `npm test`
npm run test:integration  # Integration tests (Anvil fork required)
npm run test:fork         # Fork tests
npm run test:all          # All tests
```

Uses Node.js built-in test runner (`node --test`). See `test/README.md` for fork-test prerequisites, common pitfalls, and writing guidelines.

## Dependencies

Key runtime dependencies (see `package.json` for exact versions):

| Package | Purpose |
| --- | --- |
| `ethers` (v6) | Provider, contract calls, ABI encoding |
| `viem` / `wagmi` | Required by Morpho SDK |
| `@morpho-org/*` | Morpho Blue SDK (API, on-chain, liquidation) |
| `axios`, `undici` | HTTP clients (aggregators; IP-pool bound requests) |
| `commander` | CLI argument parsing |
| `graphql` / `graphql-request` / `graphql-tag` | Subgraph queries |
| `jstat` | Statistical fallback (WASM module is the fast path) |
| `dotenv` | Environment variable loading |
| `evm-maths` | EVM precision math (used by Morpho SDK) |
