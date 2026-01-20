# Quick Start

This repo executes Uniswap V3 data collection, Lido state tracking, swap execution, and aggregator-powered trades. The main entry point is `index.js`, which can be driven entirely from `config.csv` so you can monitor multiple pools with a single command.

### Requirements
- Node.js 18+ and npm.
- Access to RPC + WebSocket endpoints for Base, Ethereum mainnet, and Arbitrum (QuickNode or similar).
- A funded wallet set through `WALLETS_JSON` (array of `{ sk, pk }` objects) in `.env`.

### 1. Install dependencies
```bash
npm install
```

### 2. Configure environment
Populate `.env` (see the committed sample) with the following keys:

| Key | Purpose |
| --- | --- |
| `RPC_URL_{CHAIN}` / `WS_RPC_URL_{CHAIN}` | HTTPS and WebSocket RPC endpoints per chain (`BASE`, `MAINNET`, `ARBITRUM`). |
| `UNISWAP_SUBGRAPH_URL_{CHAIN}` | The Graph endpoints for Uniswap V3 on each chain. |
| `LIDO_SUBGRAPH_URL`, `LIDO_ADDRESS`, `LIDO_FILE` | Used when `requireLido` is enabled for a pair. |
| `WALLETS_JSON` | JSON array of signing wallets; `walletIndex` selects the entry. |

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
| `windowBlocks` | — | Number of blocks for lookback (required for `blockLastPrice` strategy). |
| `thresholdMethod` | `percentile` | Signal threshold method: `percentile` (from distribution) or `bps` (fixed deviation). |
| `signalBps` | — | BPS deviation from mean for signal threshold (required for `thresholdMethod=bps`). |
| `slippageMethod` | `adaptive` | Swap slippage calculation: `adaptive` (fixed %) or `targetBps` (mean-based). |
| `executionSignalBpsDiff` | — | BPS adjustment from signal price for execution (required for `slippageMethod=targetBps`). Positive=stricter, Negative=looser, Zero=at signal price. |
| `manualSignal` | `false` | Start in manual signal mode (automatic signals disabled, use REPL to trigger). |
| `skipOutlierRemoval` | `false` | Skip outlier removal in mean calculation. |

Signal and slippage are independently configurable. Example: use percentile thresholds for signals but targetBps for execution filtering.

#### Strategy Modes

**Time-based (`minuteBin`)** — aggregates swaps into fixed time buckets:
```csv
chain,...,timeWindowDays,binSize,strategyType,windowBlocks
base,...,7,120,minuteBin,
```

**Block-based (`blockLastPrice`)** — aggregates swaps by block number:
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
2. Start websocket listeners for live swaps.
3. Evaluate the mean-reversion signal and dispatch trades via `services/executor.js`.
4. Persist NDJSON data plus logs under a timestamped folder in the repo root.

#### Environment Variables

| Variable | Purpose |
| --- | --- |
| `DRY_RUN=true` | Compute signals but skip execution. |
| `DURATION_SECONDS=N` | Auto-stop after N seconds. |

#### Interactive REPL Commands

When running, an interactive terminal provides runtime control:

| Command | Description |
| --- | --- |
| `pair <N>` | Switch to pair N. |
| `pairs` | List all pairs. |
| `signal <SIGNAL>` | Force a signal and run cycle. |
| `cycle` | Run one pipeline cycle. |
| `pause` / `resume` | Control automatic cycles. |
| `status` | Show current state. |
| `stop` | Stop gracefully. |
| `help` | Show available commands. |

