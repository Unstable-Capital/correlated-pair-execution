#!/usr/bin/env python3
"""
Analyze bid-ask spread in Curve USDC/USDT execution prices.

Determines if opposite-direction swaps produce systematically different prices
(analogous to the ~4bps zigzag found in Fluid).

Pool: Curve 3pool (0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7)
Pair: USDC (token0) / USDT (token1)
Fee: ~1 bps (0.01%) for 3pool — but this is the *new* fee; historically it was 4 bps.
"""

import json
import numpy as np
from collections import defaultdict
from pathlib import Path

DATA_FILE = Path(__file__).parent / "snapshots/history/mainnet_curve_0xbebc4478_swaps.ndjson"

# ── 1. Load and parse ────────────────────────────────────────────────────────
swaps = []
with open(DATA_FILE) as f:
    for line in f:
        rec = json.loads(line)
        t0 = float(rec["token0Amount"])
        t1 = float(rec["token1Amount"])
        mid = float(rec["midPrice"])
        blk = int(rec["blockNumber"])
        ts  = int(rec["timestamp"])
        swaps.append({
            "block": blk,
            "timestamp": ts,
            "t0": t0,
            "t1": t1,
            "midPrice": mid,
        })

print(f"Total raw swaps loaded: {len(swaps)}")

# ── 2. Filter dust ───────────────────────────────────────────────────────────
swaps = [s for s in swaps if abs(s["t0"]) >= 0.01 and abs(s["t1"]) >= 0.01]
print(f"After dust filter (|t0|>=0.01 & |t1|>=0.01): {len(swaps)}")

# ── 3. Determine direction & compute execution price ─────────────────────────
# Direction convention:
#   token0Amount < 0  => user sold USDC, received USDT  => "sell0" (swap 0→1)
#   token0Amount > 0  => user bought USDC, sold USDT    => "buy0"  (swap 1→0)
#
# Execution price (USDT per USDC):
#   For sell0: user sends |t0| USDC, receives |t1| USDT → exec = |t1| / |t0|
#   For buy0:  user receives |t0| USDC, sends |t1| USDT → exec = |t1| / |t0|
#
# In an order-book analogy:
#   sell0 hits the bid  → exec price is LOWER  (user gets fewer USDT per USDC)
#   buy0  lifts the ask → exec price is HIGHER (user pays more USDT per USDC)
#
# Wait — actually for Curve AMM the opposite is true for the *user*:
#   sell0 (user sells USDC for USDT): user pays fee, gets slightly less USDT
#       exec = |t1|/|t0| < midPrice  → this is the "bid"
#   buy0 (user buys USDC with USDT): user pays fee, pays slightly more USDT
#       exec = |t1|/|t0| > midPrice  → this is the "ask"
#
# So spread = exec_buy0 - exec_sell0 should be positive (≈ 2 * fee).

for s in swaps:
    s["exec_price"] = abs(s["t1"]) / abs(s["t0"])
    s["dir"] = "sell0" if s["t0"] < 0 else "buy0"
    s["size_usd"] = max(abs(s["t0"]), abs(s["t1"]))  # approx USD notional

# Sort by block, then timestamp
swaps.sort(key=lambda s: (s["block"], s["timestamp"]))

sell0 = [s for s in swaps if s["dir"] == "sell0"]
buy0  = [s for s in swaps if s["dir"] == "buy0"]
print(f"\nDirection counts: sell0={len(sell0)}, buy0={len(buy0)}")
print(f"Block range: {swaps[0]['block']} – {swaps[-1]['block']}")

# ═══════════════════════════════════════════════════════════════════════════════
# A. Same-block pairs
# ═══════════════════════════════════════════════════════════════════════════════
print("\n" + "="*80)
print("A. SAME-BLOCK PAIRS")
print("="*80)

block_map = defaultdict(lambda: {"sell0": [], "buy0": []})
for s in swaps:
    block_map[s["block"]][s["dir"]].append(s)

same_block_spreads = []
for blk, dirs in block_map.items():
    if dirs["sell0"] and dirs["buy0"]:
        # Use volume-weighted average exec price per direction
        s0_prices = [s["exec_price"] for s in dirs["sell0"]]
        s0_sizes  = [s["size_usd"] for s in dirs["sell0"]]
        b0_prices = [s["exec_price"] for s in dirs["buy0"]]
        b0_sizes  = [s["size_usd"] for s in dirs["buy0"]]

        vwap_sell0 = np.average(s0_prices, weights=s0_sizes)
        vwap_buy0  = np.average(b0_prices, weights=b0_sizes)

        spread_bps = (vwap_buy0 - vwap_sell0) * 1e4
        same_block_spreads.append(spread_bps)

