#!/usr/bin/env python3
"""
Render discovery snapshot data as readable markdown tables.

Usage:
  # View merged chain snapshot (the main output)
  python3 discovery/render-markdown.py discovery/snapshots/latest/base.json

  # View per-protocol intermediate file
  python3 discovery/render-markdown.py discovery/snapshots/latest/base_aave.json

  # View flash loan history (optionally filter by chain/token)
  python3 discovery/render-markdown.py discovery/flash_loan_history.ndjson [--chain base] [--token WETH]

  # View all chains in a snapshot directory
  python3 discovery/render-markdown.py discovery/snapshots/latest/

  # Write output to file instead of stdout
  python3 discovery/render-markdown.py discovery/snapshots/latest/base.json -o docs/dc-analysis/base-discovery.md
"""

import json
import sys
import os
import argparse
from pathlib import Path
from collections import defaultdict

# Minimum TVL for a DEX pool to be included in display and calculations
MIN_POOL_TVL_USD = 10_000


def _fmt_filter_num(n):
    """Format a number for filter display (e.g., 100000 → '100K')."""
    if n >= 1e6:
        return f'{n/1e6:.1f}M'
    if n >= 1e3:
        return f'{n/1e3:.0f}K'
    return f'{n:.0f}'


def filter_filename_suffix(meta):
    """Build a filename suffix from filter criteria in metadata.

    Examples:
        {} → '' (no filters)
        {minLtv: 0.9, minSupplyTvl: 100000} → '_ltv90_supply100K'
        {minLtv: 0.8, minDexTvl: 50000, minFlashLoanUsd: 100000} → '_ltv80_dex50K_flash100K'
    """
    fc = meta.get('filterCriteria', {})
    if not fc:
        return ''

    parts = []
    if 'minLtv' in fc:
        parts.append(f'ltv{fc["minLtv"]*100:.0f}')
    if 'minSupplyTvl' in fc:
        parts.append(f'supply{_fmt_filter_num(fc["minSupplyTvl"])}')
    if 'minDexTvl' in fc:
        parts.append(f'dex{_fmt_filter_num(fc["minDexTvl"])}')
    if 'minDexTvlShare' in fc:
        parts.append(f'share{fc["minDexTvlShare"]*100:.0f}')
    if 'minFlashLoanUsd' in fc:
        parts.append(f'flash{_fmt_filter_num(fc["minFlashLoanUsd"])}')

    return '_' + '_'.join(parts) if parts else ''


def fmt_usd(val):
    """Format USD values with appropriate suffixes."""
    if val is None:
        return '-'
    if abs(val) >= 1_000_000_000:
        return f'${val / 1e9:.2f}B'
    if abs(val) >= 1_000_000:
        return f'${val / 1e6:.2f}M'
    if abs(val) >= 1_000:
        return f'${val / 1e3:.1f}K'
    return f'${val:.2f}'


def fmt_pct(val):
    """Format as percentage."""
    if val is None:
        return '-'
    return f'{val * 100:.2f}%'


def fmt_apr(val):
    """Format APR as percentage."""
    if val is None:
        return '-'
    return f'{val * 100:.3f}%'


def fmt_liquidity(val):
    """Format token liquidity amount."""
    if val is None:
        return '-'
    f = float(val)
    if f >= 1_000_000:
        return f'{f / 1e6:.2f}M'
    if f >= 1_000:
        return f'{f / 1e3:.1f}K'
    if f >= 1:
        return f'{f:.2f}'
    return f'{f:.6f}'


def _parse_direction(m, token0_sym, token1_sym):
    """Determine if a market is forward (token0→token1) or reverse (token1→token0).
    Forward means: collateralize token0, borrow token1.
    Returns 'fwd' or 'rev'."""
    direction = m.get('direction', '')
    # direction format: "WETH_collateral_wstETH_debt"
    # If collateral symbol matches token0, it's forward
    coll_sym = direction.split('_collateral_')[0] if '_collateral_' in direction else ''
    if coll_sym.lower() == token0_sym.lower():
        return 'fwd'
    return 'rev'


def _best_ltv_label(markets):
    """Get the best LTV label for a set of markets in one direction.
    Prefers eMode LTV (prefixed with 'E') if available, else normal LTV.
    Returns string like '80%', 'E90%', or ''."""
    best_emode = None
    best_normal = None
    for m in markets:
        emode = m.get('eModeLtv')
        normal = m.get('ltv')
        if emode is not None and (best_emode is None or emode > best_emode):
            best_emode = emode
        if normal is not None and (best_normal is None or normal > best_normal):
            best_normal = normal
    if best_emode is not None:
        return f'E{best_emode * 100:.0f}%'
    if best_normal is not None:
        return f'{best_normal * 100:.0f}%'
    return ''


