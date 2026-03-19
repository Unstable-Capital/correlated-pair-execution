#!/usr/bin/env python3
"""
Bid-Ask Spread Analysis for PYUSD/USDC on Curve (pool 0xd001ae43...)

token0 = PYUSD, token1 = USDC
midPrice = price of PYUSD in USDC terms

Swap direction:
  token0Amount < 0  =>  user sold PYUSD (swap0to1), i.e. user hits the BID
  token0Amount > 0  =>  user bought PYUSD (swap1to0), i.e. user hits the ASK
"""

import json
import statistics
import sys
from collections import defaultdict

DATA_FILE = "./simulation/snapshots/history/mainnet_curve_0xd001ae43_swaps.ndjson"

# ── Load & parse ────────────────────────────────────────────────────────────
swaps = []
with open(DATA_FILE) as f:
    for line in f:
        line = line.strip()
        if not line:
            continue
        rec = json.loads(line)
        t0 = float(rec["token0Amount"])
        t1 = float(rec["token1Amount"])
        mid = float(rec["midPrice"])
        bn  = int(rec["blockNumber"])
        ts  = int(rec["timestamp"])
        swaps.append({
            "blockNumber": bn,
            "timestamp": ts,
            "token0Amount": t0,
            "token1Amount": t1,
            "midPrice": mid,
            "direction": "sell0" if t0 < 0 else "buy0",  # sell0 = user sold PYUSD
        })

print(f"Total swaps loaded: {len(swaps)}")

# ── Filter dust ─────────────────────────────────────────────────────────────
swaps = [s for s in swaps if abs(s["token0Amount"]) >= 0.01 and abs(s["token1Amount"]) >= 0.01]
print(f"After dust filter (|t0|>=0.01 & |t1|>=0.01): {len(swaps)}")

# Sort by block, then timestamp for safety
swaps.sort(key=lambda s: (s["blockNumber"], s["timestamp"]))

sell0 = [s for s in swaps if s["direction"] == "sell0"]
buy0  = [s for s in swaps if s["direction"] == "buy0"]
print(f"  sell0 (user sells PYUSD): {len(sell0)}")
print(f"  buy0  (user buys PYUSD):  {len(buy0)}")
print()

# Helper: spread in bps
def bps(a, b):
    """Return (a - b) in basis points relative to midpoint of a and b."""
    mid = (a + b) / 2.0
    if mid == 0:
        return 0.0
    return (a - b) / mid * 10000.0

def fmt(x):
    return f"{x:+.4f}"

# ═════════════════════════════════════════════════════════════════════════════
# A. Same-block pairs
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("A. SAME-BLOCK PAIRS")
print("=" * 72)

by_block = defaultdict(lambda: {"sell0": [], "buy0": []})
for s in swaps:
    by_block[s["blockNumber"]][s["direction"]].append(s)

same_block_spreads = []
for bn, dirs in by_block.items():
    if dirs["sell0"] and dirs["buy0"]:
        # For each combination, compute spread
        for s in dirs["sell0"]:
            for b in dirs["buy0"]:
                # buy0 price should be >= sell0 price if there's a positive spread
                # buy0: user buys PYUSD -> effectively the ASK price
                # sell0: user sells PYUSD -> effectively the BID price
                # spread = ask - bid = buy0_mid - sell0_mid
                spread = bps(b["midPrice"], s["midPrice"])
                same_block_spreads.append(spread)

if same_block_spreads:
    print(f"  Pairs found: {len(same_block_spreads)}")
    print(f"  Median spread: {fmt(statistics.median(same_block_spreads))} bps")
    print(f"  Mean spread:   {fmt(statistics.mean(same_block_spreads))} bps")
    print(f"  Stdev:         {fmt(statistics.stdev(same_block_spreads) if len(same_block_spreads)>1 else 0)} bps")
    print(f"  Min / Max:     {fmt(min(same_block_spreads))} / {fmt(max(same_block_spreads))} bps")
else:
    print("  No same-block opposite-direction pairs found.")
print()

# ═════════════════════════════════════════════════════════════════════════════
# B. Adjacent-block pairs (within 5 blocks)
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("B. ADJACENT-BLOCK PAIRS (within 5 blocks)")
print("=" * 72)

