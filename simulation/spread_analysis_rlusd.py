#!/usr/bin/env python3
"""
Bid-Ask Spread Analysis for RLUSD/USDC on Curve (pool 0x383e6b44...)

token0 = RLUSD, token1 = USDC
midPrice = price of RLUSD in USDC terms

Swap direction:
  token0Amount < 0  =>  user sold RLUSD (swap0to1), i.e. user hits the BID
  token0Amount > 0  =>  user bought RLUSD (swap1to0), i.e. user hits the ASK

Execution price = abs(token1Amount) / abs(token0Amount)  [USDC per RLUSD]
"""

import json
import statistics
from collections import defaultdict
from datetime import datetime, timezone

DATA_FILE = "./simulation/snapshots/history/mainnet_curve_0x383e6b44_swaps.ndjson"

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
        bn = int(rec["blockNumber"])
        ts = int(rec["timestamp"])

        # Filter dust
        if abs(t0) < 0.01 or abs(t1) < 0.01:
            continue

        exec_price = abs(t1) / abs(t0)
        direction = "sell" if t0 < 0 else "buy"  # sell = user sold RLUSD (BID), buy = user bought RLUSD (ASK)

        swaps.append({
            "block": bn,
            "timestamp": ts,
            "t0": t0,
            "t1": t1,
            "midPrice": mid,
            "exec_price": exec_price,
            "direction": direction,
            "size_usd": abs(t0),
        })

# Sort by block, then timestamp
swaps.sort(key=lambda s: (s["block"], s["timestamp"]))

sells = [s for s in swaps if s["direction"] == "sell"]
buys = [s for s in swaps if s["direction"] == "buy"]

print(f"Total swaps after dust filter: {len(swaps)}")
print(f"  Sells (user sells RLUSD, hits BID): {len(sells)}")
print(f"  Buys  (user buys  RLUSD, hits ASK): {len(buys)}")
print()


# ── Helpers ──────────────────────────────────────────────────────────────────
def to_bps(value, ref=1.0):
    """Convert a price difference to basis points."""
    return value / ref * 10_000


def bps_relative(a, b):
    """Return (a - b) in basis points relative to midpoint of a and b."""
    mid = (a + b) / 2.0
    if mid == 0:
        return 0.0
    return (a - b) / mid * 10_000


def fmt(x):
    return f"{x:+.4f}"


def report_spreads(label, spreads_bps):
    if not spreads_bps:
        print(f"  {label}: no data")
        return
    sorted_s = sorted(spreads_bps)
    n = len(sorted_s)
    print(f"  {label}:")
    print(f"    Count  = {n}")
    print(f"    Median = {fmt(statistics.median(sorted_s))} bps")
    print(f"    Mean   = {fmt(statistics.mean(sorted_s))} bps")
    if n > 1:
        print(f"    Stdev  = {statistics.stdev(sorted_s):.4f} bps")
    print(f"    P25    = {fmt(sorted_s[n // 4])} bps")
    print(f"    P75    = {fmt(sorted_s[3 * n // 4])} bps")
    print(f"    Min    = {fmt(sorted_s[0])} bps")
    print(f"    Max    = {fmt(sorted_s[-1])} bps")


# ═════════════════════════════════════════════════════════════════════════════
# A. Same-block pairs
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("A. SAME-BLOCK PAIRS (both buy and sell in same block)")
print("=" * 72)

by_block = defaultdict(lambda: {"sell": [], "buy": []})
for s in swaps:
    by_block[s["block"]][s["direction"]].append(s)

# Method 1: VWAP per direction per block
same_block_vwap_spreads = []
blocks_with_both = 0
for bn, dirs in sorted(by_block.items()):
    if dirs["sell"] and dirs["buy"]:
        blocks_with_both += 1
        sell_vol = sum(s["size_usd"] for s in dirs["sell"])
        buy_vol = sum(s["size_usd"] for s in dirs["buy"])
        sell_vwap = sum(s["exec_price"] * s["size_usd"] for s in dirs["sell"]) / sell_vol
        buy_vwap = sum(s["exec_price"] * s["size_usd"] for s in dirs["buy"]) / buy_vol
        spread = bps_relative(buy_vwap, sell_vwap)
        same_block_vwap_spreads.append(spread)

