from __future__ import annotations

import argparse
import sys
import time
from datetime import date
from pathlib import Path

import gspread
import pandas as pd

from v2.config import (
    DATA_DIR,
    DEFAULT_CREDENTIALS_PATH,
    TICKERS,
    TICKERS_BY_NAME,
    TickerConfig,
    partition_path,
)
from v2.schema import normalize_holdings_df, write_partition

DEFAULT_BATCH_SIZE = 40
MAX_RETRIES = 5


def _parse_title_date(title: str) -> date | None:
    ts = pd.to_datetime(title, errors="coerce")
    if pd.isna(ts):
        return None
    return ts.date()


def _call_with_retry(fn, *args, **kwargs):
    delay = 5.0
    for attempt in range(1, MAX_RETRIES + 1):
        try:
            return fn(*args, **kwargs)
        except gspread.exceptions.APIError as exc:
            status = getattr(getattr(exc, "response", None), "status_code", None)
            if status in (429, 500, 502, 503, 504) and attempt < MAX_RETRIES:
                print(f"  Rate-limited/transient API error ({status}); retrying in {delay:.0f}s...")
                time.sleep(delay)
                delay *= 2
                continue
            raise
    raise RuntimeError("Exceeded maximum retries for Google Sheets API call.")


def _batch_get_with_retry(spreadsheet: gspread.Spreadsheet, ranges: list[str]) -> list[list[list[str]]]:
    response = _call_with_retry(spreadsheet.values_batch_get, ranges)
    value_ranges = response.get("valueRanges", [])
    return [vr.get("values", []) for vr in value_ranges]


def backfill_ticker(
    cfg: TickerConfig,
    gc: gspread.Client,
    data_dir: Path = DATA_DIR,
    batch_size: int = DEFAULT_BATCH_SIZE,
    overwrite: bool = False,
) -> tuple[int, int, int]:
    """Backfill historical holdings for one ticker from Google Sheets into daily Parquet partitions.

    Returns (written_count, skipped_count, error_count).
    """
    spreadsheet = _call_with_retry(gc.open_by_key, cfg.sheet_id)
    worksheets = _call_with_retry(spreadsheet.worksheets)
    print(f"[{cfg.ticker.upper()}] Found {len(worksheets)} worksheets in Google Sheet.")

    written = 0
    skipped = 0
    errors = 0

    for start in range(0, len(worksheets), batch_size):
        batch = worksheets[start : start + batch_size]
        ranges = [f"'{ws.title.replace(chr(39), chr(39) * 2)}'!A1:Z" for ws in batch]
        batch_values = _batch_get_with_retry(spreadsheet, ranges)

        for ws, rows in zip(batch, batch_values):
            if not rows or len(rows) < 2:
                skipped += 1
                continue

            header = rows[0]
            data_rows = rows[1:]
            # Pad short rows so DataFrame construction matches header width
            width = len(header)
            padded = [r[:width] + [""] * max(0, width - len(r)) for r in data_rows]
            raw_df = pd.DataFrame(padded, columns=header)

            try:
                fallback_date = _parse_title_date(ws.title)
                as_of_date, normalized_df = normalize_holdings_df(raw_df, fallback_date=fallback_date)
                out_path = partition_path(cfg.ticker, as_of_date, data_dir=data_dir)
                if write_partition(normalized_df, out_path, overwrite=overwrite):
                    written += 1
                else:
                    skipped += 1
            except Exception as exc:
                errors += 1
                print(
                    f"[{cfg.ticker.upper()}] Skipping worksheet '{ws.title}' due to error: {exc}",
                    file=sys.stderr,
                )

        processed = min(start + batch_size, len(worksheets))
        print(
            f"[{cfg.ticker.upper()}] Processed {processed}/{len(worksheets)} tabs "
            f"(written={written}, skipped={skipped}, errors={errors})"
        )
        if processed < len(worksheets):
            time.sleep(1.5)

    return written, skipped, errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="One-time backfill of historical ETF holdings from Google Sheets to Parquet partitions."
    )
    parser.add_argument(
        "--ticker",
        action="append",
        choices=sorted(TICKERS_BY_NAME.keys()),
        help="Limit backfill to specific ticker(s). Defaults to all configured tickers.",
    )
    parser.add_argument(
        "--credentials",
        type=Path,
        default=DEFAULT_CREDENTIALS_PATH,
        help=f"Path to Google service account JSON (default: {DEFAULT_CREDENTIALS_PATH}).",
    )
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=DATA_DIR,
        help=f"Output data directory (default: {DATA_DIR}).",
    )
    parser.add_argument(
        "--batch-size",
        type=int,
        default=DEFAULT_BATCH_SIZE,
        help=f"Worksheets fetched per Sheets API batch call (default: {DEFAULT_BATCH_SIZE}).",
    )
    parser.add_argument(
        "--overwrite",
        action="store_true",
        help="Overwrite existing Parquet partitions.",
    )
    args = parser.parse_args(argv)

    if not args.credentials.exists():
        print(f"Credentials file not found: {args.credentials}", file=sys.stderr)
        return 1

    gc = gspread.service_account(filename=str(args.credentials))
    selected = [TICKERS_BY_NAME[t] for t in args.ticker] if args.ticker else list(TICKERS)

    total_errors = 0
    for cfg in selected:
        if not cfg.sheet_id:
            print(f"[{cfg.ticker.upper()}] No legacy Google Sheet configured, skipping backfill.")
            continue
        written, skipped, errors = backfill_ticker(
            cfg,
            gc=gc,
            data_dir=args.data_dir,
            batch_size=args.batch_size,
            overwrite=args.overwrite,
        )
        total_errors += errors
        print(
            f"[{cfg.ticker.upper()}] Done: written={written}, skipped={skipped}, errors={errors}"
        )

    return 1 if total_errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