adjacent_spreads = []
n = len(swaps)
for i in range(n):
    for j in range(i + 1, n):
        if swaps[j]["blockNumber"] - swaps[i]["blockNumber"] > 5:
            break
        if swaps[i]["direction"] != swaps[j]["direction"]:
            # Identify which is buy0 (ask) and which is sell0 (bid)
            if swaps[i]["direction"] == "buy0":
                ask_price = swaps[i]["midPrice"]
                bid_price = swaps[j]["midPrice"]
            else:
                ask_price = swaps[j]["midPrice"]
                bid_price = swaps[i]["midPrice"]
            spread = bps(ask_price, bid_price)
            adjacent_spreads.append(spread)

if adjacent_spreads:
    print(f"  Pairs found: {len(adjacent_spreads)}")
    print(f"  Median spread: {fmt(statistics.median(adjacent_spreads))} bps")
    print(f"  Mean spread:   {fmt(statistics.mean(adjacent_spreads))} bps")
    print(f"  Stdev:         {fmt(statistics.stdev(adjacent_spreads) if len(adjacent_spreads)>1 else 0)} bps")
    print(f"  Min / Max:     {fmt(min(adjacent_spreads))} / {fmt(max(adjacent_spreads))} bps")
else:
    print("  No adjacent opposite-direction pairs within 5 blocks found.")
print()

# ═════════════════════════════════════════════════════════════════════════════
# C. Direction-grouped statistics
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("C. DIRECTION-GROUPED STATISTICS")
print("=" * 72)

sell0_prices = [s["midPrice"] for s in sell0]
buy0_prices  = [s["midPrice"] for s in buy0]

mean_sell0 = statistics.mean(sell0_prices) if sell0_prices else 0
mean_buy0  = statistics.mean(buy0_prices) if buy0_prices else 0
median_sell0 = statistics.median(sell0_prices) if sell0_prices else 0
median_buy0  = statistics.median(buy0_prices) if buy0_prices else 0

overall_mean = statistics.mean([s["midPrice"] for s in swaps])

print(f"  sell0 (user sells PYUSD = BID side):")
print(f"    Count:  {len(sell0_prices)}")
print(f"    Mean:   {mean_sell0:.10f}")
print(f"    Median: {median_sell0:.10f}")
if sell0_prices:
    print(f"    Stdev:  {statistics.stdev(sell0_prices):.10f}" if len(sell0_prices)>1 else "    Stdev:  N/A")
print()
print(f"  buy0 (user buys PYUSD = ASK side):")
print(f"    Count:  {len(buy0_prices)}")
print(f"    Mean:   {mean_buy0:.10f}")
print(f"    Median: {median_buy0:.10f}")
if buy0_prices:
    print(f"    Stdev:  {statistics.stdev(buy0_prices):.10f}" if len(buy0_prices)>1 else "    Stdev:  N/A")
print()

diff_mean_bps = bps(mean_buy0, mean_sell0)
diff_median_bps = bps(median_buy0, median_sell0)
print(f"  Implied spread (ASK - BID):")
print(f"    From means:   {fmt(diff_mean_bps)} bps")
print(f"    From medians: {fmt(diff_median_bps)} bps")
print()

# ═════════════════════════════════════════════════════════════════════════════
# D. Consecutive swap direction changes
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("D. CONSECUTIVE SWAP DIRECTION CHANGES")
print("=" * 72)

change_bps = []
same_bps = []

for i in range(len(swaps) - 1):
    delta = abs(bps(swaps[i+1]["midPrice"], swaps[i]["midPrice"]))
    if swaps[i]["direction"] != swaps[i+1]["direction"]:
        change_bps.append(delta)
    else:
        same_bps.append(delta)

print(f"  Direction-change pairs:     {len(change_bps)}")
if change_bps:
    print(f"    Median |price change|: {fmt(statistics.median(change_bps))} bps")
    print(f"    Mean   |price change|: {fmt(statistics.mean(change_bps))} bps")
print()
print(f"  Same-direction pairs:       {len(same_bps)}")
if same_bps:
    print(f"    Median |price change|: {fmt(statistics.median(same_bps))} bps")
    print(f"    Mean   |price change|: {fmt(statistics.mean(same_bps))} bps")
print()