if same_block_spreads:
    arr = np.array(same_block_spreads)
    print(f"  Blocks with both directions: {len(arr)}")
    print(f"  Median spread:  {np.median(arr):+.4f} bps")
    print(f"  Mean spread:    {np.mean(arr):+.4f} bps")
    print(f"  Std:            {np.std(arr):.4f} bps")
    print(f"  25th/75th pctl: {np.percentile(arr, 25):+.4f} / {np.percentile(arr, 75):+.4f} bps")
    print(f"  Min/Max:        {arr.min():+.4f} / {arr.max():+.4f} bps")
    pct_pos = np.mean(arr > 0) * 100
    print(f"  % positive (buy0 > sell0): {pct_pos:.1f}%")
else:
    print("  No same-block pairs found.")

# ═══════════════════════════════════════════════════════════════════════════════
# B. Adjacent-block pairs (within 5 blocks)
# ═══════════════════════════════════════════════════════════════════════════════
print("\n" + "="*80)
print("B. ADJACENT-BLOCK PAIRS (within 5 blocks, opposite direction)")
print("="*80)

adj_spreads = []
for i in range(len(swaps) - 1):
    for j in range(i + 1, min(i + 50, len(swaps))):  # look ahead
        if swaps[j]["block"] - swaps[i]["block"] > 5:
            break
        if swaps[i]["dir"] != swaps[j]["dir"]:
            # Compute spread: buy0 price - sell0 price
            if swaps[i]["dir"] == "sell0":
                spread_bps = (swaps[j]["exec_price"] - swaps[i]["exec_price"]) * 1e4
            else:
                spread_bps = (swaps[i]["exec_price"] - swaps[j]["exec_price"]) * 1e4
            adj_spreads.append(spread_bps)

if adj_spreads:
    arr = np.array(adj_spreads)
    print(f"  Adjacent opposite-direction pairs: {len(arr)}")
    print(f"  Median spread:  {np.median(arr):+.4f} bps")
    print(f"  Mean spread:    {np.mean(arr):+.4f} bps")
    print(f"  Std:            {np.std(arr):.4f} bps")
    print(f"  25th/75th pctl: {np.percentile(arr, 25):+.4f} / {np.percentile(arr, 75):+.4f} bps")
    print(f"  % positive (buy0 > sell0): {np.mean(arr > 0)*100:.1f}%")
else:
    print("  No adjacent pairs found.")

# ═══════════════════════════════════════════════════════════════════════════════
# C. Direction-grouped statistics
# ═══════════════════════════════════════════════════════════════════════════════
print("\n" + "="*80)
print("C. DIRECTION-GROUPED STATISTICS")
print("="*80)

sell0_mid = np.array([s["midPrice"] for s in sell0])
buy0_mid  = np.array([s["midPrice"] for s in buy0])
sell0_exec = np.array([s["exec_price"] for s in sell0])
buy0_exec  = np.array([s["exec_price"] for s in buy0])

print(f"\n  --- midPrice ---")
print(f"  sell0 mean midPrice: {sell0_mid.mean():.10f}")
print(f"  buy0  mean midPrice: {buy0_mid.mean():.10f}")
diff_mid_bps = (buy0_mid.mean() - sell0_mid.mean()) * 1e4
print(f"  Difference (buy0 - sell0): {diff_mid_bps:+.4f} bps")

print(f"\n  --- execPrice (|t1|/|t0|) ---")
print(f"  sell0 mean execPrice: {sell0_exec.mean():.10f}")
print(f"  buy0  mean execPrice: {buy0_exec.mean():.10f}")
diff_exec_bps = (buy0_exec.mean() - sell0_exec.mean()) * 1e4
print(f"  Difference (buy0 - sell0): {diff_exec_bps:+.4f} bps")

print(f"\n  --- Execution vs Mid (fee proxy) ---")
sell0_slip = (sell0_exec - np.array([s["midPrice"] for s in sell0])) * 1e4
buy0_slip  = (buy0_exec  - np.array([s["midPrice"] for s in buy0]))  * 1e4
print(f"  sell0: mean(exec - mid) = {sell0_slip.mean():+.4f} bps  (expect negative = user pays fee)")
print(f"  buy0:  mean(exec - mid) = {buy0_slip.mean():+.4f} bps  (expect positive = user pays fee)")
print(f"  Implied full spread (buy0_slip - sell0_slip): {buy0_slip.mean() - sell0_slip.mean():.4f} bps")