print(f"  Blocks with both directions: {blocks_with_both}")
report_spreads("Same-block VWAP spread (ask - bid)", same_block_vwap_spreads)
print()

# Method 2: All individual cross-pairs
same_block_individual = []
for bn, dirs in by_block.items():
    if dirs["sell"] and dirs["buy"]:
        for b in dirs["buy"]:
            for s in dirs["sell"]:
                spread = bps_relative(b["exec_price"], s["exec_price"])
                same_block_individual.append(spread)

report_spreads("Same-block individual cross-pairs (ask - bid)", same_block_individual)
print()

# Method 3: Using midPrice instead of exec_price
same_block_mid = []
for bn, dirs in by_block.items():
    if dirs["sell"] and dirs["buy"]:
        for b in dirs["buy"]:
            for s in dirs["sell"]:
                spread = bps_relative(b["midPrice"], s["midPrice"])
                same_block_mid.append(spread)

report_spreads("Same-block midPrice cross-pairs (ask - bid)", same_block_mid)
print()


# ═════════════════════════════════════════════════════════════════════════════
# B. Adjacent-block pairs (within 5 blocks)
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("B. ADJACENT-BLOCK PAIRS (opposite directions within 5 blocks)")
print("=" * 72)

adjacent_spreads_exec = []
adjacent_spreads_mid = []
n = len(swaps)
for i in range(n):
    for j in range(i + 1, n):
        if swaps[j]["block"] - swaps[i]["block"] > 5:
            break
        if swaps[i]["direction"] != swaps[j]["direction"]:
            # Identify ask and bid
            if swaps[j]["direction"] == "buy":
                ask_exec = swaps[j]["exec_price"]
                bid_exec = swaps[i]["exec_price"]
                ask_mid = swaps[j]["midPrice"]
                bid_mid = swaps[i]["midPrice"]
            else:
                ask_exec = swaps[i]["exec_price"]
                bid_exec = swaps[j]["exec_price"]
                ask_mid = swaps[i]["midPrice"]
                bid_mid = swaps[j]["midPrice"]
            adjacent_spreads_exec.append(bps_relative(ask_exec, bid_exec))
            adjacent_spreads_mid.append(bps_relative(ask_mid, bid_mid))

report_spreads("Adjacent-block exec_price spread (ask - bid)", adjacent_spreads_exec)
print()
report_spreads("Adjacent-block midPrice spread (ask - bid)", adjacent_spreads_mid)
print()


# ═════════════════════════════════════════════════════════════════════════════
# C. Direction-grouped statistics
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("C. DIRECTION-GROUPED STATISTICS")
print("=" * 72)

sell_exec_prices = [s["exec_price"] for s in sells]
buy_exec_prices = [s["exec_price"] for s in buys]
sell_mid_prices = [s["midPrice"] for s in sells]
buy_mid_prices = [s["midPrice"] for s in buys]

mean_sell_exec = statistics.mean(sell_exec_prices)
mean_buy_exec = statistics.mean(buy_exec_prices)
med_sell_exec = statistics.median(sell_exec_prices)
med_buy_exec = statistics.median(buy_exec_prices)

mean_sell_mid = statistics.mean(sell_mid_prices)
mean_buy_mid = statistics.mean(buy_mid_prices)
med_sell_mid = statistics.median(sell_mid_prices)
med_buy_mid = statistics.median(buy_mid_prices)

print(f"  Using exec_price (abs(t1)/abs(t0)):")
print(f"    Sell (BID):  mean = {mean_sell_exec:.10f}   median = {med_sell_exec:.10f}")
print(f"    Buy  (ASK):  mean = {mean_buy_exec:.10f}   median = {med_buy_exec:.10f}")
diff_mean_exec = bps_relative(mean_buy_exec, mean_sell_exec)
diff_med_exec = bps_relative(med_buy_exec, med_sell_exec)
print(f"    Spread from means:   {fmt(diff_mean_exec)} bps")
print(f"    Spread from medians: {fmt(diff_med_exec)} bps")
print()