if change_bps and same_bps:
    ratio_median = statistics.median(change_bps) / statistics.median(same_bps) if statistics.median(same_bps) != 0 else float('inf')
    ratio_mean   = statistics.mean(change_bps) / statistics.mean(same_bps) if statistics.mean(same_bps) != 0 else float('inf')
    print(f"  Ratio (direction-change / same-direction):")
    print(f"    Median ratio: {ratio_median:.4f}")
    print(f"    Mean ratio:   {ratio_mean:.4f}")
    print(f"  (A ratio > 1 indicates larger price moves when direction flips, consistent with bid-ask bounce.)")
print()

# ═════════════════════════════════════════════════════════════════════════════
# E. Size-dependent analysis
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("E. SIZE-DEPENDENT ANALYSIS")
print("=" * 72)

# Buckets by abs(token0Amount)
buckets = [
    ("< $100",          0,       100),
    ("$100 - $1K",    100,      1000),
    ("$1K - $10K",   1000,     10000),
    ("$10K - $100K", 10000,   100000),
    ("$100K - $1M",  100000, 1000000),
    ("> $1M",        1000000, float('inf')),
]

for label, lo, hi in buckets:
    bucket_sell = [s for s in sell0 if lo <= abs(s["token0Amount"]) < hi]
    bucket_buy  = [s for s in buy0  if lo <= abs(s["token0Amount"]) < hi]

    print(f"\n  Bucket: {label}")
    print(f"    sell0 count: {len(bucket_sell)}, buy0 count: {len(bucket_buy)}")

    if bucket_sell:
        m_sell = statistics.mean([s["midPrice"] for s in bucket_sell])
        print(f"    sell0 mean midPrice: {m_sell:.10f}")
    else:
        m_sell = None

    if bucket_buy:
        m_buy = statistics.mean([s["midPrice"] for s in bucket_buy])
        print(f"    buy0  mean midPrice: {m_buy:.10f}")
    else:
        m_buy = None

    if m_sell is not None and m_buy is not None:
        spread = bps(m_buy, m_sell)
        print(f"    Implied spread (ask - bid): {fmt(spread)} bps")
    else:
        print(f"    (insufficient data for both directions)")

    # Also compute effective price (token1/token0 ratio) per direction
    if bucket_sell:
        eff_sell = [abs(s["token1Amount"]) / abs(s["token0Amount"]) for s in bucket_sell]
        print(f"    sell0 mean effective price: {statistics.mean(eff_sell):.10f}")
    if bucket_buy:
        eff_buy = [abs(s["token1Amount"]) / abs(s["token0Amount"]) for s in bucket_buy]
        print(f"    buy0  mean effective price: {statistics.mean(eff_buy):.10f}")
    if bucket_sell and bucket_buy:
        eff_spread = bps(statistics.mean(eff_buy), statistics.mean(eff_sell))
        print(f"    Effective price spread:     {fmt(eff_spread)} bps")

print()

# ═════════════════════════════════════════════════════════════════════════════
# Summary table
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("SUMMARY")
print("=" * 72)
print(f"  Total swaps (after dust filter):          {len(swaps)}")
print(f"  Date range: {swaps[0]['timestamp']} -> {swaps[-1]['timestamp']}")
from datetime import datetime, timezone
t0_dt = datetime.fromtimestamp(swaps[0]['timestamp'], tz=timezone.utc)
t1_dt = datetime.fromtimestamp(swaps[-1]['timestamp'], tz=timezone.utc)
print(f"               {t0_dt.strftime('%Y-%m-%d %H:%M')} UTC -> {t1_dt.strftime('%Y-%m-%d %H:%M')} UTC")
print(f"  Block range: {swaps[0]['blockNumber']} -> {swaps[-1]['blockNumber']}")
print()
print(f"  Direction-grouped implied spread (means):  {fmt(diff_mean_bps)} bps")
print(f"  Direction-grouped implied spread (medians): {fmt(diff_median_bps)} bps")
if same_block_spreads:
    print(f"  Same-block spread (median):                {fmt(statistics.median(same_block_spreads))} bps")
if adjacent_spreads:
    print(f"  Adjacent-block (<=5) spread (median):       {fmt(statistics.median(adjacent_spreads))} bps")
if change_bps and same_bps:
    print(f"  Bid-ask bounce ratio (median):              {ratio_median:.4f}x")
print()