def _build_protocol_summary(c):
    """Build per-protocol directional summary for a correlated pair.

    For pair token0/token1, each protocol can have:
    - Forward markets (→): collateralize token0, borrow token1
    - Reverse markets (←): collateralize token1, borrow token0

    All values displayed as token0/token1 regardless of direction:
    - →: token0_supply / token1_borrow
    - ←: token0_borrow / token1_supply

    LTV is shown per direction, with E prefix for eMode:
    - →80% $17M/$1.4M  (normal LTV)
    - ←E90% $17M/$1.4M (eMode LTV)

    Returns:
      proto_str: formatted Protocols column string
      t0_supply, t0_borrow, t1_supply, t1_borrow: per-token aggregates
    """
    t0_sym = c['token0']['symbol']
    t1_sym = c['token1']['symbol']

    # Group markets by protocol
    by_proto = defaultdict(list)
    for m in c['lendingMarkets']:
        by_proto[m['protocol']].append(m)

    proto_parts = []
    # Per-token aggregates across all protocols
    t0_supply = 0  # token0 supplied as collateral (from → markets)
    t0_borrow = 0  # token0 borrowed as debt (from ← markets)
    t1_supply = 0  # token1 supplied as collateral (from ← markets)
    t1_borrow = 0  # token1 borrowed as debt (from → markets)

    for proto in sorted(by_proto):
        markets = by_proto[proto]
        fwd_markets = [m for m in markets if _parse_direction(m, t0_sym, t1_sym) == 'fwd']
        rev_markets = [m for m in markets if _parse_direction(m, t0_sym, t1_sym) == 'rev']

        # → direction: totalSupplyUsd = token0 collateral, totalBorrowUsd = token1 debt
        fwd_t0_supply = sum(m['totalSupplyUsd'] or 0 for m in fwd_markets)
        fwd_t1_borrow = sum(m['totalBorrowUsd'] or 0 for m in fwd_markets)
        # ← direction: totalSupplyUsd = token1 collateral, totalBorrowUsd = token0 debt
        rev_t1_supply = sum(m['totalSupplyUsd'] or 0 for m in rev_markets)
        rev_t0_borrow = sum(m['totalBorrowUsd'] or 0 for m in rev_markets)

        t0_supply += fwd_t0_supply
        t1_borrow += fwd_t1_borrow
        t1_supply += rev_t1_supply
        t0_borrow += rev_t0_borrow

        has_fwd = len(fwd_markets) > 0
        has_rev = len(rev_markets) > 0

        fwd_ltv = _best_ltv_label(fwd_markets) if has_fwd else ''
        rev_ltv = _best_ltv_label(rev_markets) if has_rev else ''

        # Always display as token0/token1, with LTV
        if has_fwd and has_rev:
            label = f'{proto}(→{fwd_ltv} {fmt_usd(fwd_t0_supply)}/{fmt_usd(fwd_t1_borrow)}, ←{rev_ltv} {fmt_usd(rev_t0_borrow)}/{fmt_usd(rev_t1_supply)})'
        elif has_fwd:
            label = f'{proto}(→{fwd_ltv} {fmt_usd(fwd_t0_supply)}/{fmt_usd(fwd_t1_borrow)})'
        elif has_rev:
            label = f'{proto}(←{rev_ltv} {fmt_usd(rev_t0_borrow)}/{fmt_usd(rev_t1_supply)})'
        else:
            continue

        proto_parts.append(label)

    proto_str = ', '.join(proto_parts) if proto_parts else '-'
    return proto_str, t0_supply, t0_borrow, t1_supply, t1_borrow


def _fmt_token_pair_tvl(val_t0, val_t1):
    """Format token0/token1 TVL pair."""
    has_t0 = val_t0 > 0
    has_t1 = val_t1 > 0
    if has_t0 and has_t1:
        return f'{fmt_usd(val_t0)} / {fmt_usd(val_t1)}'
    elif has_t0:
        return f'{fmt_usd(val_t0)} / -'
    elif has_t1:
        return f'- / {fmt_usd(val_t1)}'
    return '-'


def _best_ltv_overall(c):
    """Get the best LTV string across all markets for a candidate.
    If qualifyingDirections is set, shows per-direction values (e.g., '→E90% ←96%').
    Otherwise shows a single best value across all markets."""
    dirs = c.get('qualifyingDirections')
    if dirs:
        return _directional_best_ltv(c)
    # Non-filtered: single best across all markets
    return _best_ltv_label(c['lendingMarkets'])


