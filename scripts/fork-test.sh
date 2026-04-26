#!/usr/bin/env bash
#
# Full-pipeline fork test.
#
# Starts an Anvil fork of the target chain, deploys a fresh FlashLoanExecutor,
# then launches `node index.js` with env vars pointing at the fork.
# The pipeline handles all token/protocol approvals during init.
# Wallet balances and positions are inherited from the forked chain state.
#
# Prerequisites:
#   - Foundry installed (forge, anvil, cast)
#   - .env with RPC_URL_*, WALLETS_JSON, UNISWAP_SUBGRAPH_URL_*
#
# ── Quick reference ───────────────────────────────────────────
#
# 1a. Fresh start (fork + deploy + pipeline):
#      ./scripts/fork-test.sh --chain base --csv combinedconfig_test_all_1_copy.csv --port 8545
#
# 1b. Fork only (no deploy, no pipeline — just Anvil):
#      source .env && anvil --fork-url $RPC_URL_BASE --port 8545 --block-time 2 &
#
# 2. Stop pipeline, keep fork alive:
#      Ctrl+C
#
# 3. Resume pipeline against same fork (keeps all state — positions, approvals, etc.):
#      source .fork-env-base && node index.js --config-csv combinedconfig_test_all_1_copy.csv --run-type test
#
# 4. Full restart (kill fork on specific port, fresh state, redeploy):
#      kill $(lsof -ti :8545) && ./scripts/fork-test.sh --chain base --csv combinedconfig_test_all_1_copy.csv --port 8545
#
# ── Notes ─────────────────────────────────────────────────────
#   - `source .fork-env-<chain>` is required before resume — it points RPC at Anvil.
#   - Anvil auto-mines blocks every BLOCK_TIME seconds (default 2s).
#   - Aggregator quotes hit real APIs — match the fork if drift is small (minutes).
#   - Subgraph URLs stay real (historical swap data is chain-agnostic).
#   - The fork is read-only to mainnet; all writes are local.
#
# ── REPL commands (with manualSignal=TRUE in CSV) ─────────────
#   signal arm TOKEN0_BUY      open leveraged position (borrow token1, buy token0)
#   signal arm TOKEN1_BUY      open leveraged position (borrow token0, buy token1)
#   signal inject 15           inject signal at +15 BPS from mean
#   signal inject -10          inject signal at -10 BPS from mean

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$PROJECT_ROOT"

# ── Defaults ──────────────────────────────────────────────────
CHAIN=""
CSV=""
PORT=8545
BLOCK_TIME=2
EXTRA_ENV=()
NODE_ARGS=()

# ── Usage ─────────────────────────────────────────────────────
usage() {
  echo "Usage: $0 --chain <base|mainnet|arbitrum> --csv <config.csv> [options] [-- extra_args]"
  echo ""
  echo "Options:"
  echo "  --chain <name>       Chain to fork (required)"
  echo "  --csv <file>         Config CSV for the pipeline (required)"
  echo "  --port <N>           Anvil port (default: 8545)"
  echo "  --block-time <N>     Auto-mine interval seconds (default: 2)"
  echo "  --                   Remaining args: KEY=VAL env overrides or flags for index.js"
  exit 1
}

# ── Parse args ────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
  case "$1" in
    --chain)          CHAIN="$2"; shift 2 ;;
    --csv)            CSV="$2"; shift 2 ;;
    --port)           PORT="$2"; shift 2 ;;
    --block-time)     BLOCK_TIME="$2"; shift 2 ;;
    -h|--help)        usage ;;
    --)               shift
                      for arg in "$@"; do
                        if [[ "$arg" == *=* ]]; then
                          EXTRA_ENV+=("$arg")
                        else
                          NODE_ARGS+=("$arg")
                        fi
                      done
                      break ;;
    *)                echo "Unknown option: $1"; usage ;;
  esac
done

