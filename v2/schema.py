from __future__ import annotations

import os
from datetime import date
from pathlib import Path

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

from v2.config import DATA_DIR

RAW_TO_CANONICAL_COLUMNS: dict[str, str] = {
    "Date": "date",
    "Account": "account",
    "StockTicker": "stock_ticker",
    "CUSIP": "cusip",
    "SecurityName": "security_name",
    "Shares": "shares",
    "Price": "price",
    "MarketValue": "market_value",
    "Weightings": "weighting_pct",
    "NetAssets": "net_assets",
    "SharesOutstanding": "shares_outstanding",
    "CreationUnits": "creation_units",
}

STRING_COLUMNS: tuple[str, ...] = (
    "account",
    "stock_ticker",
    "cusip",
    "security_name",
)

FLOAT_COLUMNS: tuple[str, ...] = (
    "shares",
    "price",
    "market_value",
    "weighting_pct",
    "net_assets",
    "shares_outstanding",
    "creation_units",
)

HOLDINGS_SCHEMA = pa.schema(
    [
        pa.field("date", pa.date32(), nullable=False),
        pa.field("account", pa.string()),
        pa.field("stock_ticker", pa.string()),
        pa.field("cusip", pa.string()),
        pa.field("security_name", pa.string()),
        pa.field("shares", pa.float64()),
        pa.field("price", pa.float64()),
        pa.field("market_value", pa.float64()),
        pa.field("weighting_pct", pa.float64()),
        pa.field("net_assets", pa.float64()),
        pa.field("shares_outstanding", pa.float64()),
        pa.field("creation_units", pa.float64()),
    ]
)


def _clean_numeric_series(series: pd.Series) -> pd.Series:
    cleaned = (
        series.astype(str)
        .str.strip()
        .str.replace(",", "", regex=False)
        .str.replace("$", "", regex=False)
        .str.replace("%", "", regex=False)
    )
    cleaned = cleaned.replace({"": pd.NA, "nan": pd.NA, "None": pd.NA, "N/A": pd.NA})
    return pd.to_numeric(cleaned, errors="coerce").astype("float64")


def normalize_holdings_df(
    raw_df: pd.DataFrame,
    fallback_date: date | None = None,
) -> tuple[date, pd.DataFrame]:
    """Clean and normalize a raw holdings DataFrame into the canonical schema.

    Returns (as_of_date, normalized_df). Raises ValueError if no valid rows exist.
    """
    if raw_df.empty:
        raise ValueError("Raw holdings DataFrame is empty.")

    df = raw_df.copy()
    df.columns = [str(c).strip() for c in df.columns]

    # Rename known raw columns to canonical snake_case names
    rename_map = {k: v for k, v in RAW_TO_CANONICAL_COLUMNS.items() if k in df.columns}
    df = df.rename(columns=rename_map)

    # Drop completely blank rows
    df = df.dropna(how="all")
    if "security_name" in df.columns:
        sec_str = df["security_name"].astype(str).str.strip()
        df = df[sec_str.ne("") & sec_str.ne("nan") & sec_str.ne("None")]

    if df.empty:
        raise ValueError("No valid holdings rows remain after dropping blank rows.")

    # Ensure all expected columns exist
    for col in HOLDINGS_SCHEMA.names:
        if col not in df.columns:
            df[col] = pd.NA

    # Parse as-of date from the Date column (falling back to fallback_date if needed)
    parsed_dates = pd.to_datetime(df["date"], errors="coerce").dt.date
    valid_dates = parsed_dates.dropna()
    if not valid_dates.empty:
        as_of_date = valid_dates.mode().iloc[0]
        df["date"] = parsed_dates.fillna(as_of_date)
    elif fallback_date is not None:
        as_of_date = fallback_date
        df["date"] = as_of_date
    else:
        raise ValueError("Could not determine as-of date from holdings data.")

    for col in STRING_COLUMNS:
        df[col] = df[col].where(df[col].notna(), None)
        df[col] = df[col].map(lambda v: v.strip() if isinstance(v, str) else (str(v).strip() if v is not None else None))

    for col in FLOAT_COLUMNS:
        df[col] = _clean_numeric_series(df[col])

    df = df[HOLDINGS_SCHEMA.names].reset_index(drop=True)
    return as_of_date, df


def write_partition(df: pd.DataFrame, path: Path, overwrite: bool = False) -> bool:
    """Write a single daily Parquet partition atomically.

    Returns True if written, False if skipped because the file already exists.
    """
    if path.exists() and not overwrite:
        return False

    path.parent.mkdir(parents=True, exist_ok=True)
    table = pa.Table.from_pandas(df, schema=HOLDINGS_SCHEMA, preserve_index=False)
    tmp_path = path.with_suffix(".parquet.tmp")
    pq.write_table(table, tmp_path, compression="zstd")
    os.replace(tmp_path, path)
    return True


def load_ticker_history(ticker: str, data_dir: Path = DATA_DIR) -> pd.DataFrame:
    """Load all daily Parquet partitions for a ticker into a single DataFrame."""
    ticker_dir = data_dir / ticker.lower()
    if not ticker_dir.exists():
        raise FileNotFoundError(f"No data directory found at {ticker_dir}")
    df = pd.read_parquet(ticker_dir, engine="pyarrow")
    return df.sort_values(["date", "market_value"], ascending=[True, False]).reset_index(drop=True)