print(f"  Using midPrice (from data):")
print(f"    Sell (BID):  mean = {mean_sell_mid:.10f}   median = {med_sell_mid:.10f}")
print(f"    Buy  (ASK):  mean = {mean_buy_mid:.10f}   median = {med_buy_mid:.10f}")
diff_mean_mid = bps_relative(mean_buy_mid, mean_sell_mid)
diff_med_mid = bps_relative(med_buy_mid, med_sell_mid)
print(f"    Spread from means:   {fmt(diff_mean_mid)} bps")
print(f"    Spread from medians: {fmt(diff_med_mid)} bps")
print()

# Volume-weighted analysis
sell_vol = sum(s["size_usd"] for s in sells)
buy_vol = sum(s["size_usd"] for s in buys)
sell_vwap = sum(s["exec_price"] * s["size_usd"] for s in sells) / sell_vol
buy_vwap = sum(s["exec_price"] * s["size_usd"] for s in buys) / buy_vol
vwap_spread = bps_relative(buy_vwap, sell_vwap)

print(f"  Volume-weighted (VWAP) exec_price:")
print(f"    Sell (BID) VWAP = {sell_vwap:.10f}   (total volume: ${sell_vol:,.0f})")
print(f"    Buy  (ASK) VWAP = {buy_vwap:.10f}   (total volume: ${buy_vol:,.0f})")
print(f"    VWAP spread (ask - bid) = {fmt(vwap_spread)} bps")
print()


# ═════════════════════════════════════════════════════════════════════════════
# D. Consecutive swap direction changes
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("D. CONSECUTIVE SWAP DIRECTION CHANGES")
print("=" * 72)

change_abs_bps = []
same_abs_bps = []
change_signed_bps = []

for i in range(len(swaps) - 1):
    dp_abs = abs(bps_relative(swaps[i + 1]["exec_price"], swaps[i]["exec_price"]))

    if swaps[i]["direction"] != swaps[i + 1]["direction"]:
        change_abs_bps.append(dp_abs)
        # Signed: ask - bid
        if swaps[i + 1]["direction"] == "buy":
            signed = bps_relative(swaps[i + 1]["exec_price"], swaps[i]["exec_price"])
        else:
            signed = bps_relative(swaps[i]["exec_price"], swaps[i + 1]["exec_price"])
        change_signed_bps.append(signed)
    else:
        same_abs_bps.append(dp_abs)

report_spreads("Direction-change pairs |price diff|", change_abs_bps)
print()
report_spreads("Same-direction pairs |price diff|", same_abs_bps)
print()

if change_abs_bps and same_abs_bps:
    ratio_mean = statistics.mean(change_abs_bps) / statistics.mean(same_abs_bps) if statistics.mean(same_abs_bps) != 0 else float('inf')
    ratio_med = statistics.median(change_abs_bps) / statistics.median(same_abs_bps) if statistics.median(same_abs_bps) != 0 else float('inf')
    print(f"  Ratio (direction-change / same-direction):")
    print(f"    Mean ratio:   {ratio_mean:.4f}")
    print(f"    Median ratio: {ratio_med:.4f}")
    print(f"    (Ratio > 1 means bigger price jumps on direction flips => bid-ask bounce)")
print()

report_spreads("Direction-change signed spread (ask - bid)", change_signed_bps)
print()


# ═════════════════════════════════════════════════════════════════════════════
# E. Size-dependent analysis
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("E. SIZE-DEPENDENT ANALYSIS (buckets by abs(token0Amount) ~ USD)")
print("=" * 72)

buckets = [
    ("< $100", 0, 100),
    ("$100 - $1K", 100, 1_000),
    ("$1K - $10K", 1_000, 10_000),
    ("$10K - $100K", 10_000, 100_000),
    ("$100K - $1M", 100_000, 1_000_000),
    ("> $1M", 1_000_000, float("inf")),
]