def _directional_best_ltv(c):
    """Compute best LTV per qualifying direction. Returns e.g., '→E90% ←96%'."""
    t0_sym = c['token0']['symbol']
    dirs = c.get('qualifyingDirections', [])
    markets = c['lendingMarkets']
    fwd_markets = [m for m in markets if _parse_direction(m, t0_sym, '') == 'fwd']
    rev_markets = [m for m in markets if _parse_direction(m, t0_sym, '') == 'rev']
    parts = []
    if 'fwd' in dirs and fwd_markets:
        parts.append(f'→{_best_ltv_label(fwd_markets)}')
    if 'rev' in dirs and rev_markets:
        parts.append(f'←{_best_ltv_label(rev_markets)}')
    return ' '.join(parts) if parts else '-'


def _best_borrow_apr(c):
    """Get the best (lowest) borrow APR string for a candidate.
    If qualifyingDirections is set, shows per-direction values."""
    dirs = c.get('qualifyingDirections')
    if dirs:
        return _directional_best_apr(c)
    aprs = [m['borrowApr'] for m in c['lendingMarkets']
            if m.get('borrowApr') is not None and m['borrowApr'] > 0]
    return fmt_apr(min(aprs)) if aprs else '-'


def _directional_best_apr(c):
    """Compute best (lowest) borrow APR per qualifying direction."""
    t0_sym = c['token0']['symbol']
    dirs = c.get('qualifyingDirections', [])
    markets = c['lendingMarkets']
    fwd_markets = [m for m in markets if _parse_direction(m, t0_sym, '') == 'fwd']
    rev_markets = [m for m in markets if _parse_direction(m, t0_sym, '') == 'rev']
    parts = []
    if 'fwd' in dirs:
        aprs = [m['borrowApr'] for m in fwd_markets
                if m.get('borrowApr') is not None and m['borrowApr'] > 0]
        if aprs:
            parts.append(f'→{fmt_apr(min(aprs))}')
    if 'rev' in dirs:
        aprs = [m['borrowApr'] for m in rev_markets
                if m.get('borrowApr') is not None and m['borrowApr'] > 0]
        if aprs:
            parts.append(f'←{fmt_apr(min(aprs))}')
    return ' '.join(parts) if parts else '-'


def _direction_label(c):
    """Get direction indicator for a filtered candidate.
    Returns ' →', ' ←', ' ↔', or '' based on qualifyingDirections field."""
    dirs = c.get('qualifyingDirections')
    if not dirs:
        return ''
    has_fwd = 'fwd' in dirs
    has_rev = 'rev' in dirs
    if has_fwd and has_rev:
        return ' ↔'
    if has_fwd:
        return ' →'
    return ' ←'


def _fmt_filter_criteria(fc):
    """Format filter criteria dict into a human-readable string."""
    parts = []
    if 'minLtv' in fc:
        parts.append(f'LTV ≥ {fc["minLtv"]*100:.0f}%')
    if 'minSupplyTvl' in fc:
        parts.append(f'Supply ≥ ${_fmt_filter_num(fc["minSupplyTvl"])}')
    if 'minDexTvl' in fc:
        parts.append(f'DEX TVL ≥ ${_fmt_filter_num(fc["minDexTvl"])}')
    if 'minDexTvlShare' in fc:
        parts.append(f'DEX share ≥ {fc["minDexTvlShare"]*100:.0f}%')
    if 'minFlashLoanUsd' in fc:
        parts.append(f'Flash loan ≥ ${_fmt_filter_num(fc["minFlashLoanUsd"])}')
    return ', '.join(parts)


def _fmt_dex_pools(pools):
    """Format all DEX pools in descending TVL order."""
    if not pools:
        return '-'
    sorted_pools = sorted(pools, key=lambda p: p.get('tvlUsd', 0), reverse=True)
    labels = []
    for p in sorted_pools:
        label = p.get('dex', 'uni-v3')
        fee = p.get('feePercent', '')
        pool_tvl = fmt_usd(p['tvlUsd']) if p.get('tvlUsd') else ''
        labels.append(f'{label}:{fee} {pool_tvl}'.strip())
    return ', '.join(labels)


