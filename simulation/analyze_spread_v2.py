#!/usr/bin/env python3
"""
Bid-ask spread analysis for rETH/osETH Curve pool (0x2e177696).

token0 = rETH, token1 = osETH
"midPrice" in the data = abs(token1Amount) / abs(token0Amount) = execution price (NOT a true mid-market quote).

Swap direction from token0Amount sign:
  negative token0Amount => user sold rETH for osETH (swap 0->1)
     The pool gives less osETH per rETH => exec price is the "bid" (lower)
  positive token0Amount => user bought rETH with osETH (swap 1->0)
     The pool charges more osETH per rETH => exec price is the "ask" (higher)

Wait -- in an AMM, the execution price includes slippage:
  - Selling rETH (0->1): you push the price DOWN, so exec price < pre-trade mid
  - Buying rETH (1->0):  you push the price UP, so exec price > pre-trade mid

So: buy_exec > mid > sell_exec, and the spread = buy_exec - sell_exec > 0

HOWEVER: the data shows "midPrice" = exec price, so the field is mislabeled.
We'll treat it simply as the execution price and analyze spreads from that.
"""

import json
import statistics
from collections import defaultdict
from datetime import datetime, timezone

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
        block = int(rec["blockNumber"])
        ts = int(rec["timestamp"])

        # Filter dust
        if abs(t0) < 0.01 or abs(t1) < 0.01:
            continue

        exec_price = abs(t1) / abs(t0)

        if t0 < 0:
            direction = "sell"   # user sold rETH for osETH
        else:
            direction = "buy"    # user bought rETH with osETH

        swaps.append({
            "block": block,
            "timestamp": ts,
            "direction": direction,
            "token0Amount": t0,
            "token1Amount": t1,
            "execPrice": exec_price,
            "absSize": abs(t0),
        })

swaps.sort(key=lambda s: (s["block"], s["timestamp"]))

print(f"Total swaps after dust filter: {len(swaps)}")
sells = [s for s in swaps if s["direction"] == "sell"]
buys = [s for s in swaps if s["direction"] == "buy"]
print(f"  Sells (user sold rETH, 0->1): {len(sells)}")
print(f"  Buys  (user bought rETH, 1->0): {len(buys)}")
print()

# ── Construct a proper "mid" estimate ──────────────────────────────────────
# For each swap, estimate the mid-market price as the average of the nearest
# sell and buy execution prices (by time).  This is the "realized spread" approach.
# For the overall analysis, we also compute a local mid by averaging the last
# sell and last buy exec price seen.

# Build indexed lookups
sell_prices_ts = [(s["timestamp"], s["execPrice"]) for s in sells]
buy_prices_ts = [(s["timestamp"], s["execPrice"]) for s in buys]

import bisect

sell_times = [x[0] for x in sell_prices_ts]
buy_times = [x[0] for x in buy_prices_ts]

def nearest_price(ts_prices, times, target_ts):
    """Find exec price of the swap closest in time to target_ts."""
    idx = bisect.bisect_left(times, target_ts)
    best = None
    for candidate in [idx - 1, idx]:
        if 0 <= candidate < len(ts_prices):
            dist = abs(ts_prices[candidate][0] - target_ts)
            if best is None or dist < best[0]:
                best = (dist, ts_prices[candidate][1])
    return best  # (distance, price)


# ── Helper ─────────────────────────────────────────────────────────────────
def bps(x):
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
    # Percentiles
    sorted_s = sorted(spreads_bps)
    n = len(sorted_s)
    for pct in [10, 25, 75, 90]:
        idx = int(n * pct / 100)
        print(f"    p{pct:02d}    = {sorted_s[idx]:+.2f} bps")

# ══════════════════════════════════════════════════════════════════════════
# A. Same-block pairs
# ══════════════════════════════════════════════════════════════════════════
print("=" * 70)
print("A. SAME-BLOCK PAIRS (both directions in the same block)")
print("=" * 70)
print()
print("  For blocks where both a buy and sell occurred, the spread is")
print("  computed as (buy_exec - sell_exec) / avg(buy_exec, sell_exec).")
print("  Positive = buy costs more than sell receives (normal spread).")
print("  Negative = inverted (arbitrage opportunity or price moved between txs).")
print()

by_block = defaultdict(lambda: {"sell": [], "buy": []})
for s in swaps:
    by_block[s["block"]][s["direction"]].append(s)

same_block_spreads = []
same_block_details = []
for blk, dirs in sorted(by_block.items()):
    if dirs["sell"] and dirs["buy"]:
        for b in dirs["buy"]:
            for s in dirs["sell"]:
                mid = (b["execPrice"] + s["execPrice"]) / 2
                spread = (b["execPrice"] - s["execPrice"]) / mid
                same_block_spreads.append(bps(spread))
                same_block_details.append((blk, bps(spread), s["absSize"], b["absSize"]))

