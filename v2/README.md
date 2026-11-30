# HF Positions v2 (Parallel Storage Pipeline)

Stores daily ETF holdings for `HFGM` and `HFEQ` as **write-once, immutable Parquet partitions** sourced directly from the ETF issuer (`unlimitedetfs.com`).

This runs in parallel with the legacy Google Sheets pipeline (`main.py` + `daily_build.yml`) without modifying it.

## Layout

```text
v2/
  config.py      # Ticker configs, issuer CSV URLs, partition paths
  schema.py      # Canonical PyArrow schema, normalization, atomic partition writer & loader
  ingest.py      # Daily fetcher (unlimitedetfs.com -> v2/data/{ticker}/{YYYY}/{YYYY-MM-DD}.parquet)
  backfill.py    # One-time batched backfill from legacy Google Sheets
  data/
    hfgm/YYYY/YYYY-MM-DD.parquet
    hfeq/YYYY/YYYY-MM-DD.parquet
```

## Usage

**Daily ingest (fetches latest CSV from issuer, skips if partition already exists):**
```bash
uv run python -m v2.ingest
```

**One-time backfill from Google Sheets (resumable, batched to stay within Sheets API quota):**
```bash
uv run python -m v2.backfill
```

**Load full history in Python:**
```python
from v2.schema import load_ticker_history

df = load_ticker_history("hfgm")
```
