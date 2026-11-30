from __future__ import annotations

import argparse
import json
import re
import shutil
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd

from v2.config import DATA_DIR, TICKERS, V2_DIR
from v2.schema import load_ticker_history

WEB_SRC_DIR = V2_DIR / "web"
SITE_OUT_DIR = V2_DIR / "site"

# Strip quarterly/monthly futures contract codes like "Jan26", "Mar27", etc.
ROLL_MONTH_RE = re.compile(
    r"\s*(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\d{2}\b",
    re.IGNORECASE,
)

CASH_KEYWORDS = (
    "cash & other",
    "cash&other",
    "government obligations fund",
    "money market",
    "treasury bill",
)

CASH_TICKERS = {"FGXXX", "CASH&OTHER", "CASH"}


def normalize_security_name(name: str) -> str:
    cleaned = ROLL_MONTH_RE.sub("", name or "")
    return re.sub(r"\s+", " ", cleaned).strip()


def is_cash_position(security_name: str, stock_ticker: str | None) -> bool:
    ticker_upper = (stock_ticker or "").strip().upper()
    if ticker_upper in CASH_TICKERS:
        return True
    lower_name = (security_name or "").strip().lower()
    return any(kw in lower_name for kw in CASH_KEYWORDS)


def build_ticker_payload(ticker: str, data_dir: Path = DATA_DIR) -> dict:
    df = load_ticker_history(ticker, data_dir=data_dir)
    df["date_str"] = pd.to_datetime(df["date"]).dt.strftime("%Y-%m-%d")
    df["merged_name"] = df["security_name"].fillna("Unknown").map(normalize_security_name)
    df["is_cash"] = [
        is_cash_position(name, tk)
        for name, tk in zip(df["security_name"].fillna(""), df["stock_ticker"].fillna(""))
    ]

    # Aggregate rows that share the same (date, merged_name) — e.g. during a futures roll day
    agg = (
        df.groupby(["date_str", "merged_name"], as_index=False)
        .agg(
            weighting_pct=("weighting_pct", "sum"),
            market_value=("market_value", "sum"),
            is_cash=("is_cash", "any"),
        )
    )

    # Daily AUM (net_assets) per date
    daily_meta = (
        df.groupby("date_str", as_index=False)
        .agg(net_assets=("net_assets", "first"))
        .sort_values("date_str")
    )
    dates = daily_meta["date_str"].tolist()
    date_to_idx = {d: i for i, d in enumerate(dates)}
    net_assets = [
        round(float(v), 2) if pd.notna(v) else None for v in daily_meta["net_assets"]
    ]

    # Order securities by total absolute weight across history (largest first)
    sec_order = (
        agg.groupby("merged_name", as_index=False)
        .agg(
            total_abs_w=("weighting_pct", lambda s: s.abs().sum()),
            is_cash=("is_cash", "any"),
        )
        .sort_values("total_abs_w", ascending=False)
        .reset_index(drop=True)
    )
    sec_names = sec_order["merged_name"].tolist()
    sec_is_cash = [bool(x) for x in sec_order["is_cash"].tolist()]
    sec_to_idx = {name: i for i, name in enumerate(sec_names)}

    # Sparse per-day entries: rows[date_idx] = [[sec_idx, weight_pct, market_value], ...]
    # Much smaller than dense matrices and preserves exact values for client-side filtering.
    days_entries: list[list[list[float | int]]] = [[] for _ in dates]
    for row in agg.itertuples(index=False):
        w = 0.0 if pd.isna(row.weighting_pct) else float(row.weighting_pct)
        mv = 0.0 if pd.isna(row.market_value) else float(row.market_value)
        if abs(w) < 1e-6 and abs(mv) < 1e-2:
            continue
        d_idx = date_to_idx[row.date_str]
        s_idx = sec_to_idx[row.merged_name]
        days_entries[d_idx].append([s_idx, round(w, 3), round(mv, 2)])

    # Sort each day's entries by descending abs(weight)
    for entries in days_entries:
        entries.sort(key=lambda item: abs(item[1]), reverse=True)

    return {
        "ticker": ticker.upper(),
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "dates": dates,
        "net_assets": net_assets,
        "securities": sec_names,
        "is_cash": sec_is_cash,
        "days": days_entries,
    }


def build_site(
    data_dir: Path = DATA_DIR,
    web_src_dir: Path = WEB_SRC_DIR,
    out_dir: Path = SITE_OUT_DIR,
) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    data_out = out_dir / "data"
    data_out.mkdir(parents=True, exist_ok=True)

    # Copy static web assets
    for asset in web_src_dir.iterdir():
        if asset.is_file():
            shutil.copy2(asset, out_dir / asset.name)

    # Export compact JSON for each configured ticker
    for cfg in TICKERS:
        payload = build_ticker_payload(cfg.ticker, data_dir=data_dir)
        json_path = data_out / f"{cfg.ticker}.json"
        with open(json_path, "w", encoding="utf-8") as f:
            json.dump(payload, f, separators=(",", ":"))
        size_kb = json_path.stat().st_size / 1024
        print(
            f"[{cfg.ticker.upper()}] Exported {len(payload['dates'])} days, "
            f"{len(payload['securities'])} merged securities -> {json_path} ({size_kb:.1f} KB)"
        )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build static mobile-first dashboard from v2 Parquet partitions."
    )
    parser.add_argument("--data-dir", type=Path, default=DATA_DIR)
    parser.add_argument("--out-dir", type=Path, default=SITE_OUT_DIR)
    args = parser.parse_args(argv)
    build_site(data_dir=args.data_dir, out_dir=args.out_dir)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