def render_merged_snapshot(data, out):
    """Render a merged chain snapshot (e.g., base.json)."""
    meta = data['meta']
    candidates = data['candidates']
    uncategorized = data.get('uncategorizedTokens', [])

    out.write(f'# Discovery Snapshot: {meta["chain"].upper()}\n\n')
    out.write(f'| Field | Value |\n|-------|-------|\n')
    out.write(f'| Timestamp | {meta["timestamp"]} |\n')
    out.write(f'| Chain ID | {meta["chainId"]} |\n')
    out.write(f'| Block | {meta["blockNumber"]:,} |\n')
    out.write(f'| Adapters | {", ".join(meta["adapters"])} |\n')
    out.write(f'| Flash Loan Providers | {", ".join(meta["flashLoanProviders"])} |\n')
    if meta.get('dexAdapters'):
        out.write(f'| DEX Adapters | {", ".join(meta["dexAdapters"])} |\n')
    out.write(f'| Markets Scanned | {meta["totalMarketsScanned"]} |\n')
    out.write(f'| Correlated Pairs | {meta["correlatedPairsFound"]} |\n')
    out.write(f'| Uncategorized Tokens | {meta["uncategorizedTokenCount"]} |\n')

    # Show filter criteria if present
    fc = meta.get('filterCriteria', {})
    if fc:
        filtered_from = meta.get('filteredFrom')
        filter_str = _fmt_filter_criteria(fc)
        if filter_str:
            if filtered_from:
                out.write(f'| **Filters** | {filter_str} ({len(candidates)}/{filtered_from} pairs) |\n')
            else:
                out.write(f'| **Filters** | {filter_str} |\n')

    out.write('\n')

    # Summary by category
    by_cat = defaultdict(list)
    for c in candidates:
        by_cat[c['category']].append(c)

    out.write(f'## Summary by Category\n\n')
    out.write(f'| Category | Lending Pairs | Has DEX Pools | Has Flash Loans |\n')
    out.write(f'|----------|---------------|---------------|------------------|\n')
    for cat in ['ETH', 'USD', 'BTC']:
        pairs = by_cat.get(cat, [])
        dex = sum(1 for p in pairs
                  if any(pool.get('tvlUsd', 0) >= MIN_POOL_TVL_USD
                         for pool in p.get('dexPools', p.get('uniswapV3Pools', []))))
        fl = sum(1 for p in pairs if p['flashLoan'])
        out.write(f'| {cat} | {len(pairs)} | {dex} | {fl} |\n')
    out.write('\n')

    # Top pairs table — sorted by total lending TVL
    tvl_threshold_label = fmt_usd(MIN_POOL_TVL_USD).replace('$', '')
    out.write(f'## Correlated Pairs ({len(candidates)})\n\n')
    dir_note = ' Direction suffix (→/←/↔) shown when filters are applied.' if fc else ''
    out.write(f'> Pair is token0/token1 (sorted by address). All values in protocol brackets are token0/token1. → = collateralize token0 borrow token1, ← = reverse. Bidirectional protocols show both.{dir_note}\n\n')
    out.write(f'| Pair | Cat | Protocols | Best LTV | Supply TVL (t0 / t1) | Borrow TVL (t0 / t1) | Best Borrow APR | DEX Pools (>{tvl_threshold_label}) | Total DEX TVL | DeFiLlama TVL | Gecko TVL | DexScreener TVL | Flash Loan |\n')
    out.write(f'|------|-----|-----------|----------|----------------------|----------------------|-----------------|-----------|---------------|---------------|-----------|-----------------|------------|\n')

    for c in candidates:
        pair_label = c['pair'] + _direction_label(c)
        proto_str, t0_supply, t0_borrow, t1_supply, t1_borrow = _build_protocol_summary(c)
        best_ltv_str = _best_ltv_overall(c)
        best_apr_str = _best_borrow_apr(c)
        # Per-token supply/borrow TVL
        supply_str = _fmt_token_pair_tvl(t0_supply, t1_supply)
        borrow_str = _fmt_token_pair_tvl(t0_borrow, t1_borrow)
        # DEX pools — filter by threshold
        pools = [p for p in c.get('dexPools', c.get('uniswapV3Pools', []))
                 if p.get('tvlUsd', 0) >= MIN_POOL_TVL_USD]
        total_tvl = sum(p['tvlUsd'] for p in pools if p.get('tvlUsd'))
        tvl_str = fmt_usd(total_tvl) if total_tvl > 0 else '-'
        dex_str = _fmt_dex_pools(pools)
        # Flash loan — all providers per token, descending by liquidity
        fl_parts = []
        for sym, providers in c['flashLoan'].items():
            sorted_provs = sorted(providers, key=lambda p: p.get('liquidityUsd') or 0, reverse=True)
            prov_strs = [f'{fmt_usd(p["liquidityUsd"])}({p["provider"]})' for p in sorted_provs if p.get('liquidityUsd') and p['liquidityUsd'] > 0]
            if prov_strs:
                fl_parts.append(f'{sym}: {", ".join(prov_strs)}')
        fl_str = '; '.join(fl_parts) if fl_parts else '-'

        dl_comp = c.get('defillamaComparison')
        dl_tvl_str = fmt_usd(dl_comp['totalTvlUsd']) if dl_comp and dl_comp.get('totalTvlUsd') is not None else '-'
        gecko_comp = c.get('geckoTerminalComparison')
        gecko_tvl_str = fmt_usd(gecko_comp['totalTvlUsd']) if gecko_comp and gecko_comp.get('totalTvlUsd') is not None else '-'
        dexscr_comp = c.get('dexScreenerComparison')
        dexscr_tvl_str = fmt_usd(dexscr_comp['totalTvlUsd']) if dexscr_comp and dexscr_comp.get('totalTvlUsd') is not None else '-'
        out.write(f'| {pair_label} | {c["category"]} | {proto_str} | {best_ltv_str} | {supply_str} | {borrow_str} | {best_apr_str} | {dex_str} | {tvl_str} | {dl_tvl_str} | {gecko_tvl_str} | {dexscr_tvl_str} | {fl_str} |\n')

    out.write('\n')

    # Detailed per-pair lending markets
    out.write(f'## Lending Market Details\n\n')
    for c in candidates:
        out.write(f'### {c["pair"]} [{c["category"]}]\n\n')
        out.write(f'| Protocol | Direction | Pool | LTV | eMode LTV | Liq Thresh | Supply TVL | Borrow TVL | Util | Supply APR | Borrow APR |\n')
        out.write(f'|----------|-----------|------|-----|-----------|------------|------------|------------|------|------------|------------|\n')
        for m in c['lendingMarkets']:
            emode_str = fmt_pct(m.get('eModeLtv')) if m.get('eModeLtv') else '-'
            out.write(f'| {m["protocol"]} | {m["direction"]} | {m["poolType"]} | {fmt_pct(m["ltv"])} | {emode_str} | {fmt_pct(m["liquidationThreshold"])} | {fmt_usd(m["totalSupplyUsd"])} | {fmt_usd(m["totalBorrowUsd"])} | {fmt_pct(m["utilization"])} | {fmt_apr(m["supplyApr"])} | {fmt_apr(m["borrowApr"])} |\n')

        pools = [p for p in c.get('dexPools', c.get('uniswapV3Pools', []))
                 if p.get('tvlUsd', 0) >= MIN_POOL_TVL_USD]
        if pools:
            out.write(f'\n**DEX Pools:**\n\n')
            out.write(f'| DEX | Address | Fee | TVL | Token0 Reserve | Token1 Reserve | Active |\n')
            out.write(f'|-----|---------|-----|-----|----------------|----------------|--------|\n')
            for p in pools:
                dex_name = p.get('dex', 'uniswap-v3')
                addr = f'`{p["address"][:10]}...{p["address"][-6:]}`'
                fee = p.get('feePercent', '-')
                tvl = fmt_usd(p['tvlUsd']) if p.get('tvlUsd') else '-'
                t0_reserve = p.get('token0Reserve', p.get('liquidity', '-'))
                t1_reserve = p.get('token1Reserve', '-')
                active = p.get('isActive', '-')
                out.write(f'| {dex_name} | {addr} | {fee} | {tvl} | {t0_reserve} | {t1_reserve} | {active} |\n')

        if c['flashLoan']:
            out.write(f'\n**Flash Loan Liquidity:**\n\n')
            out.write(f'| Token | Provider | Liquidity (USD) | Liquidity (tokens) | Fee |\n')
            out.write(f'|-------|----------|-----------------|--------------------|----- |\n')
            for sym, providers in c['flashLoan'].items():
                sorted_provs = sorted(providers, key=lambda p: p.get('liquidityUsd') or 0, reverse=True)
                for p in sorted_provs:
                    if float(p['liquidity']) > 0:
                        fee_str = f'{p["fee"]*100:.2f}%' if p.get('fee') else 'free'
                        out.write(f'| {sym} | {p["provider"]} | {fmt_usd(p.get("liquidityUsd"))} | {fmt_liquidity(p["liquidity"])} | {fee_str} |\n')

        out.write('\n')

    # Uncategorized tokens
    if uncategorized:
        out.write(f'## Uncategorized Tokens ({len(uncategorized)})\n\n')
        out.write(f'These tokens appear in lending markets but are not in any correlation category.\n')
        out.write(f'Add relevant ones to `discovery/token-categories.js`.\n\n')
        out.write(f'| Symbol | Address |\n')
        out.write(f'|--------|---------|\n')
        for t in uncategorized:
            out.write(f'| {t["symbol"]} | `{t["address"]}` |\n')
        out.write('\n')


