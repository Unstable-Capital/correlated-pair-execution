#!/usr/bin/env python3
"""
Bid-ask spread analysis for rETH/osETH Curve pool (0x2e177696).

token0 = rETH, token1 = osETH
midPrice = osETH per rETH (token1 per token0)

Swap direction from token0Amount sign:
  negative token0Amount => user sold rETH (swap 0->1), i.e. "sell" side
  positive token0Amount => user bought rETH (swap 1->0), i.e. "buy" side

The effective execution price for each swap:
  price = abs(token1Amount) / abs(token0Amount)

For a market-maker quoting rETH/osETH:
  - "ask" = price at which user buys rETH (swap1to0) — user pays more osETH per rETH
  - "bid" = price at which user sells rETH (swap0to1) — user receives less osETH per rETH
  spread = ask - bid  (should be >= 0 in a healthy market)
"""

import json
import statistics
from collections import defaultdict

FILE = "./simulation/snapshots/history/mainnet_curve_0x2e177696_swaps.ndjson"

# ── Load data ──────────────────────────────────────────────────────────────
swaps = []
with open(FILE) as f:
    for line in f:
        line = line.strip()
        if not line:
            continue
        rec = json.loads(line)
        t0 = float(rec["token0Amount"])
        t1 = float(rec["token1Amount"])
        mid = float(rec["midPrice"])
        block = int(rec["blockNumber"])
        ts = int(rec["timestamp"])

        # Filter dust
        if abs(t0) < 0.01 or abs(t1) < 0.01:
            continue

        # Execution price
        exec_price = abs(t1) / abs(t0)

        # Direction
        if t0 < 0:
            direction = "sell"   # user sold rETH for osETH (swap 0->1)
        else:
            direction = "buy"    # user bought rETH with osETH (swap 1->0)

        swaps.append({
            "block": block,
            "timestamp": ts,
            "direction": direction,
            "token0Amount": t0,
            "token1Amount": t1,
            "midPrice": mid,
            "execPrice": exec_price,
            "absSize": abs(t0),
        })

print(f"Total swaps after dust filter: {len(swaps)}")
sells = [s for s in swaps if s["direction"] == "sell"]
buys = [s for s in swaps if s["direction"] == "buy"]
print(f"  Sells (user sold rETH, 0->1): {len(sells)}")
print(f"  Buys  (user bought rETH, 1->0): {len(buys)}")
print()

# Sort by block, then timestamp
swaps.sort(key=lambda s: (s["block"], s["timestamp"]))

# ── Helper ─────────────────────────────────────────────────────────────────
def bps(x):
    """Convert a fractional difference to basis points."""
    return x * 10000

def report_spreads(label, spreads_bps):
    if not spreads_bps:
        print(f"  {label}: no data")
        return
    print(f"  {label}:")
    print(f"    count  = {len(spreads_bps)}")
    print(f"    median = {statistics.median(spreads_bps):+.2f} bps")
    print(f"    mean   = {statistics.mean(spreads_bps):+.2f} bps")
    if len(spreads_bps) > 1:
        print(f"    stdev  = {statistics.stdev(spreads_bps):.2f} bps")
    print(f"    min    = {min(spreads_bps):+.2f} bps")
    print(f"    max    = {max(spreads_bps):+.2f} bps")

# ══════════════════════════════════════════════════════════════════════════
# A. Same-block pairs
# ══════════════════════════════════════════════════════════════════════════
print("=" * 70)
print("A. SAME-BLOCK PAIRS (both directions in the same block)")
print("=" * 70)

by_block = defaultdict(lambda: {"sell": [], "buy": []})
for s in swaps:
    by_block[s["block"]][s["direction"]].append(s)

same_block_spreads = []
for blk, dirs in sorted(by_block.items()):
    if dirs["sell"] and dirs["buy"]:
        # For each combination, compute spread = buy_exec - sell_exec
        for b in dirs["buy"]:
            for s in dirs["sell"]:
                spread = (b["execPrice"] - s["execPrice"]) / ((b["execPrice"] + s["execPrice"]) / 2)
                same_block_spreads.append(bps(spread))

report_spreads("Same-block spread (buy_price - sell_price)", same_block_spreads)

