#!/usr/bin/env python3
"""
Render discovery snapshot data as readable markdown tables.

Usage:
  # View merged chain snapshot (the main output)
  python3 scripts/view-discovery.py discovery/snapshots/latest/base.json

  # View per-protocol intermediate file
  python3 scripts/view-discovery.py discovery/snapshots/latest/base_aave.json

  # View flash loan history (optionally filter by chain/token)
  python3 scripts/view-discovery.py discovery/flash_loan_history.ndjson [--chain base] [--token WETH]

  # View all chains in a snapshot directory
  python3 scripts/view-discovery.py discovery/snapshots/latest/

  # Write output to file instead of stdout
  python3 scripts/view-discovery.py discovery/snapshots/latest/base.json -o docs/dc-analysis/base-discovery.md
"""

import json
import sys
import os
import argparse
from pathlib import Path
from collections import defaultdict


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
    out.write(f'| Uncategorized Tokens | {meta["uncategorizedTokenCount"]} |\n\n')

    # Summary by category
    by_cat = defaultdict(list)
    for c in candidates:
        by_cat[c['category']].append(c)

    out.write(f'## Summary by Category\n\n')
    out.write(f'| Category | Pairs | With DEX Pools | With Flash Loans |\n')
    out.write(f'|----------|-------|----------------|------------------|\n')
    for cat in ['ETH', 'USD', 'BTC']:
        pairs = by_cat.get(cat, [])
        dex = sum(1 for p in pairs if p.get('dexPools', p.get('uniswapV3Pools', [])))
        fl = sum(1 for p in pairs if p['flashLoan'])
        out.write(f'| {cat} | {len(pairs)} | {dex} | {fl} |\n')
    out.write('\n')

    # Top pairs table — sorted by total lending TVL
    out.write(f'## Correlated Pairs ({len(candidates)})\n\n')
    out.write(f'| Pair | Cat | Protocols | LTV | Liq Thresh | Supply TVL | Borrow TVL | Borrow APR | DEX Liquidity | Top Pools | Flash Loan |\n')
    out.write(f'|------|-----|-----------|-----|------------|------------|------------|------------|---------------|-----------|------------|\n')

    for c in candidates:
        protocols = ', '.join(sorted(set(m['protocol'] for m in c['lendingMarkets'])))
        # Use best (highest) LTV across markets
        best_ltv = max((m['ltv'] for m in c['lendingMarkets'] if m['ltv']), default=None)
        best_liq = max((m['liquidationThreshold'] for m in c['lendingMarkets'] if m['liquidationThreshold']), default=None)
        # Sum supply TVL across unique protocols (avoid double counting directions)
        total_supply = sum(m['totalSupplyUsd'] or 0 for m in c['lendingMarkets'])
        total_borrow = sum(m['totalBorrowUsd'] or 0 for m in c['lendingMarkets'])
        # Best (lowest) borrow APR
        aprs = [m['borrowApr'] for m in c['lendingMarkets'] if m['borrowApr'] is not None and m['borrowApr'] > 0]
        best_apr = min(aprs) if aprs else None
        # DEX pools — support both old and new field names
        pools = c.get('dexPools', c.get('uniswapV3Pools', []))
        total_tvl = sum(p['tvlUsd'] for p in pools if p.get('tvlUsd'))
        tvl_str = fmt_usd(total_tvl) if total_tvl > 0 else '-'
        # Top 3 pools by TVL
        sorted_pools = sorted(pools, key=lambda p: p.get('tvlUsd', 0), reverse=True)
        top3 = []
        for p in sorted_pools[:3]:
            label = f'{p["dex"]}' if 'dex' in p else 'uni-v3'
            fee = p.get('feePercent', '')
            pool_tvl = fmt_usd(p['tvlUsd']) if p.get('tvlUsd') else ''
            top3.append(f'{label}:{fee} {pool_tvl}'.strip())
        top_str = ', '.join(top3) if top3 else '-'
        # Flash loan — best provider per token
        fl_parts = []
        for sym, providers in c['flashLoan'].items():
            best = max(providers, key=lambda p: float(p['liquidity']))
            fl_parts.append(f'{sym}: {fmt_liquidity(best["liquidity"])} ({best["provider"]})')
        fl_str = '; '.join(fl_parts) if fl_parts else '-'

        out.write(f'| {c["pair"]} | {c["category"]} | {protocols} | {fmt_pct(best_ltv)} | {fmt_pct(best_liq)} | {fmt_usd(total_supply)} | {fmt_usd(total_borrow)} | {fmt_apr(best_apr)} | {tvl_str} | {top_str} | {fl_str} |\n')

    out.write('\n')

    # Detailed per-pair lending markets
    out.write(f'## Lending Market Details\n\n')
    for c in candidates:
        out.write(f'### {c["pair"]} [{c["category"]}]\n\n')
        out.write(f'| Protocol | Direction | Pool | LTV | Liq Thresh | Supply TVL | Borrow TVL | Util | Supply APR | Borrow APR |\n')
        out.write(f'|----------|-----------|------|-----|------------|------------|------------|------|------------|------------|\n')
        for m in c['lendingMarkets']:
            out.write(f'| {m["protocol"]} | {m["direction"]} | {m["poolType"]} | {fmt_pct(m["ltv"])} | {fmt_pct(m["liquidationThreshold"])} | {fmt_usd(m["totalSupplyUsd"])} | {fmt_usd(m["totalBorrowUsd"])} | {fmt_pct(m["utilization"])} | {fmt_apr(m["supplyApr"])} | {fmt_apr(m["borrowApr"])} |\n')

        pools = c.get('dexPools', c.get('uniswapV3Pools', []))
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
            out.write(f'| Token | Provider | Liquidity |\n')
            out.write(f'|-------|----------|-----------|\n')
            for sym, providers in c['flashLoan'].items():
                for p in providers:
                    out.write(f'| {sym} | {p["provider"]} | {fmt_liquidity(p["liquidity"])} |\n')

        out.write('\n')

    # Uncategorized tokens
    if uncategorized:
        out.write(f'## Uncategorized Tokens ({len(uncategorized)})\n\n')
        out.write(f'These tokens appear in lending markets but are not in any correlation category.\n')
        out.write(f'Add relevant ones to `discovery/correlation.js`.\n\n')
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