def render_protocol_snapshot(data, out):
    """Render a per-protocol intermediate file (e.g., base_aave.json)."""
    meta = data['meta']
    markets = data['markets']

    out.write(f'# {meta["protocol"].upper()} Markets: {meta["chain"].upper()}\n\n')
    out.write(f'| Field | Value |\n|-------|-------|\n')
    out.write(f'| Timestamp | {meta["timestamp"]} |\n')
    out.write(f'| Chain | {meta["chain"]} |\n')
    out.write(f'| Protocol | {meta["protocol"]} |\n')
    out.write(f'| Market Count | {meta["marketCount"]} |\n\n')

    out.write(f'> **Note:** This is raw adapter output before correlation filtering. ')
    out.write(f'Only same-category pairs (ETH/ETH, USD/USD, BTC/BTC) appear in the merged snapshot.\n\n')

    # Group by collateral token for readability
    by_collateral = defaultdict(list)
    for m in markets:
        by_collateral[m['collateral']['symbol']].append(m)

    out.write(f'## Markets by Collateral ({len(markets)} total)\n\n')
    out.write(f'| Collateral | Loan | LTV | Liq Thresh | Supply TVL | Borrow TVL | Util | Borrow APR | Pool Type |\n')
    out.write(f'|------------|------|-----|------------|------------|------------|------|------------|----------|\n')

    for m in sorted(markets, key=lambda x: (x['collateral']['symbol'], x['loan']['symbol'])):
        out.write(f'| {m["collateral"]["symbol"]} | {m["loan"]["symbol"]} | {fmt_pct(m["ltv"])} | {fmt_pct(m["liquidationThreshold"])} | {fmt_usd(m.get("totalSupplyUsd"))} | {fmt_usd(m.get("totalBorrowUsd"))} | {fmt_pct(m.get("utilization"))} | {fmt_apr(m.get("borrowApr"))} | {m.get("poolType", "-")} |\n')

    out.write('\n')