# Count unique blocks with both directions
both_dir_blocks = sum(1 for dirs in by_block.values() if dirs["sell"] and dirs["buy"])
print(f"    blocks with both directions: {both_dir_blocks}")
print()

# ══════════════════════════════════════════════════════════════════════════
# B. Adjacent-block pairs (within 5 blocks)
# ══════════════════════════════════════════════════════════════════════════
print("=" * 70)
print("B. ADJACENT-BLOCK PAIRS (opposite directions within 5 blocks)")
print("=" * 70)

adjacent_spreads = []
for i in range(len(swaps)):
    for j in range(i + 1, len(swaps)):
        if swaps[j]["block"] - swaps[i]["block"] > 5:
            break
        if swaps[i]["direction"] != swaps[j]["direction"]:
            # Identify which is buy/sell
            if swaps[i]["direction"] == "buy":
                buy_p, sell_p = swaps[i]["execPrice"], swaps[j]["execPrice"]
            else:
                buy_p, sell_p = swaps[j]["execPrice"], swaps[i]["execPrice"]
            spread = (buy_p - sell_p) / ((buy_p + sell_p) / 2)
            adjacent_spreads.append(bps(spread))

report_spreads("Adjacent-block spread (within 5 blocks)", adjacent_spreads)
print()

# ══════════════════════════════════════════════════════════════════════════
# C. Direction-grouped statistics
# ══════════════════════════════════════════════════════════════════════════
print("=" * 70)
print("C. DIRECTION-GROUPED STATISTICS")
print("=" * 70)

sell_prices = [s["execPrice"] for s in sells]
buy_prices = [s["execPrice"] for s in buys]
sell_mid = [s["midPrice"] for s in sells]
buy_mid = [s["midPrice"] for s in buys]

if sell_prices and buy_prices:
    mean_sell = statistics.mean(sell_prices)
    mean_buy = statistics.mean(buy_prices)
    mid_all = (mean_sell + mean_buy) / 2

    print(f"  Mean exec price (sell rETH, 0->1): {mean_sell:.10f}")
    print(f"  Mean exec price (buy rETH, 1->0):  {mean_buy:.10f}")
    print(f"  Difference (buy - sell):            {bps((mean_buy - mean_sell) / mid_all):+.2f} bps")
    print()
    print(f"  Median exec price (sell rETH):      {statistics.median(sell_prices):.10f}")
    print(f"  Median exec price (buy rETH):       {statistics.median(buy_prices):.10f}")
    med_diff = statistics.median(buy_prices) - statistics.median(sell_prices)
    med_mid = (statistics.median(buy_prices) + statistics.median(sell_prices)) / 2
    print(f"  Median difference (buy - sell):     {bps(med_diff / med_mid):+.2f} bps")
    print()

    # Also compare midPrice by direction
    print(f"  Mean midPrice on sell-side swaps:    {statistics.mean(sell_mid):.10f}")
    print(f"  Mean midPrice on buy-side swaps:     {statistics.mean(buy_mid):.10f}")
    mid_diff = statistics.mean(buy_mid) - statistics.mean(sell_mid)
    mid_avg = (statistics.mean(buy_mid) + statistics.mean(sell_mid)) / 2
    print(f"  Mid-price difference (buy - sell):   {bps(mid_diff / mid_avg):+.2f} bps")

    # Slippage analysis: how far exec deviates from mid
    sell_slip = [bps((s["execPrice"] - s["midPrice"]) / s["midPrice"]) for s in sells]
    buy_slip = [bps((s["execPrice"] - s["midPrice"]) / s["midPrice"]) for s in buys]
    print()
    print(f"  Mean slippage vs midPrice (sell):   {statistics.mean(sell_slip):+.2f} bps")
    print(f"  Mean slippage vs midPrice (buy):    {statistics.mean(buy_slip):+.2f} bps")
    print(f"  Implied full spread from slippage:  {statistics.mean(buy_slip) - statistics.mean(sell_slip):.2f} bps")
print()

# ══════════════════════════════════════════════════════════════════════════
# D. Consecutive swap direction changes
# ══════════════════════════════════════════════════════════════════════════
print("=" * 70)
print("D. CONSECUTIVE SWAP DIRECTION CHANGES vs SAME-DIRECTION")
print("=" * 70)

dir_change_abs_bps = []
same_dir_abs_bps = []