[[ -z "$CHAIN" ]] && { echo "Error: --chain is required"; usage; }
[[ -z "$CSV" ]]   && { echo "Error: --csv is required"; usage; }
[[ ! -f "$CSV" ]] && { echo "Error: CSV file not found: $CSV"; exit 1; }

# ── Load .env ─────────────────────────────────────────────────
if [[ -f .env ]]; then
  set -a; source .env; set +a
else
  echo "Error: .env not found in $PROJECT_ROOT"; exit 1
fi

# ── Resolve fork RPC ──────────────────────────────────────────
case "$CHAIN" in
  base)     FORK_RPC="${RPC_URL_BASE:?RPC_URL_BASE not set in .env}" ;;
  mainnet)  FORK_RPC="${RPC_URL_MAINNET:?RPC_URL_MAINNET not set in .env}" ;;
  arbitrum) FORK_RPC="${RPC_URL_ARBITRUM:?RPC_URL_ARBITRUM not set in .env}" ;;
  *)        echo "Unsupported chain: $CHAIN (use base, mainnet, or arbitrum)"; exit 1 ;;
esac

ANVIL_RPC="http://127.0.0.1:${PORT}"
ANVIL_WS="ws://127.0.0.1:${PORT}"
CHAIN_UPPER="$(echo "$CHAIN" | tr '[:lower:]' '[:upper:]')"
ANVIL_PID=""

# ── Cleanup ───────────────────────────────────────────────────
# Anvil survives pipeline exit so you can re-run node index.js against the same fork.
# To kill Anvil: pkill anvil (or re-run this script, which kills it in Step 2).
cleanup() {
  echo ""
  echo "Pipeline exited. Anvil still running (PID: ${ANVIL_PID:-unknown}) at ${ANVIL_RPC:-http://127.0.0.1:$PORT}"
  echo "To resume, run: source .fork-env-${CHAIN} && node index.js --config-csv $CSV --run-type test"
  echo "To kill, run:   kill ${ANVIL_PID:-\$(lsof -ti :$PORT)}"
}
trap cleanup EXIT

# ── Check prerequisites ──────────────────────────────────────
for cmd in forge anvil cast python3; do
  if ! command -v "$cmd" &>/dev/null; then
    echo "Error: $cmd not found."
    [[ "$cmd" == "python3" ]] && echo "Install Python 3" || echo "Install Foundry: https://getfoundry.sh"
    exit 1
  fi
done

# ── Step 1: Build contracts ──────────────────────────────────
echo "=== [1/7] Building FlashLoanExecutor ==="
forge build 2>&1 | tail -3

# ── Step 2: Start Anvil ─────────────────────────────────────
echo "=== [2/7] Starting Anvil fork of $CHAIN (port $PORT, block-time ${BLOCK_TIME}s) ==="

# Kill any Anvil on our port
if lsof -ti ":${PORT}" &>/dev/null; then
  echo "Killing existing process on port $PORT..."
  kill $(lsof -ti ":${PORT}") 2>/dev/null || true
  sleep 1
fi

anvil \
  --fork-url "$FORK_RPC" \
  --port "$PORT" \
  --block-time "$BLOCK_TIME" \
  --silent &
ANVIL_PID=$!
disown $ANVIL_PID

echo -n "Waiting for Anvil"
READY=false
for _ in $(seq 1 30); do
  if cast block-number --rpc-url "$ANVIL_RPC" &>/dev/null; then
    READY=true
    break
  fi
  echo -n "."
  sleep 0.5
done
echo ""

if ! $READY; then
  echo "ERROR: Anvil failed to start within 15s"
  exit 1
fi

FORK_BLOCK=$(cast block-number --rpc-url "$ANVIL_RPC")
CHAIN_ID=$(cast chain-id --rpc-url "$ANVIL_RPC")
echo "Anvil ready: chainId=$CHAIN_ID block=$FORK_BLOCK PID=$ANVIL_PID"