report_spreads("Same-block spread (buy - sell)", same_block_spreads)

both_dir_blocks = sum(1 for dirs in by_block.values() if dirs["sell"] and dirs["buy"])
print(f"    blocks with both directions: {both_dir_blocks}")
print()

# Show a few examples
print("  Examples (block, spread_bps, sell_size, buy_size):")
for det in same_block_details[:8]:
    print(f"    block {det[0]}: spread={det[1]:+.2f} bps, sell_size={det[2]:.2f}, buy_size={det[3]:.2f}")
print()

# ══════════════════════════════════════════════════════════════════════════
# B. Adjacent-block pairs (within 5 blocks)
# ══════════════════════════════════════════════════════════════════════════
print("=" * 70)
print("B. ADJACENT-BLOCK PAIRS (opposite directions within 5 blocks)")
print("=" * 70)
print()

adjacent_spreads = []
for i in range(len(swaps)):
    for j in range(i + 1, len(swaps)):
        if swaps[j]["block"] - swaps[i]["block"] > 5:
            break
        if swaps[i]["direction"] != swaps[j]["direction"]:
            if swaps[i]["direction"] == "buy":
                buy_p, sell_p = swaps[i]["execPrice"], swaps[j]["execPrice"]
            else:
                buy_p, sell_p = swaps[j]["execPrice"], swaps[i]["execPrice"]
            mid = (buy_p + sell_p) / 2
            spread = (buy_p - sell_p) / mid
            adjacent_spreads.append(bps(spread))

report_spreads("Adjacent-block spread (within 5 blocks, buy - sell)", adjacent_spreads)
print()

# ══════════════════════════════════════════════════════════════════════════
# C. Direction-grouped statistics
# ══════════════════════════════════════════════════════════════════════════
print("=" * 70)
print("C. DIRECTION-GROUPED STATISTICS")
print("=" * 70)
print()
print("  This compares the overall average execution prices by direction.")
print("  In an AMM, sell_exec < true_mid < buy_exec, so buy > sell is expected.")
print("  NOTE: price drift over time can confound this. See time-controlled")
print("  analysis in sections A & B.")
print()

sell_prices = [s["execPrice"] for s in sells]
buy_prices = [s["execPrice"] for s in buys]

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

# Estimate slippage using a local-mid approach:
# For each swap, the "local mid" is the average of the nearest opposite-direction swap's exec price.
print("  Slippage estimation (vs nearest opposite-direction swap as mid proxy):")
sell_slippages = []
for s in sells:
    result = nearest_price(buy_prices_ts, buy_times, s["timestamp"])
    if result and result[0] < 600:  # within 10 minutes
        local_mid = (s["execPrice"] + result[1]) / 2
        slip = (s["execPrice"] - local_mid) / local_mid
        sell_slippages.append(bps(slip))

buy_slippages = []
for b in buys:
    result = nearest_price(sell_prices_ts, sell_times, b["timestamp"])
    if result and result[0] < 600:
        local_mid = (b["execPrice"] + result[1]) / 2
        slip = (b["execPrice"] - local_mid) / local_mid
        buy_slippages.append(bps(slip))

if sell_slippages:
    print(f"    Sell slippage (vs local mid): mean={statistics.mean(sell_slippages):+.2f} bps, "
          f"median={statistics.median(sell_slippages):+.2f} bps  (n={len(sell_slippages)})")
if buy_slippages:
    print(f"    Buy slippage  (vs local mid): mean={statistics.mean(buy_slippages):+.2f} bps, "
          f"median={statistics.median(buy_slippages):+.2f} bps  (n={len(buy_slippages)})")
if sell_slippages and buy_slippages:
    full_spread = statistics.mean(buy_slippages) - statistics.mean(sell_slippages)
    print(f"    Implied full spread (buy_slip - sell_slip): {full_spread:.2f} bps")
print()

# ══════════════════════════════════════════════════════════════════════════
# D. Consecutive swap direction changes
# ══════════════════════════════════════════════════════════════════════════
print("=" * 70)
print("D. CONSECUTIVE SWAP DIRECTION CHANGES vs SAME-DIRECTION")
print("=" * 70)
print()
print("  When consecutive swaps change direction, the price difference reflects")
print("  the bid-ask spread plus any price movement. When direction is the same,")
print("  it reflects only price movement + noise. The ratio reveals how much")
print("  extra price impact comes from direction changes.")
print()

dir_change_abs_bps = []
same_dir_abs_bps = []

# Also track signed: buy-after-sell should be positive, sell-after-buy negative
dir_change_signed_bps = []

