from __future__ import annotations

import argparse
import io
import sys
from pathlib import Path

import pandas as pd
import requests

from v2.config import DATA_DIR, TICKERS, TICKERS_BY_NAME, TickerConfig, partition_path
from v2.schema import normalize_holdings_df, write_partition

REQUEST_TIMEOUT_SECONDS = 30
USER_AGENT = "hf-positions-v2/1.0 (+https://github.com/)"


def fetch_issuer_csv(url: str) -> pd.DataFrame:
    response = requests.get(
        url,
        headers={"User-Agent": USER_AGENT},
        timeout=REQUEST_TIMEOUT_SECONDS,
    )
    response.raise_for_status()
    return pd.read_csv(io.StringIO(response.text), dtype=str)


def ingest_ticker(
    cfg: TickerConfig,
    data_dir: Path = DATA_DIR,
    overwrite: bool = False,
) -> Path | None:
    """Fetch today's issuer CSV and write its daily Parquet partition if missing.

    Returns the written Path, or None if the partition already existed and was skipped.
    """
    raw_df = fetch_issuer_csv(cfg.csv_url)
    as_of_date, normalized_df = normalize_holdings_df(raw_df)
    out_path = partition_path(cfg.ticker, as_of_date, data_dir=data_dir)

    written = write_partition(normalized_df, out_path, overwrite=overwrite)
    if written:
        print(
            f"[{cfg.ticker.upper()}] Wrote {len(normalized_df)} rows for {as_of_date.isoformat()} -> {out_path}"
        )
        return out_path

    print(
        f"[{cfg.ticker.upper()}] Partition for {as_of_date.isoformat()} already exists ({out_path}), skipping."
    )
    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Ingest daily ETF holdings from the issuer website into immutable Parquet partitions."
    )
    parser.add_argument(
        "--ticker",
        action="append",
        choices=sorted(TICKERS_BY_NAME.keys()),
        help="Limit ingestion to specific ticker(s). Defaults to all configured tickers.",
    )
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=DATA_DIR,
        help=f"Output data directory (default: {DATA_DIR}).",
    )
    parser.add_argument(
        "--overwrite",
        action="store_true",
        help="Overwrite an existing partition if it already exists.",
    )
    args = parser.parse_args(argv)

    selected = [TICKERS_BY_NAME[t] for t in args.ticker] if args.ticker else list(TICKERS)
    failures = 0
    for cfg in selected:
        try:
            ingest_ticker(cfg, data_dir=args.data_dir, overwrite=args.overwrite)
        except Exception as exc:
            failures += 1
            print(f"[{cfg.ticker.upper()}] ERROR: {exc}", file=sys.stderr)

    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
