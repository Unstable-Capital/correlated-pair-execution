#!/usr/bin/env python3
"""
Standalone plot script for TWAP mean-reversion simulation results.

Reads plot_data.json files written by runSimulation.js and renders
4-panel PNGs (chart + 3 stat tables) matching the Python twap_core.py layout.

Usage:
    python simulation/plot/plotSimulation.py <run_dir>
    python simulation/plot/plotSimulation.py simulation_output/20260316_120000_sim
    python simulation/plot/plotSimulation.py <run_dir> --dpi 300
"""

import argparse
import glob
import json
import os
import sys
from datetime import datetime, timezone

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
import matplotlib.dates as mdates
import numpy as np
import pandas as pd


def load_plot_data(json_path):
    """Load a plot_data.json file."""
    with open(json_path) as f:
        return json.load(f)


def build_monthly_stats_df(monthly_stats, direction=None):
    """Convert monthly_stats dict to a DataFrame for table display."""
    key = direction if direction else 'overall'
    rows = monthly_stats.get(key, [])
    if not rows:
        return pd.DataFrame()
    return pd.DataFrame(rows)


def create_visualization(data, output_dir, dpi=150):
    """Create 4-panel visualization matching twap_core.py layout."""

    twap_days = data['twap_days']
    threshold_bps = data['threshold_bps']
    exec_delay = data['exec_delay']
    trades = data['trades']
    entry_signals = data['entry_signals']
    monthly_stats = data.get('monthly_stats', {})
    token0 = data.get('token0', 'Token0')
    token1 = data.get('token1', 'Token1')
    dex = data.get('dex', '')
    pair_label = f'{token0}/{token1}' + (f' ({dex})' if dex else '')

    # Build timeseries DataFrame
    ts = data.get('timeseries', [])
    if not ts:
        print(f"  Skipping {twap_days}d {threshold_bps}bps d{exec_delay}: no timeseries data")
        return None

    df = pd.DataFrame(ts)
    df['datetime'] = pd.to_datetime(df['timestamp'], unit='s', utc=True)

    # Percentiles for y-axis
    valid_ratios = df['ratio'].dropna()
    if len(valid_ratios) == 0:
        return None
    y_min = float(np.nanpercentile(valid_ratios, 0.1))
    y_max = float(np.nanpercentile(valid_ratios, 99.9))

    # Create figure
    fig = plt.figure(figsize=(24, 22))
    gs = fig.add_gridspec(4, 1, height_ratios=[4, 1, 1, 1], hspace=0.08)
    ax = fig.add_subplot(gs[0])
    ax_table_overall = fig.add_subplot(gs[1])
    ax_table_short = fig.add_subplot(gs[2])
    ax_table_long = fig.add_subplot(gs[3])
    ax_table_overall.axis('off')
    ax_table_short.axis('off')
    ax_table_long.axis('off')

    # Plot ratio line
    ax.plot(df['datetime'], df['ratio'],
            linewidth=0.3, color='#2196F3', alpha=0.6, label='Ratio', zorder=1)

    # Plot TWAP and bands
    ax.plot(df['datetime'], df['twap'],
            linewidth=0.8, color='gray', alpha=0.8, label=f'{twap_days}d TWAP', zorder=2)

    threshold = threshold_bps / 10000
    ax.plot(df['datetime'], df['twap'] * (1 + threshold),
            linewidth=0.5, color='lightgreen', alpha=0.8,
            label=f'+{threshold_bps}bps', zorder=2)
    ax.plot(df['datetime'], df['twap'] * (1 - threshold),
            linewidth=0.5, color='lightcoral', alpha=0.8,
            label=f'-{threshold_bps}bps', zorder=2)

    # Trade entry blocks for filtering non-trade signals
    trade_entry_blocks = set()
    if trades:
        trades_df = pd.DataFrame(trades)
        trade_entry_blocks = set(trades_df['entry_block_idx'].tolist())

        # Add datetime columns
        trades_df['entry_datetime'] = pd.to_datetime(trades_df['entry_timestamp'], unit='s', utc=True)
        trades_df['exit_datetime'] = pd.to_datetime(trades_df['exit_timestamp'], unit='s', utc=True)

    # Plot non-trade entry signals as crosses
    if entry_signals:
        signals_df = pd.DataFrame(entry_signals)
        signals_df['entry_datetime'] = pd.to_datetime(signals_df['entry_timestamp'], unit='s', utc=True)
        non_trade = signals_df[~signals_df['entry_block_idx'].isin(trade_entry_blocks)]

        long_sig = non_trade[non_trade['direction'] == 'long']
        if len(long_sig) > 0:
            ax.scatter(long_sig['entry_datetime'], long_sig['entry_ratio'],
                      s=20, c='lightcoral', marker='x', zorder=4, alpha=0.6,
                      linewidths=0.8, label=f'Long signal (no trade) ({len(long_sig)})')

        short_sig = non_trade[non_trade['direction'] == 'short']
        if len(short_sig) > 0:
            ax.scatter(short_sig['entry_datetime'], short_sig['entry_ratio'],
                      s=20, c='lightgreen', marker='x', zorder=4, alpha=0.6,
                      linewidths=0.8, label=f'Short signal (no trade) ({len(short_sig)})')

    # Plot trade markers
    if trades:
        long_trades = trades_df[trades_df['direction'] == 'long']
        if len(long_trades) > 0:
            ax.scatter(long_trades['entry_datetime'], long_trades['entry_ratio'],
                      s=15, c='red', marker='o', zorder=5, alpha=0.8,
                      label=f'Long entry ({len(long_trades)})')
            ax.scatter(long_trades['exit_datetime'], long_trades['exit_ratio'],
                      s=15, facecolors='none', edgecolors='red', marker='o',
                      linewidths=0.8, zorder=5, alpha=0.8)

        short_trades = trades_df[trades_df['direction'] == 'short']
        if len(short_trades) > 0:
            ax.scatter(short_trades['entry_datetime'], short_trades['entry_ratio'],
                      s=15, c='green', marker='o', zorder=5, alpha=0.8,
                      label=f'Short entry ({len(short_trades)})')
            ax.scatter(short_trades['exit_datetime'], short_trades['exit_ratio'],
                      s=15, facecolors='none', edgecolors='green', marker='o',
                      linewidths=0.8, zorder=5, alpha=0.8)

    # Axis formatting
    ax.set_ylim(y_min, y_max)
    ax.ticklabel_format(useOffset=False, axis='y')
    ax.xaxis.set_major_locator(mdates.MonthLocator(interval=2))
    ax.xaxis.set_major_formatter(mdates.DateFormatter('%Y-%m'))
    plt.setp(ax.xaxis.get_majorticklabels(), rotation=45, ha='right')

    ax.set_xlabel('Date', fontsize=12)
    ax.set_ylabel(f'{token0}/{token1} Price Ratio', fontsize=12)
    ax.set_title(
        f'{pair_label}: {twap_days}-Day TWAP Mean Reversion Strategy ({threshold_bps}bps threshold)\n'
        f'Blue = Ratio, Gray = TWAP, Green/Red bands = \u00b1{threshold_bps}bps\n'
        f'Dots: Solid = Trade Entry, Empty = Trade Exit | Crosses = Entry Signal (no trade)\n'
        f'Green = Short (above TWAP), Red = Long (below TWAP)',
        fontsize=14)
    ax.legend(loc='upper left', fontsize=8, ncol=2)
    ax.grid(True, alpha=0.3, linestyle='-')
    ax.set_axisbelow(True)

    # Stats tables
    def create_stats_table(ax_tbl, stats_df, title, title_color='black'):
        if len(stats_df) == 0:
            return

        # Explicit column order and formatting rules (not index-dependent)
        col_config = [
            ('n_block_signals',    'Block Signals',        'int'),
            ('n_entry_signals',    'Entry Signals',        'int'),
            ('n_trades',           'Trades',               'int'),
            ('avg_bps',            'Avg Return (bps)',     '.2f'),
            ('median_bps',         'Median Return (bps)',  '.2f'),
            ('annualized_pct',     'Annualized (%)',       '.1f%'),
            ('avg_duration_min',   'Avg Duration (min)',   '.1f'),
            ('median_duration_min','Median Duration (min)','.1f'),
            ('pct_positive',       'Win Rate (%)',         '.1f%'),
        ]

        row_labels = [c[1] for c in col_config]
        col_keys = [c[0] for c in col_config]
        col_fmts = [c[2] for c in col_config]

        months = stats_df['month'].tolist()
        table_data = []
        for key, fmt in zip(col_keys, col_fmts):
            formatted_row = []
            for _, r in stats_df.iterrows():
                val = r.get(key)
                if pd.isna(val) or val is None:
                    formatted_row.append('-')
                elif fmt == 'int':
                    formatted_row.append(f'{int(val):,}')
                elif fmt.endswith('%'):
                    formatted_row.append(f'{val:{fmt[:-1]}}%')
                else:
                    formatted_row.append(f'{val:{fmt}}')
            table_data.append(formatted_row)

        table = ax_tbl.table(
            cellText=table_data,
            rowLabels=row_labels,
            colLabels=months,
            cellLoc='center', rowLoc='right', loc='center',
            bbox=[0.05, 0.05, 0.9, 0.85]
        )
        table.auto_set_font_size(False)
        table.set_fontsize(7)
        table.scale(1, 1.3)

        for j in range(len(months)):
            table[(0, j)].set_facecolor('#E6E6E6')
            table[(0, j)].set_text_props(weight='bold', fontsize=6)
        for i in range(len(row_labels)):
            table[(i + 1, -1)].set_facecolor('#F0F0F0')

        ax_tbl.set_title(title, fontsize=10, pad=5, color=title_color, weight='bold')

    overall_df = build_monthly_stats_df(monthly_stats, 'overall')
    short_df = build_monthly_stats_df(monthly_stats, 'short')
    long_df = build_monthly_stats_df(monthly_stats, 'long')

    if len(overall_df) > 0:
        create_stats_table(ax_table_overall, overall_df,
                          'ALL SIGNALS - Monthly Statistics (by entry month)')
    if len(short_df) > 0:
        create_stats_table(ax_table_short, short_df,
                          'SHORT SIGNALS (Above TWAP) - Monthly Statistics', title_color='green')
    if len(long_df) > 0:
        create_stats_table(ax_table_long, long_df,
                          'LONG SIGNALS (Below TWAP) - Monthly Statistics', title_color='red')

    # Save
    bps_int = int(threshold_bps) if threshold_bps == int(threshold_bps) else threshold_bps
    output_file = os.path.join(
        output_dir,
        f"ratio_twap_{twap_days}d_{bps_int}bps_d{exec_delay}_trading.png"
    )
    plt.savefig(output_file, dpi=dpi, bbox_inches='tight', facecolor='white')
    plt.close()
    print(f"  Saved: {output_file}")
    return output_file


def main():
    parser = argparse.ArgumentParser(description='Plot TWAP simulation results')
    parser.add_argument('run_dir', help='Simulation run directory')
    parser.add_argument('--dpi', type=int, default=150, help='Plot DPI (default: 150)')
    args = parser.parse_args()

    # Find all plot_data.json files
    pattern = os.path.join(args.run_dir, '**', '*_plot_data.json')
    json_files = sorted(glob.glob(pattern, recursive=True))

    if not json_files:
        print(f"No plot_data.json files found in {args.run_dir}")
        sys.exit(1)

    print(f"Found {len(json_files)} plot data files")

    for json_path in json_files:
        print(f"\nProcessing: {json_path}")
        data = load_plot_data(json_path)
        output_dir = os.path.dirname(json_path)
        create_visualization(data, output_dir, dpi=args.dpi)

    print(f"\nDone: {len(json_files)} plots generated")


if __name__ == '__main__':
    main()
