#!/usr/bin/env python3
"""
Bid-Ask Spread Analysis for USDC/USDtb on Curve (pool 0xe080027b...)

token0 = USDC, token1 = USDtb
midPrice = price of USDC in USDtb terms (USDtb per USDC)

Swap direction (from token0Amount sign):
  token0Amount < 0  =>  user sold USDC (swap0to1), i.e. user hits the BID for USDC
  token0Amount > 0  =>  user bought USDC (swap1to0), i.e. user lifts the ASK for USDC

Effective execution price = |token1Amount| / |token0Amount|  (USDtb per USDC)
  - sell USDC: user receives fewer USDtb per USDC => lower exec price (bid)
  - buy  USDC: user pays more USDtb per USDC     => higher exec price (ask)

Spread = ask - bid = buy_exec - sell_exec  (positive = normal spread)
"""

import json
import statistics
import sys
from collections import defaultdict
from datetime import datetime, timezone

DATA_FILE = "./simulation/snapshots/history/mainnet_curve_0xe080027b_swaps.ndjson"

# ── Load & parse ────────────────────────────────────────────────────────────
raw_count = 0
swaps = []
with open(DATA_FILE) as f:
    for line in f:
        line = line.strip()
        if not line:
            continue
        raw_count += 1
        rec = json.loads(line)
        t0 = float(rec["token0Amount"])
        t1 = float(rec["token1Amount"])
        mid = float(rec["midPrice"])
        bn  = int(rec["blockNumber"])
        ts  = int(rec["timestamp"])

        # Filter dust
        if abs(t0) < 0.01 or abs(t1) < 0.01:
            continue

        exec_price = abs(t1) / abs(t0)

        # Direction:
        #   t0 < 0 => user sold USDC  => "sell" (hits bid)
        #   t0 > 0 => user bought USDC => "buy"  (lifts ask)
        direction = "sell" if t0 < 0 else "buy"

        swaps.append({
            "blockNumber": bn,
            "timestamp": ts,
            "token0Amount": t0,
            "token1Amount": t1,
            "midPrice": mid,
            "execPrice": exec_price,
            "direction": direction,
            "size_usd": abs(t0),  # USDC amount ~ USD
        })

print(f"Raw swaps loaded: {raw_count}")
print(f"After dust filter (|t0|>=0.01 & |t1|>=0.01): {len(swaps)}")

# Sort by block, then timestamp
swaps.sort(key=lambda s: (s["blockNumber"], s["timestamp"]))

sells = [s for s in swaps if s["direction"] == "sell"]
buys  = [s for s in swaps if s["direction"] == "buy"]
print(f"  Sells (user sells USDC, hits bid): {len(sells)}")
print(f"  Buys  (user buys USDC, lifts ask): {len(buys)}")
print()

# ── Helpers ──────────────────────────────────────────────────────────────────
def bps_diff(a, b):
    """Return (a - b) in basis points, relative to the midpoint of a and b."""
    mid = (a + b) / 2.0
    if mid == 0:
        return 0.0
    return (a - b) / mid * 10000.0

def bps_abs(x):
    """Convert absolute price difference to bps (relative to ~1.09 midPrice)."""
    # Using a fixed reference avoids denominator issues
    return x * 10000.0

def fmt(x):
    return f"{x:+.4f}"