# ── Step 3: Deploy FlashLoanExecutor (per wallet) ────────────
echo "=== [3/7] Deploying FlashLoanExecutor per wallet ==="

# FlashLoanExecutor has owner = msg.sender, so each wallet needs its own.
ANVIL_DEFAULT_KEY="${ANVIL_TEST_PRIVATE_KEY:?Supply a disposable local Anvil test key}"
DEPLOY_WALLET_INDICES=$(echo "$WALLETS_JSON" | python3 -c "
import json, sys, csv
wallets = json.load(sys.stdin)
seen = set()
with open('$CSV') as f:
    reader = csv.DictReader(f)
    for row in reader:
        idx = int(row.get('walletIndex', 0))
        if idx not in seen and idx < len(wallets):
            seen.add(idx)
            sk = wallets[idx].get('sk') or wallets[idx].get('privateKey')
            pk = wallets[idx].get('pk', '')
            print(f'{idx}:{sk}:{pk}')
")

for entry in $DEPLOY_WALLET_INDICES; do
  W_IDX="${entry%%:*}"
  rest="${entry#*:}"
  W_SK="${rest%%:*}"
  W_ADDR="${rest##*:}"

  echo "  Deploying for wallet $W_IDX ($W_ADDR)..."

  # Fund wallet for deployment gas
  cast rpc anvil_setBalance "$W_ADDR" "0x56BC75E2D63100000" --rpc-url "$ANVIL_RPC" >/dev/null 2>&1

  PRIVATE_KEY="$W_SK" forge script \
    leverage/flashLoan/scripts/Deploy.s.sol \
    --rpc-url "$ANVIL_RPC" \
    --broadcast 2>&1 | grep -i 'deployed' || true

  ARTIFACT="broadcast/Deploy.s.sol/${CHAIN_ID}/run-latest.json"
  W_EXECUTOR=$(python3 -c "
import json, sys
with open('$ARTIFACT') as f:
    data = json.load(f)
for tx in data.get('transactions', []):
    if tx.get('transactionType') == 'CREATE':
        print(tx['contractAddress'])
        sys.exit(0)
sys.exit(1)
") || { echo "ERROR: Deploy failed for wallet $W_IDX"; exit 1; }

  # Verify
  CODE_SIZE=$(cast codesize "$W_EXECUTOR" --rpc-url "$ANVIL_RPC")
  echo "  Wallet $W_IDX: executor=$W_EXECUTOR ($CODE_SIZE bytes)"

  # Export per-wallet env var
  export "FLASH_LOAN_EXECUTOR_ADDRESS_${CHAIN_UPPER}_WALLET${W_IDX}=$W_EXECUTOR"
done

# ── Step 4: Fund wallets ───────────────────────────────────────
echo "=== [4/7] Funding wallets with ETH for gas ==="

WALLET_ADDRS=$(echo "$WALLETS_JSON" | python3 -c "
import json, sys, csv
wallets = json.load(sys.stdin)
seen = set()
with open('$CSV') as f:
    reader = csv.DictReader(f)
    for row in reader:
        idx = int(row.get('walletIndex', 0))
        if idx not in seen and idx < len(wallets):
            seen.add(idx)
            addr = wallets[idx].get('pk', '')
            print(f'{idx}:{addr}')
")

FUND_AMOUNT="0x56BC75E2D63100000"  # 100 ETH in hex wei

for entry in $WALLET_ADDRS; do
  IDX="${entry%%:*}"
  ADDR="${entry##*:}"
  if [[ -n "$ADDR" ]]; then
    cast rpc anvil_setBalance "$ADDR" "$FUND_AMOUNT" --rpc-url "$ANVIL_RPC" >/dev/null 2>&1
    BAL=$(cast balance "$ADDR" --rpc-url "$ANVIL_RPC" --ether)
    echo "  Wallet $IDX ($ADDR): ${BAL} ETH"
  fi
done

# ── Step 5: Seed wallet 0 (funding wallet) with ETH + WETH ────
echo "=== [5/7] Seeding wallet 0 with ETH + WETH ==="

SEED_WALLET=$(echo "$WALLETS_JSON" | python3 -c "import json,sys; print(json.load(sys.stdin)[0]['pk'])")
SEED_SK=$(echo "$WALLETS_JSON" | python3 -c "import json,sys; print(json.load(sys.stdin)[0]['sk'])")

# Give wallet 0 a large ETH balance for gas + wrapping
cast rpc anvil_setBalance "$SEED_WALLET" "0x152D02C7E14AF6800000" --rpc-url "$ANVIL_RPC" >/dev/null 2>&1  # 100000 ETH
echo "  ETH: 100000 ($SEED_WALLET)"

# Wrap ETH → WETH so prepare-wallets can fund ETH-derivative pairs
WETH_ADDR=$(python3 -c "
tokens = {'mainnet': '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', 'base': '0x4200000000000000000000000000000000000006', 'arbitrum': '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1'}
print(tokens.get('$CHAIN', ''))
")
if [[ -n "$WETH_ADDR" ]]; then
  cast send "$WETH_ADDR" "deposit()" --value 100ether --private-key "$SEED_SK" --rpc-url "$ANVIL_RPC" >/dev/null 2>&1
  echo "  WETH: 100 (wrapped)"
fi

# Note: non-ETH tokens (USDC, WBTC, etc.) come from wallet 0's forked mainnet balance.
# If wallet 0 lacks a token, prepare-wallets will skip funding for that pair.
# To test USD/BTC pairs, ensure wallet 0 has those tokens on mainnet before forking.

# ── Step 6: Run prepare-wallets ────────────────────────────────
echo "=== [6/7] Running prepare-wallets ==="

# Write fork env BEFORE prepare-wallets so it uses the fork RPC + executors
FORK_ENV="$PROJECT_ROOT/.fork-env-${CHAIN}"
cat > "$FORK_ENV" <<ENVEOF
export RPC_URL_${CHAIN_UPPER}="$ANVIL_RPC"
export WS_RPC_URL_${CHAIN_UPPER}="$ANVIL_WS"
export RPC_URL_${CHAIN_UPPER}_SEND="$ANVIL_RPC"
ENVEOF

# Save per-wallet executor addresses (deployed in step 3)
env | grep "^FLASH_LOAN_EXECUTOR_ADDRESS_${CHAIN_UPPER}_WALLET" | while read -r line; do
  echo "export $line" >> "$FORK_ENV"
done || true

# Append extra env overrides
for env_var in "${EXTRA_ENV[@]+"${EXTRA_ENV[@]}"}"; do
  echo "export $env_var" >> "$FORK_ENV"
done

source "$FORK_ENV"

node scripts/prepare-wallets.js --config-csv "$CSV" --chain "$CHAIN" --skip-scan 2>&1 | tail -40
echo ""

# ── Step 7: Launch pipeline ──────────────────────────────────
echo "=== [7/7] Launching pipeline ==="
echo ""
echo "  Chain:      $CHAIN (Anvil fork, block $FORK_BLOCK)"
echo "  Anvil:      $ANVIL_RPC (PID $ANVIL_PID)"
echo "  Executors:  (per-wallet, see .fork-env-${CHAIN})"
echo "  CSV:        $CSV"
echo "  Block time: ${BLOCK_TIME}s"
echo ""
echo "REPL commands for manual trading:"
echo "  signal arm TOKEN0_BUY     — leverage: borrow token1, buy token0"
echo "  signal arm TOKEN1_BUY     — leverage: borrow token0, buy token1"
echo "  signal inject 15          — inject at +15 BPS (no block wait)"
echo "  signal inject -10         — inject at -10 BPS"
echo ""
echo "Fork env saved to .fork-env-${CHAIN}"
echo ""

node index.js --config-csv "$CSV" --run-type test "${NODE_ARGS[@]+"${NODE_ARGS[@]}"}"