**Direct CLI mode:** You can skip `config.csv` by repeating flags for each pair:
```bash
# Time-based strategy (minuteBin)
node index.js \
  --chain base \
  --token0 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 \
  --token1 0x4200000000000000000000000000000000000006 \
  --pool-address 0x20E068D76f9E90b90604500B84c7e19dCB923e7e \
  --time-window-days 7 \
  --high-percentile 85 \
  --low-percentile 15 \
  --bin-size 120 \
  --wallet-index 0 \
  --require-lido true \
  --safety-margin-percent 1.5 \
  --rounding-margin-percent 0.1 \
  --target-num-trades 10 \
  --approve-token false \
  --rolling-rate-limit-period-sec 1 \
  --rolling-rate-limit-num-request 15 \
  --log-file true \
  --flash-loan both \
  --estimate-gas false

# Block-based strategy (blockLastPrice)
node index.js \
  --chain base \
  --token0 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 \
  --token1 0x4200000000000000000000000000000000000006 \
  --pool-address 0x20E068D76f9E90b90604500B84c7e19dCB923e7e \
  --strategy-type blockLastPrice \
  --window-blocks 3600 \
  --high-percentile 85 \
  --low-percentile 15 \
  --bin-size 120 \
  --wallet-index 0 \
  --require-lido true \
  --safety-margin-percent 1.5 \
  --rounding-margin-percent 0.1 \
  --target-num-trades 10 \
  --approve-token false \
  --rolling-rate-limit-period-sec 1 \
  --rolling-rate-limit-num-request 15 \
  --log-file true \
  --flash-loan both \
  --estimate-gas false

# With BPS-based thresholds and targetBps slippage
node index.js \
  --chain base \
  --token0 0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452 \
  --token1 0x4200000000000000000000000000000000000006 \
  --pool-address 0x20E068D76f9E90b90604500B84c7e19dCB923e7e \
  --time-window-days 7 \
  --high-percentile 85 \
  --low-percentile 15 \
  --bin-size 120 \
  --wallet-index 0 \
  --require-lido true \
  --safety-margin-percent 1.5 \
  --rounding-margin-percent 0.1 \
  --target-num-trades 10 \
  --approve-token false \
  --rolling-rate-limit-period-sec 1 \
  --rolling-rate-limit-num-request 15 \
  --log-file true \
  --flash-loan both \
  --estimate-gas false \
  --threshold-method bps \
  --signal-bps 50 \
  --slippage-method targetBps \
  --execution-signal-bps-diff -100
```
Repeat the block to monitor multiple pools in one process.

### 5. Aggregator CLI for manual swaps
The `aggregator/cli.js` binary exposes quote + swap helpers that share the same wallet parsing logic:

```bash
# Quote from a supported adapter (currently only kyberswap is supported)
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

# Repo Structure

- `config/` – Consolidated configuration: `chains.js` (RPC/WS URLs, chain IDs), `addresses.js` (contract addresses), `urls.js` (subgraph URLs), `historical.js` (fetch settings), `configParser.js` (CLI/CSV parsing), and `configValidation.js` (runtime config updates).
- `services/` – Runtime logic:
  - Data: `dataStore.js`, `cleanDataManager.js`, `fetchHistorical*.js`, `subscribeSwap.js`, `subscribeBlocks.js`
  - Strategies: `strategies/aggregation/` (`MinuteBinStrategy`, `BlockLastPriceStrategy`)
  - Signal: `meanRevertSignal.js`, `SignalExecutor.js`, `positionStateMachine.js`, `constants.js`
  - Execution: `executor.js`, `pairInitializer.js`, `lidoFetcher.js`
  - Actions: `actions/` (`ActionRegistry`, `LeverageHandler`, `SupplyWithdrawHandler`, `ErrorFixHandler`)
  - Utilities: `rateLimiter.js`, `serialQueue.js`, `logger.js`, `wallets.js`, `repl.js`, `TokenService.js`
- `aggregator/` – Modular swap aggregator with adapters (`adapters/*.js`), transaction utilities (`utils/`), and CLI entrypoint.
- `leverage/` – DeFi lending integrations: `aave.js`, `morpho.js`, `flashLoanLeverage.js`, `operations.js`, `leverageCalculator.js`, and `providers/` for multi-provider position management.
- `test/` – Unit, integration, and e2e tests organized by module.
- `index.js` – Entry point that wires configs, data fetchers, signals, and execution together.
- `config.csv` – Source of truth for pools; consumed when `--config-csv` is supplied.

## Sample configuration and offline tests

Portfolio copy. Trading CSVs outside the test fixtures contain column headers only. Supply your own configuration and endpoints for the operations you intend to run. Research paths are relative to the repository root. Local fork tests that use a signer read a disposable local Anvil key from `ANVIL_TEST_PRIVATE_KEY`. Never supply a funded key to local test suites.