def render_flash_loan_history(filepath, out, chain_filter=None, token_filter=None):
    """Render flash loan NDJSON history."""
    entries = []
    with open(filepath) as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                entry = json.loads(line)
                if chain_filter and entry.get('chain') != chain_filter:
                    continue
                if token_filter and entry.get('symbol', '').lower() != token_filter.lower():
                    continue
                entries.append(entry)
            except json.JSONDecodeError:
                continue

    if not entries:
        out.write('# Flash Loan History\n\nNo entries found.\n')
        return

    # Determine scope for title
    scope_parts = ['Flash Loan History']
    if chain_filter:
        scope_parts.append(chain_filter.upper())
    if token_filter:
        scope_parts.append(token_filter.upper())
    out.write(f'# {" — ".join(scope_parts)}\n\n')
    out.write(f'Total records: {len(entries)}\n\n')

    # Group by chain → token → provider
    tree = defaultdict(lambda: defaultdict(lambda: defaultdict(list)))
    for e in entries:
        tree[e['chain']][e['symbol']][e['provider']].append(e)

    for chain in sorted(tree):
        out.write(f'## {chain.upper()}\n\n')
        out.write(f'| Token | Provider | Records | Latest | Min | Max | Latest Timestamp |\n')
        out.write(f'|-------|----------|---------|--------|-----|-----|------------------|\n')

        for symbol in sorted(tree[chain]):
            for provider in sorted(tree[chain][symbol]):
                records = tree[chain][symbol][provider]
                amounts = [float(r['liquidity']) for r in records]
                latest = records[-1]
                out.write(f'| {symbol} | {provider} | {len(records)} | {fmt_liquidity(latest["liquidity"])} | {fmt_liquidity(min(amounts))} | {fmt_liquidity(max(amounts))} | {latest["ts"]} |\n')

        out.write('\n')