def print_stats(values, label):
    """Print statistics for a list of bps values."""
    if not values:
        print(f"  {label}: NO DATA")
        return
    values_sorted = sorted(values)
    n = len(values_sorted)
    med = statistics.median(values_sorted)
    mn = statistics.mean(values_sorted)
    std = statistics.stdev(values_sorted) if n > 1 else 0.0
    p25 = values_sorted[n // 4]
    p75 = values_sorted[3 * n // 4]
    print(f"  {label}:")
    print(f"    count  = {n}")
    print(f"    median = {fmt(med)} bps")
    print(f"    mean   = {fmt(mn)} bps")
    print(f"    stdev  = {std:.4f} bps")
    print(f"    p25    = {fmt(p25)} bps")
    print(f"    p75    = {fmt(p75)} bps")
    print(f"    min    = {fmt(min(values_sorted))} bps")
    print(f"    max    = {fmt(max(values_sorted))} bps")


# ═════════════════════════════════════════════════════════════════════════════
# A. SAME-BLOCK PAIRS
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("A. SAME-BLOCK PAIRS (both directions in the same block)")
print("=" * 72)

by_block = defaultdict(lambda: {"sell": [], "buy": []})
for s in swaps:
    by_block[s["blockNumber"]][s["direction"]].append(s)

same_block_spreads_mid = []
same_block_spreads_exec = []
same_block_blocks = 0
for bn, dirs in sorted(by_block.items()):
    if dirs["sell"] and dirs["buy"]:
        same_block_blocks += 1
        # Use average exec price per direction in this block
        avg_sell_exec = statistics.mean(s["execPrice"] for s in dirs["sell"])
        avg_buy_exec  = statistics.mean(s["execPrice"] for s in dirs["buy"])
        avg_sell_mid  = statistics.mean(s["midPrice"] for s in dirs["sell"])
        avg_buy_mid   = statistics.mean(s["midPrice"] for s in dirs["buy"])

        same_block_spreads_exec.append(bps_diff(avg_buy_exec, avg_sell_exec))
        same_block_spreads_mid.append(bps_diff(avg_buy_mid, avg_sell_mid))

print(f"  Blocks with both directions: {same_block_blocks}")
print()
print_stats(same_block_spreads_exec, "Same-block spread (exec price: buy - sell)")
print()
print_stats(same_block_spreads_mid, "Same-block spread (midPrice: buy - sell)")
print()

# ═════════════════════════════════════════════════════════════════════════════
# B. ADJACENT-BLOCK PAIRS (within 5 blocks, opposite direction)
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("B. ADJACENT-BLOCK PAIRS (opposite direction, within 5 blocks)")
print("=" * 72)

adjacent_spreads_exec = []
adjacent_spreads_mid = []
n = len(swaps)
for i in range(n):
    for j in range(i + 1, n):
        if swaps[j]["blockNumber"] - swaps[i]["blockNumber"] > 5:
            break
        if swaps[i]["direction"] != swaps[j]["direction"]:
            # Identify ask (buy) and bid (sell)
            if swaps[i]["direction"] == "buy":
                ask_exec, bid_exec = swaps[i]["execPrice"], swaps[j]["execPrice"]
                ask_mid, bid_mid = swaps[i]["midPrice"], swaps[j]["midPrice"]
            else:
                ask_exec, bid_exec = swaps[j]["execPrice"], swaps[i]["execPrice"]
                ask_mid, bid_mid = swaps[j]["midPrice"], swaps[i]["midPrice"]
            adjacent_spreads_exec.append(bps_diff(ask_exec, bid_exec))
            adjacent_spreads_mid.append(bps_diff(ask_mid, bid_mid))

print_stats(adjacent_spreads_exec, "Adjacent-block spread (exec price: ask - bid, gap<=5 blocks)")
print()
print_stats(adjacent_spreads_mid, "Adjacent-block spread (midPrice: ask - bid, gap<=5 blocks)")
print()

# ═════════════════════════════════════════════════════════════════════════════
# C. DIRECTION-GROUPED STATISTICS
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("C. DIRECTION-GROUPED STATISTICS (all swaps)")
print("=" * 72)

sell_exec_prices = [s["execPrice"] for s in sells]
buy_exec_prices  = [s["execPrice"] for s in buys]
sell_mid_prices  = [s["midPrice"] for s in sells]
buy_mid_prices   = [s["midPrice"] for s in buys]

mean_sell_exec = statistics.mean(sell_exec_prices)
mean_buy_exec  = statistics.mean(buy_exec_prices)
mean_sell_mid  = statistics.mean(sell_mid_prices)
mean_buy_mid   = statistics.mean(buy_mid_prices)

med_sell_exec = statistics.median(sell_exec_prices)
med_buy_exec  = statistics.median(buy_exec_prices)
med_sell_mid  = statistics.median(sell_mid_prices)
med_buy_mid   = statistics.median(buy_mid_prices)

print(f"  Sell direction (user sells USDC = BID side):")
print(f"    count          = {len(sells)}")
print(f"    mean execPrice = {mean_sell_exec:.10f}")
print(f"    med  execPrice = {med_sell_exec:.10f}")
print(f"    mean midPrice  = {mean_sell_mid:.10f}")
print(f"    med  midPrice  = {med_sell_mid:.10f}")
sell_slippage = [bps_diff(s["execPrice"], s["midPrice"]) for s in sells]
print(f"    mean slippage (exec-mid) = {fmt(statistics.mean(sell_slippage))} bps")
print(f"    med  slippage (exec-mid) = {fmt(statistics.median(sell_slippage))} bps")
print()

print(f"  Buy direction (user buys USDC = ASK side):")
print(f"    count          = {len(buys)}")
print(f"    mean execPrice = {mean_buy_exec:.10f}")
print(f"    med  execPrice = {med_buy_exec:.10f}")
print(f"    mean midPrice  = {mean_buy_mid:.10f}")
print(f"    med  midPrice  = {med_buy_mid:.10f}")
buy_slippage = [bps_diff(s["execPrice"], s["midPrice"]) for s in buys]
print(f"    mean slippage (exec-mid) = {fmt(statistics.mean(buy_slippage))} bps")
print(f"    med  slippage (exec-mid) = {fmt(statistics.median(buy_slippage))} bps")
print()

# Overall spread from direction grouping
diff_mean_exec_bps = bps_diff(mean_buy_exec, mean_sell_exec)
diff_med_exec_bps  = bps_diff(med_buy_exec, med_sell_exec)
diff_mean_mid_bps  = bps_diff(mean_buy_mid, mean_sell_mid)
diff_med_mid_bps   = bps_diff(med_buy_mid, med_sell_mid)

print(f"  Implied spread from direction grouping:")
print(f"    exec price (means):   {fmt(diff_mean_exec_bps)} bps")
print(f"    exec price (medians): {fmt(diff_med_exec_bps)} bps")
print(f"    midPrice (means):     {fmt(diff_mean_mid_bps)} bps")
print(f"    midPrice (medians):   {fmt(diff_med_mid_bps)} bps")
print(f"  (Positive = buy price > sell price = normal bid-ask spread)")
print()

# ═════════════════════════════════════════════════════════════════════════════
# D. CONSECUTIVE SWAP DIRECTION CHANGES
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("D. CONSECUTIVE SWAP DIRECTION CHANGES")
print("=" * 72)

dir_change_bps = []
same_dir_bps = []

for i in range(len(swaps) - 1):
    delta_exec = abs(bps_diff(swaps[i+1]["execPrice"], swaps[i]["execPrice"]))
    delta_mid  = abs(bps_diff(swaps[i+1]["midPrice"], swaps[i]["midPrice"]))
    if swaps[i]["direction"] != swaps[i+1]["direction"]:
        dir_change_bps.append(delta_exec)
    else:
        same_dir_bps.append(delta_exec)

print_stats(dir_change_bps, "Direction-change pairs |exec price change|")
print()
print_stats(same_dir_bps, "Same-direction pairs |exec price change|")
print()

if dir_change_bps and same_dir_bps:
    ratio_median = statistics.median(dir_change_bps) / statistics.median(same_dir_bps) if statistics.median(same_dir_bps) != 0 else float('inf')
    ratio_mean = statistics.mean(dir_change_bps) / statistics.mean(same_dir_bps) if statistics.mean(same_dir_bps) != 0 else float('inf')
    print(f"  Ratio (direction-change / same-direction):")
    print(f"    median ratio = {ratio_median:.4f}x")
    print(f"    mean   ratio = {ratio_mean:.4f}x")
    print(f"  (Ratio > 1 => larger price moves when direction flips, consistent with bid-ask bounce)")
print()

# ═════════════════════════════════════════════════════════════════════════════
# E. SIZE-DEPENDENT ANALYSIS
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("E. SIZE-DEPENDENT ANALYSIS (buckets by |USDC amount|)")
print("=" * 72)

buckets = [
    ("< $100",          0,        100),
    ("$100 - $1K",      100,      1_000),
    ("$1K - $10K",      1_000,    10_000),
    ("$10K - $100K",    10_000,   100_000),
    ("$100K - $1M",     100_000,  1_000_000),
    ("> $1M",           1_000_000, float('inf')),
]

for label, lo, hi in buckets:
    bucket_sells = [s for s in sells if lo <= s["size_usd"] < hi]
    bucket_buys  = [s for s in buys  if lo <= s["size_usd"] < hi]
    total_n = len(bucket_sells) + len(bucket_buys)

    print(f"\n  Bucket: {label}  (sells={len(bucket_sells)}, buys={len(bucket_buys)}, total={total_n})")

    if total_n == 0:
        print(f"    (no data)")
        continue

    total_volume = sum(s["size_usd"] for s in bucket_sells + bucket_buys)
    print(f"    Total volume: ${total_volume:,.0f}")

    if bucket_sells:
        m_sell_exec = statistics.mean(s["execPrice"] for s in bucket_sells)
        m_sell_mid  = statistics.mean(s["midPrice"] for s in bucket_sells)
        sell_slip = statistics.mean(bps_diff(s["execPrice"], s["midPrice"]) for s in bucket_sells)
        print(f"    Sell: mean execPrice={m_sell_exec:.8f}, mean midPrice={m_sell_mid:.8f}, mean slippage={fmt(sell_slip)} bps")
    else:
        m_sell_exec = None

    if bucket_buys:
        m_buy_exec = statistics.mean(s["execPrice"] for s in bucket_buys)
        m_buy_mid  = statistics.mean(s["midPrice"] for s in bucket_buys)
        buy_slip = statistics.mean(bps_diff(s["execPrice"], s["midPrice"]) for s in bucket_buys)
        print(f"    Buy:  mean execPrice={m_buy_exec:.8f}, mean midPrice={m_buy_mid:.8f}, mean slippage={fmt(buy_slip)} bps")
    else:
        m_buy_exec = None

    if m_sell_exec is not None and m_buy_exec is not None:
        spread_exec = bps_diff(m_buy_exec, m_sell_exec)
        print(f"    Implied spread (exec, ask-bid): {fmt(spread_exec)} bps")

print()

# ═════════════════════════════════════════════════════════════════════════════
# SUMMARY
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("SUMMARY")
print("=" * 72)

t0_dt = datetime.fromtimestamp(swaps[0]["timestamp"], tz=timezone.utc)
t1_dt = datetime.fromtimestamp(swaps[-1]["timestamp"], tz=timezone.utc)

print(f"  Pool: Curve USDC/USDtb (0xe080027b)")
print(f"  Total swaps (after dust filter): {len(swaps)}")
print(f"  Date range: {t0_dt.strftime('%Y-%m-%d %H:%M')} UTC  -->  {t1_dt.strftime('%Y-%m-%d %H:%M')} UTC")
print(f"  Block range: {swaps[0]['blockNumber']}  -->  {swaps[-1]['blockNumber']}")
total_vol = sum(s["size_usd"] for s in swaps)
print(f"  Total volume (USDC): ${total_vol:,.0f}")
print()
print(f"  Direction-grouped implied spread:")
print(f"    exec price (means):   {fmt(diff_mean_exec_bps)} bps")
print(f"    exec price (medians): {fmt(diff_med_exec_bps)} bps")
if same_block_spreads_exec:
    print(f"  Same-block spread (exec, median):        {fmt(statistics.median(same_block_spreads_exec))} bps")
if adjacent_spreads_exec:
    print(f"  Adjacent-block (<=5) spread (exec, med): {fmt(statistics.median(adjacent_spreads_exec))} bps")
if dir_change_bps and same_dir_bps:
    print(f"  Bid-ask bounce ratio (median):           {ratio_median:.4f}x")
print()