def render_directory(dirpath, out):
    """Render all merged chain snapshots in a directory."""
    chain_files = sorted(Path(dirpath).glob('*.json'))
    # Only merged files (no underscore = not per-protocol)
    merged = [f for f in chain_files if '_' not in f.stem]
    intermediate = [f for f in chain_files if '_' in f.stem]

    if not merged and not intermediate:
        out.write('# Discovery Snapshot Directory\n\nNo JSON files found.\n')
        return

    out.write(f'# Discovery Snapshot: {Path(dirpath).name}\n\n')

    # Cross-chain summary
    if merged:
        out.write('## Cross-Chain Summary\n\n')
        out.write('| Chain | Markets | Correlated Pairs | DEX Pools | Uncategorized |\n')
        out.write('|-------|---------|-----------------|-----------|---------------|\n')

        for f in merged:
            with open(f) as fh:
                data = json.load(fh)
            meta = data['meta']
            dex_count = sum(1 for c in data['candidates'] if c.get('dexPools', c.get('uniswapV3Pools', [])))
            out.write(f'| {meta["chain"]} | {meta["totalMarketsScanned"]} | {meta["correlatedPairsFound"]} | {dex_count} | {meta["uncategorizedTokenCount"]} |\n')

        out.write('\n')

    # Top pairs across all chains
    if merged:
        out.write('## Top Pairs (by lending market count)\n\n')
        out.write('| Chain | Pair | Cat | Markets | Protocols | Best LTV | DEX Pools |\n')
        out.write('|-------|------|-----|---------|-----------|----------|-----------|\n')

        all_pairs = []
        for f in merged:
            with open(f) as fh:
                data = json.load(fh)
            chain = data['meta']['chain']
            for c in data['candidates']:
                all_pairs.append((chain, c))

        all_pairs.sort(key=lambda x: len(x[1]['lendingMarkets']), reverse=True)

        for chain, c in all_pairs[:30]:
            protocols = ', '.join(sorted(set(m['protocol'] for m in c['lendingMarkets'])))
            best_ltv = max((m['ltv'] for m in c['lendingMarkets'] if m['ltv']), default=None)
            pools = c.get('dexPools', c.get('uniswapV3Pools', []))
            if pools:
                pool_labels = []
                for p in sorted(pools, key=lambda p: p.get('tvlUsd', 0), reverse=True)[:3]:
                    label = p.get('dex', 'uni-v3')
                    pool_labels.append(f'{label}:{p.get("feePercent", "")}')
                dex_str = ', '.join(pool_labels)
            else:
                dex_str = '-'
            out.write(f'| {chain} | {c["pair"]} | {c["category"]} | {len(c["lendingMarkets"])} | {protocols} | {fmt_pct(best_ltv)} | {dex_str} |\n')

        out.write('\n')

    # File listing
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
    parser.add_argument('path', help='Path to snapshot JSON, NDJSON, or snapshot directory')
    parser.add_argument('-o', '--output', help='Write to file instead of stdout')
    parser.add_argument('--chain', help='Filter flash loan history by chain')
    parser.add_argument('--token', help='Filter flash loan history by token symbol')
    args = parser.parse_args()

    path = Path(args.path)
    if path.is_symlink():
        path = path.resolve()

    out = open(args.output, 'w') if args.output else sys.stdout

    try:
        if path.is_dir():
            render_directory(path, out)

        elif path.suffix == '.ndjson':
            render_flash_loan_history(path, out, chain_filter=args.chain, token_filter=args.token)

        elif path.suffix == '.json':
            with open(path) as f:
                data = json.load(f)

            # Detect type: merged snapshot has 'meta'+'candidates', per-protocol has 'meta'+'markets'
            if 'candidates' in data:
                render_merged_snapshot(data, out)
            elif 'markets' in data:
                render_protocol_snapshot(data, out)
            else:
                print(f'Unknown JSON format. Top-level keys: {list(data.keys())}', file=sys.stderr)
                sys.exit(1)
        else:
            print(f'Unsupported file type: {path.suffix}', file=sys.stderr)
            sys.exit(1)
    finally:
        if args.output:
            out.close()
            print(f'Wrote {args.output}', file=sys.stderr)


if __name__ == '__main__':
    main()