for label, lo, hi in buckets:
    bsells = [s for s in sells if lo <= s["size_usd"] < hi]
    bbuys = [s for s in buys if lo <= s["size_usd"] < hi]

    print(f"\n  Bucket: {label}")
    print(f"    Sells: {len(bsells)},  Buys: {len(bbuys)}")

    if not bsells and not bbuys:
        print(f"    (no swaps)")
        continue

    if bsells:
        sell_mean_exec = statistics.mean(s["exec_price"] for s in bsells)
        sell_med_exec = statistics.median(s["exec_price"] for s in bsells)
        sv = sum(s["size_usd"] for s in bsells)
        svwap = sum(s["exec_price"] * s["size_usd"] for s in bsells) / sv
        print(f"    Sell mean exec  = {sell_mean_exec:.10f}   median = {sell_med_exec:.10f}")
        print(f"    Sell VWAP       = {svwap:.10f}   (volume: ${sv:,.0f})")
    else:
        sell_mean_exec = svwap = None
        print(f"    (no sells)")

    if bbuys:
        buy_mean_exec = statistics.mean(s["exec_price"] for s in bbuys)
        buy_med_exec = statistics.median(s["exec_price"] for s in bbuys)
        bv = sum(s["size_usd"] for s in bbuys)
        bvwap = sum(s["exec_price"] * s["size_usd"] for s in bbuys) / bv
        print(f"    Buy  mean exec  = {buy_mean_exec:.10f}   median = {buy_med_exec:.10f}")
        print(f"    Buy  VWAP       = {bvwap:.10f}   (volume: ${bv:,.0f})")
    else:
        buy_mean_exec = bvwap = None
        print(f"    (no buys)")

    if sell_mean_exec is not None and buy_mean_exec is not None:
        spread_mean = bps_relative(buy_mean_exec, sell_mean_exec)
        spread_med = bps_relative(buy_med_exec, sell_med_exec)
        spread_vwap = bps_relative(bvwap, svwap)
        print(f"    ---- Spread (ask - bid) ----")
        print(f"    From means:   {fmt(spread_mean)} bps")
        print(f"    From medians: {fmt(spread_med)} bps")
        print(f"    From VWAPs:   {fmt(spread_vwap)} bps")

print()


# ═════════════════════════════════════════════════════════════════════════════
# SUMMARY
# ═════════════════════════════════════════════════════════════════════════════
print("=" * 72)
print("SUMMARY — RLUSD/USDC Curve Pool (0x383e6b44)")
print("=" * 72)

t0_dt = datetime.fromtimestamp(swaps[0]["timestamp"], tz=timezone.utc)
t1_dt = datetime.fromtimestamp(swaps[-1]["timestamp"], tz=timezone.utc)

print(f"  Total swaps:   {len(swaps)}  ({len(sells)} sells / {len(buys)} buys)")
print(f"  Date range:    {t0_dt.strftime('%Y-%m-%d %H:%M')} UTC  to  {t1_dt.strftime('%Y-%m-%d %H:%M')} UTC")
print(f"  Block range:   {swaps[0]['block']}  to  {swaps[-1]['block']}")
print(f"  Total volume:  ${sell_vol + buy_vol:,.0f}  (sells ${sell_vol:,.0f} / buys ${buy_vol:,.0f})")
print()
print(f"  SPREAD ESTIMATES (all in bps, ask - bid):")
print(f"    Direction-grouped means (exec_price):   {fmt(diff_mean_exec)} bps")
print(f"    Direction-grouped medians (exec_price):  {fmt(diff_med_exec)} bps")
print(f"    VWAP spread:                             {fmt(vwap_spread)} bps")
if same_block_vwap_spreads:
    print(f"    Same-block VWAP (median):                {fmt(statistics.median(same_block_vwap_spreads))} bps")
    print(f"    Same-block VWAP (mean):                  {fmt(statistics.mean(same_block_vwap_spreads))} bps")
if adjacent_spreads_exec:
    print(f"    Adjacent-block exec (median):             {fmt(statistics.median(adjacent_spreads_exec))} bps")
    print(f"    Adjacent-block exec (mean):               {fmt(statistics.mean(adjacent_spreads_exec))} bps")
if change_signed_bps:
    print(f"    Consecutive direction-change (median):    {fmt(statistics.median(change_signed_bps))} bps")
    print(f"    Consecutive direction-change (mean):      {fmt(statistics.mean(change_signed_bps))} bps")
if change_abs_bps and same_abs_bps:
    print(f"    Bid-ask bounce ratio (mean):              {ratio_mean:.4f}x")
    print(f"    Bid-ask bounce ratio (median):            {ratio_med:.4f}x")
print()