for i in range(1, len(swaps)):
    prev, curr = swaps[i - 1], swaps[i]
    mid = (curr["execPrice"] + prev["execPrice"]) / 2
    price_change_bps = bps((curr["execPrice"] - prev["execPrice"]) / mid)

    if prev["direction"] != curr["direction"]:
        dir_change_abs_bps.append(abs(price_change_bps))
        # Signed: if curr=buy and prev=sell, spread should be positive
        if curr["direction"] == "buy":
            dir_change_signed_bps.append(price_change_bps)  # buy - sell
        else:
            dir_change_signed_bps.append(-price_change_bps)  # -(sell - buy) = buy - sell
    else:
        same_dir_abs_bps.append(abs(price_change_bps))

report_spreads("|price change| on direction-change pairs", dir_change_abs_bps)
print()
report_spreads("|price change| on same-direction pairs", same_dir_abs_bps)

if dir_change_abs_bps and same_dir_abs_bps:
    ratio_mean = statistics.mean(dir_change_abs_bps) / statistics.mean(same_dir_abs_bps)
    ratio_median = statistics.median(dir_change_abs_bps) / statistics.median(same_dir_abs_bps)
    print()
    print(f"  Ratio (direction-change / same-direction):")
    print(f"    mean ratio   = {ratio_mean:.2f}x")
    print(f"    median ratio = {ratio_median:.2f}x")

print()
report_spreads("Signed spread on direction changes (buy_exec - sell_exec)", dir_change_signed_bps)
print()

# ══════════════════════════════════════════════════════════════════════════
# E. Size-dependent analysis
# ══════════════════════════════════════════════════════════════════════════
print("=" * 70)
print("E. SIZE-DEPENDENT ANALYSIS (by abs(token0Amount) in rETH)")
print("=" * 70)
print()
print("  Buckets are by swap size in rETH. For each bucket, we compute")
print("  the mean execution price by direction and the implied spread.")
print("  We also estimate slippage using the nearest opposite-direction trade.")
print()

buckets = [
    ("< 1 rETH",         0,     1),
    ("1 - 10 rETH",      1,     10),
    ("10 - 100 rETH",    10,    100),
    ("100 - 500 rETH",   100,   500),
    ("500 - 1000 rETH",  500,   1000),
    ("1k - 5k rETH",     1000,  5000),
    ("5k - 10k rETH",    5000,  10000),
    ("> 10k rETH",       10000, float("inf")),
]

for label, lo, hi in buckets:
    bucket_sells = [s for s in sells if lo <= s["absSize"] < hi]
    bucket_buys = [s for s in buys if lo <= s["absSize"] < hi]

    if not bucket_sells and not bucket_buys:
        continue

    print(f"  Bucket: {label}")
    print(f"    sells: {len(bucket_sells)}, buys: {len(bucket_buys)}")

    if bucket_sells:
        mean_s = statistics.mean([s["execPrice"] for s in bucket_sells])
        vol_s = sum(s["absSize"] for s in bucket_sells)
        print(f"    mean sell exec: {mean_s:.10f}  (total vol: {vol_s:.1f} rETH)")
    if bucket_buys:
        mean_b = statistics.mean([s["execPrice"] for s in bucket_buys])
        vol_b = sum(s["absSize"] for s in bucket_buys)
        print(f"    mean buy exec:  {mean_b:.10f}  (total vol: {vol_b:.1f} rETH)")
    if bucket_sells and bucket_buys:
        mean_s = statistics.mean([s["execPrice"] for s in bucket_sells])
        mean_b = statistics.mean([s["execPrice"] for s in bucket_buys])
        mid = (mean_s + mean_b) / 2
        spread = bps((mean_b - mean_s) / mid)
        print(f"    implied spread: {spread:+.2f} bps")

    # Also compute time-controlled spread: for each swap in this bucket,
    # find the nearest opposite-direction swap (any size) and compute spread
    bucket_spreads = []
    for s in (bucket_sells + bucket_buys):
        if s["direction"] == "sell":
            result = nearest_price(buy_prices_ts, buy_times, s["timestamp"])
        else:
            result = nearest_price(sell_prices_ts, sell_times, s["timestamp"])
        if result and result[0] < 600:
            opp_price = result[1]
            if s["direction"] == "sell":
                spread_val = (opp_price - s["execPrice"]) / ((opp_price + s["execPrice"]) / 2)
            else:
                spread_val = (s["execPrice"] - opp_price) / ((s["execPrice"] + opp_price) / 2)
            bucket_spreads.append(bps(spread_val))

    if bucket_spreads:
        print(f"    time-controlled spread: median={statistics.median(bucket_spreads):+.2f} bps, "
              f"mean={statistics.mean(bucket_spreads):+.2f} bps  (n={len(bucket_spreads)})")
    print()