def render_directory(dirpath, out, json_files=None):
    """Render all merged chain snapshots in a directory (or from explicit file list)."""
    if json_files:
        chain_files = sorted(json_files)
        merged = chain_files  # explicit files are all treated as merged
        intermediate = []
    else:
        chain_files = sorted(Path(dirpath).glob('*.json'))
        # Only merged files (no underscore = not per-protocol)
        merged = [f for f in chain_files if '_' not in f.stem]
        intermediate = [f for f in chain_files if '_' in f.stem]

    if not merged and not intermediate:
        out.write('# Discovery Snapshot Directory\n\nNo JSON files found.\n')
        return

    # Load all merged data
    all_data = []
    for f in merged:
        with open(f) as fh:
            all_data.append(json.load(fh))

    # Check if any chain has filter criteria
    has_filters = any(d.get('meta', {}).get('filterCriteria') for d in all_data)
    title_suffix = ' (Filtered)' if has_filters else ''

    out.write(f'# Discovery Snapshot: {Path(dirpath).name}{title_suffix}\n\n')

    # Show filter criteria if present (from first chain that has them)
    if has_filters:
        fc = next((d['meta']['filterCriteria'] for d in all_data if d.get('meta', {}).get('filterCriteria')), {})
        filter_str = _fmt_filter_criteria(fc)
        if filter_str:
            out.write(f'**Filters:** {filter_str}\n\n')

    # Cross-chain summary
    out.write('## Cross-Chain Summary\n\n')
    if has_filters:
        out.write('| Chain | Lending Markets | Correlated Pairs | Filtered Pairs | → only | ← only | ↔ both |\n')
        out.write('|-------|----------------|-----------------|----------------|--------|--------|--------|\n')
    else:
        out.write('| Chain | Lending Markets | Lending Market Correlated Pairs | Has DEX Pools | Uncategorized Tokens |\n')
        out.write('|-------|----------------|-------------------------------|---------------|----------------------|\n')

    for data in all_data:
        meta = data['meta']
        candidates = data['candidates']
        if has_filters:
            filtered_from = meta.get('filteredFrom', len(candidates))
            fwd_only = sum(1 for c in candidates if (dirs := set(c.get('qualifyingDirections', []))) == {'fwd'})
            rev_only = sum(1 for c in candidates if (dirs := set(c.get('qualifyingDirections', []))) == {'rev'})
            bidir = sum(1 for c in candidates if {'fwd', 'rev'} <= set(c.get('qualifyingDirections', [])))
            out.write(f'| {meta["chain"]} | {meta["totalMarketsScanned"]} | {filtered_from} | {len(candidates)} | {fwd_only} | {rev_only} | {bidir} |\n')
        else:
            dex_count = sum(1 for c in candidates
                           if any(p.get('tvlUsd', 0) >= MIN_POOL_TVL_USD
                                  for p in c.get('dexPools', c.get('uniswapV3Pools', []))))
            out.write(f'| {meta["chain"]} | {meta["totalMarketsScanned"]} | {meta["correlatedPairsFound"]} | {dex_count} | {meta["uncategorizedTokenCount"]} |\n')

    out.write('\n')

    # Top pairs across all chains
    tvl_threshold_label = fmt_usd(MIN_POOL_TVL_USD).replace('$', '')
    out.write('## All Correlated Pairs (by DEX TVL)\n\n')
    dir_note = ' Direction suffix (→/←/↔) shown when filters are applied.' if has_filters else ''
    out.write(f'> Pair is token0/token1 (sorted by address). All values in protocol brackets are token0/token1. → = collateralize token0 borrow token1, ← = reverse. Bidirectional protocols show both.{dir_note}\n\n')
    out.write(f'| Chain | Pair | Cat | Protocols | Best LTV | Supply TVL (t0 / t1) | Borrow TVL (t0 / t1) | Best Borrow APR | DEX Pools (>{tvl_threshold_label}) | Total DEX TVL | DeFiLlama TVL | Gecko TVL | DexScreener TVL |\n')
    out.write(f'|-------|------|-----|-----------|----------|----------------------|----------------------|-----------------|-----------|---------------|---------------|-----------|------------------|\n')

    all_pairs = []
    for data in all_data:
        chain = data['meta']['chain']
        for c in data['candidates']:
            pools = [p for p in c.get('dexPools', c.get('uniswapV3Pools', []))
                     if p.get('tvlUsd', 0) >= MIN_POOL_TVL_USD]
            total_tvl = sum(p['tvlUsd'] for p in pools if p.get('tvlUsd'))
            all_pairs.append((chain, c, pools, total_tvl))

    all_pairs.sort(key=lambda x: x[3], reverse=True)

    for chain, c, pools, total_tvl in all_pairs:
        pair_label = c['pair'] + _direction_label(c)
        proto_str, t0_supply, t0_borrow, t1_supply, t1_borrow = _build_protocol_summary(c)
        best_ltv_str = _best_ltv_overall(c)
        best_apr_str = _best_borrow_apr(c)
        supply_str = _fmt_token_pair_tvl(t0_supply, t1_supply)
        borrow_str = _fmt_token_pair_tvl(t0_borrow, t1_borrow)
        dex_str = _fmt_dex_pools(pools)
        tvl_str = fmt_usd(total_tvl) if total_tvl > 0 else '-'
        dl_comp = c.get('defillamaComparison')
        dl_tvl_str = fmt_usd(dl_comp['totalTvlUsd']) if dl_comp and dl_comp.get('totalTvlUsd') is not None else '-'
        gecko_comp = c.get('geckoTerminalComparison')
        gecko_tvl_str = fmt_usd(gecko_comp['totalTvlUsd']) if gecko_comp and gecko_comp.get('totalTvlUsd') is not None else '-'
        dexscr_comp = c.get('dexScreenerComparison')
        dexscr_tvl_str = fmt_usd(dexscr_comp['totalTvlUsd']) if dexscr_comp and dexscr_comp.get('totalTvlUsd') is not None else '-'
        out.write(f'| {chain} | {pair_label} | {c["category"]} | {proto_str} | {best_ltv_str} | {supply_str} | {borrow_str} | {best_apr_str} | {dex_str} | {tvl_str} | {dl_tvl_str} | {gecko_tvl_str} | {dexscr_tvl_str} |\n')

    out.write('\n')

    # File listing
    if not json_files:
        out.write('## Files\n\n')
        out.write('| File | Size |\n|------|------|\n')
        for f in chain_files:
            size = f.stat().st_size
            if size >= 1_000_000:
                size_str = f'{size / 1e6:.1f}M'
            elif size >= 1_000:
                size_str = f'{size / 1e3:.0f}K'
            else:
                size_str = f'{size}B'
            label = 'merged' if '_' not in f.stem else 'intermediate'
            out.write(f'| `{f.name}` ({label}) | {size_str} |\n')
        out.write('\n')