# ═══════════════════════════════════════════════════════════════════════════════
# D. Consecutive swap direction changes vs same-direction
# ═══════════════════════════════════════════════════════════════════════════════
print("\n" + "="*80)
print("D. CONSECUTIVE SWAP DIRECTION CHANGES")
print("="*80)

change_prices = []
same_prices = []

for i in range(len(swaps) - 1):
    dp = abs(swaps[i+1]["exec_price"] - swaps[i]["exec_price"]) * 1e4  # bps
    if swaps[i+1]["dir"] != swaps[i]["dir"]:
        change_prices.append(dp)
    else:
        same_prices.append(dp)

change_arr = np.array(change_prices)
same_arr   = np.array(same_prices)

print(f"  Direction-change pairs:    {len(change_arr)}")
print(f"    Median |Δprice|: {np.median(change_arr):.4f} bps")
print(f"    Mean   |Δprice|: {np.mean(change_arr):.4f} bps")
print(f"  Same-direction pairs:      {len(same_arr)}")
print(f"    Median |Δprice|: {np.median(same_arr):.4f} bps")
print(f"    Mean   |Δprice|: {np.mean(same_arr):.4f} bps")
if np.median(same_arr) > 0:
    print(f"  Ratio of medians (change/same): {np.median(change_arr)/np.median(same_arr):.4f}")
if np.mean(same_arr) > 0:
    print(f"  Ratio of means  (change/same): {np.mean(change_arr)/np.mean(same_arr):.4f}")

# Also compute signed difference for direction changes
signed_change = []
for i in range(len(swaps) - 1):
    if swaps[i+1]["dir"] != swaps[i]["dir"]:
        # price when buying USDC minus price when selling USDC
        if swaps[i+1]["dir"] == "buy0":
            signed_change.append((swaps[i+1]["exec_price"] - swaps[i]["exec_price"]) * 1e4)
        else:
            signed_change.append((swaps[i]["exec_price"] - swaps[i+1]["exec_price"]) * 1e4)

signed_arr = np.array(signed_change)
print(f"\n  Signed spread (buy0_price - sell0_price) for consecutive direction changes:")
print(f"    Median: {np.median(signed_arr):+.4f} bps")
print(f"    Mean:   {np.mean(signed_arr):+.4f} bps")
print(f"    % positive: {np.mean(signed_arr > 0)*100:.1f}%")

# ═══════════════════════════════════════════════════════════════════════════════
# E. Size-dependent analysis
# ═══════════════════════════════════════════════════════════════════════════════
print("\n" + "="*80)
print("E. SIZE-DEPENDENT ANALYSIS")
print("="*80)

size_buckets = [
    ("< $100",        0,       100),
    ("$100 – $1K",    100,     1_000),
    ("$1K – $10K",    1_000,   10_000),
    ("$10K – $100K",  10_000,  100_000),
    ("$100K – $1M",   100_000, 1_000_000),
    ("> $1M",         1_000_000, float("inf")),
]

print(f"\n  {'Bucket':<16} {'Count':>7} {'sell0':>7} {'buy0':>7} | {'Mean exec sell0':>16} {'Mean exec buy0':>16} {'Spread(bps)':>12}")
print("  " + "-" * 95)

for label, lo, hi in size_buckets:
    bucket = [s for s in swaps if lo <= s["size_usd"] < hi]
    b_sell = [s for s in bucket if s["dir"] == "sell0"]
    b_buy  = [s for s in bucket if s["dir"] == "buy0"]

    if b_sell and b_buy:
        mean_sell = np.mean([s["exec_price"] for s in b_sell])
        mean_buy  = np.mean([s["exec_price"] for s in b_buy])
        spread = (mean_buy - mean_sell) * 1e4
        print(f"  {label:<16} {len(bucket):>7} {len(b_sell):>7} {len(b_buy):>7} | {mean_sell:>16.10f} {mean_buy:>16.10f} {spread:>+12.4f}")
    else:
        print(f"  {label:<16} {len(bucket):>7} {len(b_sell):>7} {len(b_buy):>7} | {'N/A':>16} {'N/A':>16} {'N/A':>12}")