# ══════════════════════════════════════════════════════════════════════════
# F. Price impact: execPrice vs size regression
# ══════════════════════════════════════════════════════════════════════════
print("=" * 70)
print("F. PRICE IMPACT (exec price deviation vs trade size)")
print("=" * 70)
print()

# For each swap, compute the deviation from the nearest opposite-direction swap
# Then regress this on log(size)
import math

deviations = []  # (log_size, signed_deviation_bps, direction)
for s in swaps:
    if s["direction"] == "sell":
        result = nearest_price(buy_prices_ts, buy_times, s["timestamp"])
    else:
        result = nearest_price(sell_prices_ts, sell_times, s["timestamp"])
    if result and result[0] < 600:
        opp_price = result[1]
        local_mid = (s["execPrice"] + opp_price) / 2
        if s["direction"] == "sell":
            dev = (s["execPrice"] - local_mid) / local_mid  # should be negative (selling pushes price down)
        else:
            dev = (s["execPrice"] - local_mid) / local_mid  # should be positive (buying pushes price up)
        deviations.append((math.log10(s["absSize"]), bps(dev), s["direction"]))

if deviations:
    # Simple stats by size quartile
    deviations.sort(key=lambda x: x[0])
    n = len(deviations)
    quartile_size = n // 4

    print(f"  Deviation from local mid by size quartile (n={n}):")
    for q in range(4):
        start = q * quartile_size
        end = (q + 1) * quartile_size if q < 3 else n
        chunk = deviations[start:end]
        sizes = [10**x[0] for x in chunk]
        devs_sell = [x[1] for x in chunk if x[2] == "sell"]
        devs_buy = [x[1] for x in chunk if x[2] == "buy"]

        print(f"    Q{q+1} (size {min(sizes):.1f} - {max(sizes):.1f} rETH):")
        if devs_sell:
            print(f"      sells: mean dev = {statistics.mean(devs_sell):+.2f} bps (n={len(devs_sell)})")
        if devs_buy:
            print(f"      buys:  mean dev = {statistics.mean(devs_buy):+.2f} bps (n={len(devs_buy)})")
        if devs_sell and devs_buy:
            implied = statistics.mean(devs_buy) - statistics.mean(devs_sell)
            print(f"      implied half-spread: {implied/2:.2f} bps each side, full spread: {implied:.2f} bps")
print()

# ══════════════════════════════════════════════════════════════════════════
# SUMMARY
# ══════════════════════════════════════════════════════════════════════════
print("=" * 70)
print("SUMMARY")
print("=" * 70)
t0 = datetime.fromtimestamp(swaps[0]["timestamp"], tz=timezone.utc)
t1 = datetime.fromtimestamp(swaps[-1]["timestamp"], tz=timezone.utc)
print(f"  Data range: block {swaps[0]['block']} to {swaps[-1]['block']}")
print(f"  Time range: {t0.strftime('%Y-%m-%d %H:%M')} to {t1.strftime('%Y-%m-%d %H:%M')} UTC")
print(f"  Duration:   {(t1 - t0).days} days")
print(f"  Total swaps: {len(swaps)}")
print(f"    Sells: {len(sells)}, Buys: {len(buys)}")

total_vol = sum(s["absSize"] for s in swaps)
print(f"  Total volume: {total_vol:,.0f} rETH")
print(f"    Sell vol: {sum(s['absSize'] for s in sells):,.0f} rETH")
print(f"    Buy vol:  {sum(s['absSize'] for s in buys):,.0f} rETH")
print(f"  Mean swap size: {total_vol / len(swaps):,.1f} rETH")
print(f"  Median swap size: {statistics.median([s['absSize'] for s in swaps]):,.1f} rETH")
print()

# Key spread estimates
print("  KEY SPREAD ESTIMATES:")
if same_block_spreads:
    print(f"    Same-block pairs:          median {statistics.median(same_block_spreads):+.2f} bps  (n={len(same_block_spreads)})")
if adjacent_spreads:
    print(f"    Adjacent-block (<=5):       median {statistics.median(adjacent_spreads):+.2f} bps  (n={len(adjacent_spreads)})")
if dir_change_signed_bps:
    print(f"    Direction-change (signed):  median {statistics.median(dir_change_signed_bps):+.2f} bps  (n={len(dir_change_signed_bps)})")
if dir_change_abs_bps and same_dir_abs_bps:
    excess = statistics.median(dir_change_abs_bps) - statistics.median(same_dir_abs_bps)
    print(f"    Excess |change| on dir flip: {excess:+.2f} bps (direction_change_median - same_dir_median)")
print(f"    Direction-change / same-dir ratio: {ratio_median:.1f}x (median), {ratio_mean:.1f}x (mean)")