for i in range(1, len(swaps)):
    prev, curr = swaps[i - 1], swaps[i]
    price_change = abs(curr["execPrice"] - prev["execPrice"]) / ((curr["execPrice"] + prev["execPrice"]) / 2)
    change_bps = bps(price_change)

    if prev["direction"] != curr["direction"]:
        dir_change_abs_bps.append(change_bps)
    else:
        same_dir_abs_bps.append(change_bps)

report_spreads("Direction-change pairs |price change|", dir_change_abs_bps)
print()
report_spreads("Same-direction pairs |price change|", same_dir_abs_bps)

if dir_change_abs_bps and same_dir_abs_bps:
    ratio_mean = statistics.mean(dir_change_abs_bps) / statistics.mean(same_dir_abs_bps)
    ratio_median = statistics.median(dir_change_abs_bps) / statistics.median(same_dir_abs_bps)
    print()
    print(f"  Ratio (direction-change / same-direction):")
    print(f"    mean ratio   = {ratio_mean:.2f}x")
    print(f"    median ratio = {ratio_median:.2f}x")
print()

# ══════════════════════════════════════════════════════════════════════════
# E. Size-dependent analysis
# ══════════════════════════════════════════════════════════════════════════
print("=" * 70)
print("E. SIZE-DEPENDENT ANALYSIS (by abs(token0Amount) in ETH)")
print("=" * 70)

# Define buckets
buckets = [
    ("< 1 ETH",       0,     1),
    ("1 - 10 ETH",    1,     10),
    ("10 - 100 ETH",  10,    100),
    ("100 - 1000 ETH",100,   1000),
    ("> 1000 ETH",    1000,  float("inf")),
]

for label, lo, hi in buckets:
    bucket_sells = [s for s in sells if lo <= s["absSize"] < hi]
    bucket_buys = [s for s in buys if lo <= s["absSize"] < hi]

    print(f"\n  Bucket: {label}")
    print(f"    sells: {len(bucket_sells)}, buys: {len(bucket_buys)}")

    if bucket_sells:
        mean_s = statistics.mean([s["execPrice"] for s in bucket_sells])
        slip_s = statistics.mean([bps((s["execPrice"] - s["midPrice"]) / s["midPrice"]) for s in bucket_sells])
        print(f"    mean sell exec price:  {mean_s:.10f}  (slippage vs mid: {slip_s:+.2f} bps)")
    if bucket_buys:
        mean_b = statistics.mean([s["execPrice"] for s in bucket_buys])
        slip_b = statistics.mean([bps((s["execPrice"] - s["midPrice"]) / s["midPrice"]) for s in bucket_buys])
        print(f"    mean buy exec price:   {mean_b:.10f}  (slippage vs mid: {slip_b:+.2f} bps)")
    if bucket_sells and bucket_buys:
        mean_s = statistics.mean([s["execPrice"] for s in bucket_sells])
        mean_b = statistics.mean([s["execPrice"] for s in bucket_buys])
        mid = (mean_s + mean_b) / 2
        spread = bps((mean_b - mean_s) / mid)
        print(f"    implied spread (buy - sell): {spread:+.2f} bps")

print()

# ══════════════════════════════════════════════════════════════════════════
# Summary
# ══════════════════════════════════════════════════════════════════════════
print("=" * 70)
print("SUMMARY")
print("=" * 70)
print(f"  Data range: block {swaps[0]['block']} to {swaps[-1]['block']}")
from datetime import datetime, timezone
t0 = datetime.fromtimestamp(swaps[0]["timestamp"], tz=timezone.utc)
t1 = datetime.fromtimestamp(swaps[-1]["timestamp"], tz=timezone.utc)
print(f"  Time range: {t0.isoformat()} to {t1.isoformat()}")
print(f"  Duration:   {(t1 - t0).days} days")
print(f"  Total swaps (after dust filter): {len(swaps)}")
print(f"  Sell swaps: {len(sells)}, Buy swaps: {len(buys)}")

# Volume
total_vol_sell = sum(s["absSize"] for s in sells)
total_vol_buy = sum(s["absSize"] for s in buys)
print(f"  Total volume (rETH): {total_vol_sell + total_vol_buy:.2f} ETH")
print(f"    Sell volume: {total_vol_sell:.2f} ETH, Buy volume: {total_vol_buy:.2f} ETH")