# Same-block pair analysis per size bucket
print(f"\n  Size-bucketed same-block spreads:")
print(f"  {'Bucket':<16} {'Pairs':>7} {'Median(bps)':>12} {'Mean(bps)':>12} {'%positive':>10}")
print("  " + "-" * 65)

for label, lo, hi in size_buckets:
    bucket_spreads = []
    for blk, dirs in block_map.items():
        s0_in = [s for s in dirs["sell0"] if lo <= s["size_usd"] < hi]
        b0_in = [s for s in dirs["buy0"]  if lo <= s["size_usd"] < hi]
        if s0_in and b0_in:
            vwap_s = np.average([s["exec_price"] for s in s0_in],
                                weights=[s["size_usd"] for s in s0_in])
            vwap_b = np.average([s["exec_price"] for s in b0_in],
                                weights=[s["size_usd"] for s in b0_in])
            bucket_spreads.append((vwap_b - vwap_s) * 1e4)

    if bucket_spreads:
        arr = np.array(bucket_spreads)
        print(f"  {label:<16} {len(arr):>7} {np.median(arr):>+12.4f} {np.mean(arr):>+12.4f} {np.mean(arr>0)*100:>9.1f}%")
    else:
        print(f"  {label:<16} {'0':>7} {'N/A':>12} {'N/A':>12} {'N/A':>10}")

# ═══════════════════════════════════════════════════════════════════════════════
# F. Time-series: rolling spread estimate
# ═══════════════════════════════════════════════════════════════════════════════
print("\n" + "="*80)
print("F. ROLLING SPREAD ESTIMATE (100-swap window)")
print("="*80)

window = 100
rolling_spreads = []
for i in range(0, len(swaps) - window, window // 2):
    chunk = swaps[i:i+window]
    c_sell = [s["exec_price"] for s in chunk if s["dir"] == "sell0"]
    c_buy  = [s["exec_price"] for s in chunk if s["dir"] == "buy0"]
    if c_sell and c_buy:
        spread_bps = (np.mean(c_buy) - np.mean(c_sell)) * 1e4
        rolling_spreads.append({
            "block": chunk[len(chunk)//2]["block"],
            "spread_bps": spread_bps,
        })

if rolling_spreads:
    rs = np.array([r["spread_bps"] for r in rolling_spreads])
    print(f"  Windows computed: {len(rs)}")
    print(f"  Median rolling spread: {np.median(rs):+.4f} bps")
    print(f"  Mean rolling spread:   {np.mean(rs):+.4f} bps")
    print(f"  Std:                   {np.std(rs):.4f} bps")
    print(f"  % positive:            {np.mean(rs > 0)*100:.1f}%")

    # Show percentile distribution
    for p in [5, 10, 25, 50, 75, 90, 95]:
        print(f"    P{p:02d}: {np.percentile(rs, p):+.4f} bps")

# ═══════════════════════════════════════════════════════════════════════════════
# G. Summary
# ═══════════════════════════════════════════════════════════════════════════════
print("\n" + "="*80)
print("SUMMARY")
print("="*80)

print(f"""
  Pool: Curve 3pool USDC/USDT (0xbebc4478...)
  Total swaps analyzed: {len(swaps)}
  Direction split: {len(sell0)} sell0 (USDC→USDT), {len(buy0)} buy0 (USDT→USDC)

  Key findings:
  - Direction-grouped exec price difference:   {diff_exec_bps:+.4f} bps
  - sell0 mean(exec-mid):                      {sell0_slip.mean():+.4f} bps
  - buy0  mean(exec-mid):                      {buy0_slip.mean():+.4f} bps
  - Implied full spread (exec):                {buy0_slip.mean() - sell0_slip.mean():.4f} bps""")

if same_block_spreads:
    print(f"  - Same-block spread (median):              {np.median(same_block_spreads):+.4f} bps")
    print(f"  - Same-block spread (mean):                {np.mean(same_block_spreads):+.4f} bps")

if adj_spreads:
    print(f"  - Adjacent-block spread <=5 (median):      {np.median(adj_spreads):+.4f} bps")

print(f"  - Consecutive direction-change |Δp| median: {np.median(change_arr):.4f} bps")
print(f"  - Consecutive same-direction |Δp| median:   {np.median(same_arr):.4f} bps")
if np.median(same_arr) > 0:
    print(f"  - Ratio (change/same) median:              {np.median(change_arr)/np.median(same_arr):.4f}x")
print()
