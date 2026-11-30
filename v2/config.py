from __future__ import annotations

import dataclasses
from datetime import date
from pathlib import Path


@dataclasses.dataclass(frozen=True)
class TickerConfig:
    ticker: str
    csv_url: str
    sheet_id: str | None = None


TICKERS: tuple[TickerConfig, ...] = (
    TickerConfig(
        ticker="hfgm",
        csv_url="https://unlimitedetfs.com/wp-content/uploads/data/TidalFG_Holdings_HFGM.csv",
        sheet_id="1qSxF2O1K7ZznYiYPmco0-2bjly6BOfchF122oUMSC1w",
    ),
    TickerConfig(
        ticker="hfeq",
        csv_url="https://unlimitedetfs.com/wp-content/uploads/data/TidalFG_Holdings_HFEQ.csv",
        sheet_id="11cnEliJDlETvYHXE2UKCo4CbzGbZPT8jjGGxF53H3e0",
    ),
    TickerConfig(
        ticker="hfnd",
        csv_url="https://unlimitedetfs.com/wp-content/uploads/data/TidalFG_Holdings_HFND.csv",
    ),
    TickerConfig(
        ticker="hfmf",
        csv_url="https://unlimitedetfs.com/wp-content/uploads/data/TidalFG_Holdings_HFMF.csv",
    ),
)

TICKERS_BY_NAME: dict[str, TickerConfig] = {t.ticker: t for t in TICKERS}

V2_DIR = Path(__file__).resolve().parent
DATA_DIR = V2_DIR / "data"
DEFAULT_CREDENTIALS_PATH = V2_DIR.parent / "positionsdownloader-b257900bcaa5.json"


def partition_path(ticker: str, as_of_date: date, data_dir: Path = DATA_DIR) -> Path:
    """Return the immutable daily partition path: data/{ticker}/{YYYY}/{YYYY-MM-DD}.parquet."""
    return data_dir / ticker.lower() / f"{as_of_date.year:04d}" / f"{as_of_date.isoformat()}.parquet"