def main():
    parser = argparse.ArgumentParser(description='Render discovery snapshots as markdown')
    parser.add_argument('path', nargs='+', help='Path(s) to snapshot JSON, NDJSON, or snapshot directory. Multiple JSON files → cross-chain overview.')
    parser.add_argument('-o', '--output', help='Write to file instead of stdout')
    parser.add_argument('--chain', help='Filter flash loan history by chain')
    parser.add_argument('--token', help='Filter flash loan history by token symbol')
    args = parser.parse_args()

    paths = [Path(p).resolve() if Path(p).is_symlink() else Path(p) for p in args.path]

    # Multiple JSON files → cross-chain overview
    if len(paths) > 1:
        json_files = [p for p in paths if p.suffix == '.json']
        if not json_files:
            print('When passing multiple paths, all must be JSON files.', file=sys.stderr)
            sys.exit(1)
        output_path = args.output
        # Auto-name with filter suffix from first file
        if output_path:
            try:
                with open(json_files[0]) as f:
                    first_data = json.load(f)
                suffix = filter_filename_suffix(first_data.get('meta', {}))
                if suffix:
                    p = Path(output_path)
                    output_path = str(p.with_stem(p.stem + suffix))
            except (json.JSONDecodeError, KeyError):
                pass
        out = open(output_path, 'w') if output_path else sys.stdout
        try:
            render_directory(json_files[0].parent, out, json_files=json_files)
        finally:
            if output_path:
                out.close()
                print(f'Wrote {output_path}', file=sys.stderr)
        return

    path = paths[0]

    # Pre-load JSON files once (used for both filter suffix and rendering)
    json_data = None
    output_path = args.output
    if path.suffix == '.json':
        try:
            with open(path) as f:
                json_data = json.load(f)
            # Adjust output filename with filter criteria suffix
            if output_path:
                suffix = filter_filename_suffix(json_data.get('meta', {}))
                if suffix:
                    p = Path(output_path)
                    output_path = str(p.with_stem(p.stem + suffix))
        except (json.JSONDecodeError, KeyError):
            pass

    out = open(output_path, 'w') if output_path else sys.stdout

    try:
        if path.is_dir():
            render_directory(path, out)

        elif path.suffix == '.ndjson':
            render_flash_loan_history(path, out, chain_filter=args.chain, token_filter=args.token)

        elif json_data is not None:
            # Detect type: merged snapshot has 'meta'+'candidates', per-protocol has 'meta'+'markets'
            if 'candidates' in json_data:
                render_merged_snapshot(json_data, out)
            elif 'markets' in json_data:
                render_protocol_snapshot(json_data, out)
            else:
                print(f'Unknown JSON format. Top-level keys: {list(json_data.keys())}', file=sys.stderr)
                sys.exit(1)
        else:
            print(f'Unsupported file type: {path.suffix}', file=sys.stderr)
            sys.exit(1)
    finally:
        if output_path:
            out.close()
            print(f'Wrote {output_path}', file=sys.stderr)


if __name__ == '__main__':
    main()
