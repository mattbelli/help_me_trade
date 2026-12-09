"""Daily top-up of the standing open-interest store behind ``data/oi_walls.db``.

2026-12-08 migration (Databento retirement):
  Databento's OPRA.PILLAR L0 statistics feed stopped being $0.00 after the
  Standard subscription ended on 2026-10-26 (quoting ~$0.54/day across
  opra + opra_ndx), freezing ``data/oi_walls.db`` at 2026-10-23.

  The default ``--provider broker`` mode now pulls the full standing OI boards
  for FREE from existing broker connections:
    * Primary: Schwab WAF-gated, expiry-chunked ``get_option_chain`` for
      ``$SPX`` (``SPX`` + ``SPXW`` -> ``source="opra"``) and ``$NDX``
      (``NDX`` + ``NDXP`` -> ``source="opra_ndx"``). Fresh T+1 OCC OI.
    * Fallback (``opra`` only): Alpaca ``GET /v2/options/contracts`` filtered
      strictly to ``SPX`` + ``SPXW`` (excluding ``SPXO`` for universe
      continuity), stamped with Alpaca's actual ``open_interest_date``.

  Scope continuity: ``opra`` stays pinned strictly to ``SPX``/``SPXW`` and
  ``opra_ndx`` to ``NDX``/``NDXP`` so the 2013-2026 series never drifts.
  CME ``sme`` (GLBX.MDP3) has no Schwab/Alpaca option-chain equivalent and
  remains parked under ``--provider databento``.

Usage:
  .venv/bin/python tools/oi_refresh.py                     # broker refresh (opra + opra_ndx)
  .venv/bin/python tools/oi_refresh.py --feed opra         # SPX/SPXW only
  .venv/bin/python tools/oi_refresh.py --dry-run           # fetch + validate, no DB write
  .venv/bin/python tools/oi_refresh.py --provider databento --dry-run
"""

from __future__ import annotations

import argparse
import logging
import math
import os
import sqlite3
import sys
import time
from collections import Counter
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from dotenv import load_dotenv

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from imports.option_symbol import parse_occ_symbol  # noqa: E402
from trading.market_calendar import is_trading_day  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
OI_DB_PATH = ROOT / "data" / "oi_walls.db"
_ET = ZoneInfo("America/New_York")

SCHEMA = "statistics"
FEEDS: dict[str, dict[str, Any]] = {
    "sme": {
        "dataset": "GLBX.MDP3",
        "symbols": "SME.OPT",
        "parser_name": "parse_sme",
        "out_dir": ROOT / "data" / "databento" / "sme_oi",
        "max_cost": 0.05,
        "first_date": date(2025, 11, 18),
        "per_day": False,
    },
    "opra": {
        "dataset": "OPRA.PILLAR",
        "symbols": "SPX.OPT,SPXW.OPT",
        "parser_name": "parse_opra",
        "out_dir": ROOT / "data" / "databento" / "opra_index_oi",
        "max_cost": 0.0,
        "first_date": date(2026, 7, 17),
        "per_day": True,
    },
    "opra_ndx": {
        "dataset": "OPRA.PILLAR",
        "symbols": "NDX.OPT,NDXP.OPT",
        "parser_name": "parse_opra",
        "out_dir": ROOT / "data" / "databento" / "opra_ndx_oi",
        "max_cost": 0.0,
        "first_date": date(2026, 9, 21),
        "per_day": True,
    },
}

BROKER_FEEDS: dict[str, dict[str, Any]] = {
    "opra": {
        "schwab_symbol": "$SPX",
        "alpaca_symbol": "SPX",
        "roots": frozenset({"SPX", "SPXW"}),
        "chunk_size": 6,
        "min_rows": 5000,
    },
    "opra_ndx": {
        "schwab_symbol": "$NDX",
        "alpaca_symbol": None,
        "roots": frozenset({"NDX", "NDXP"}),
        "chunk_size": 6,
        "min_rows": 1000,
    },
}

STYPE = "parent"
DL_ATTEMPTS = 3
DL_BACKOFF_S = 15

logger = logging.getLogger("oi_refresh")


def open_oi_db(db_path: Path | None = None) -> sqlite3.Connection:
    """Open ``data/oi_walls.db`` in WAL mode with 30s busy timeout (no databento dep)."""
    path = db_path or OI_DB_PATH
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, timeout=30.0)
    conn.execute("PRAGMA busy_timeout=30000")
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute(
        """CREATE TABLE IF NOT EXISTS oi_daily (
        date TEXT NOT NULL, source TEXT NOT NULL, root TEXT NOT NULL,
        expiry TEXT NOT NULL, cp TEXT NOT NULL, strike REAL NOT NULL,
        oi INTEGER NOT NULL,
        PRIMARY KEY (date, source, root, expiry, cp, strike))"""
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_oi_expiry ON oi_daily (expiry, date)")
    conn.execute("CREATE TABLE IF NOT EXISTS done_files (path TEXT PRIMARY KEY)")
    return conn


def _last_stored_date(conn: sqlite3.Connection, source: str) -> str | None:
    row = conn.execute("SELECT MAX(date) FROM oi_daily WHERE source=?", (source,)).fetchone()
    return row[0] if row and row[0] else None


def _schwab_publish_date(now_et: datetime) -> str:
    """Effective OPRA publish date (ET) for Schwab's current ``openInterest`` snapshot.

    OCC publishes prior-close OI pre-open (06:30-08:44 ET) on trading day D.
    Before 08:45 ET on a trading day (or anytime on a weekend/holiday), Schwab
    still carries the previous trading day's publish, so we step back rather
    than mislabelling yesterday's OI with today's date.
    """
    d = now_et.date()
    if is_trading_day(d) and (now_et.hour, now_et.minute) < (8, 45):
        d -= timedelta(days=1)
    for _ in range(14):
        if is_trading_day(d):
            return d.isoformat()
        d -= timedelta(days=1)
    return now_et.date().isoformat()


def _parse_positive_int(raw: object) -> int:
    if raw is None or isinstance(raw, bool):
        return 0
    try:
        val = float(str(raw).replace(",", "").strip())
    except (TypeError, ValueError):
        return 0
    if not math.isfinite(val) or val <= 0:
        return 0
    return int(val)


def _fetch_alpaca_oi(
    broker: Any,
    underlying: str,
    allowed_roots: frozenset[str],
    *,
    today_et: str,
) -> tuple[str, dict[tuple[str, str, str, float], int]]:
    """Fetch standing OI from Alpaca ``/v2/options/contracts`` with its true ``open_interest_date``.

    Never fabricates today's date when ``open_interest_date`` is missing — fails
    closed instead so stale broker data cannot masquerade as fresh.
    """
    contracts = broker.get_option_contracts(
        underlying, expiration_date_gte=today_et, limit=1000
    )
    if not isinstance(contracts, list) or not contracts:
        raise RuntimeError(f"Alpaca returned 0 option contracts for {underlying}")

    rows: dict[tuple[str, str, str, float], int] = {}
    oi_dates: Counter[str] = Counter()
    for item in contracts:
        if not isinstance(item, dict):
            continue
        oi = _parse_positive_int(item.get("open_interest"))
        if oi <= 0:
            continue
        compact = "".join(str(item.get("symbol") or "").split())
        parsed = parse_occ_symbol(compact)
        if parsed is None or parsed.underlying not in allowed_roots:
            continue
        key = (
            parsed.underlying,
            parsed.expiration.isoformat(),
            parsed.right,
            float(parsed.strike),
        )
        prev = rows.get(key, 0)
        if oi > prev:
            rows[key] = oi

        raw_date = str(item.get("open_interest_date") or "").strip()[:10]
        if raw_date:
            try:
                date.fromisoformat(raw_date)
                oi_dates[raw_date] += 1
            except ValueError:
                pass

    if not rows:
        raise RuntimeError(
            f"Alpaca returned no positive-OI contracts in {sorted(allowed_roots)}"
        )
    if not oi_dates:
        raise RuntimeError(
            f"Alpaca contracts for {underlying} carried no valid open_interest_date"
        )
    oi_date = oi_dates.most_common(1)[0][0]
    return oi_date, rows


def _store_oi_snapshot(
    conn: sqlite3.Connection,
    *,
    as_of_date: str,
    source: str,
    rows: dict[tuple[str, str, str, float], int],
    min_rows: int,
) -> int:
    """Atomically replace ``(as_of_date, source)`` rows once coverage clears ``min_rows``."""
    if len(rows) < min_rows:
        raise RuntimeError(
            f"[{source}] refusing to store partial snapshot: {len(rows)} rows < floor {min_rows}"
        )
    payload = [
        (as_of_date, source, root, expiry, cp, strike, oi)
        for (root, expiry, cp, strike), oi in rows.items()
    ]
    with conn:
        conn.execute(
            "DELETE FROM oi_daily WHERE date=? AND source=?",
            (as_of_date, source),
        )
        conn.executemany(
            "INSERT OR REPLACE INTO oi_daily"
            " (date, source, root, expiry, cp, strike, oi)"
            " VALUES (?,?,?,?,?,?,?)",
            payload,
        )
    return len(payload)


def refresh_broker(
    conn: sqlite3.Connection,
    feed: str,
    *,
    schwab: Any = None,
    alpaca: Any = None,
    as_of_override: date | None = None,
    now_et: datetime | None = None,
    dry_run: bool = False,
    allow_alpaca_fallback: bool = True,
) -> dict[str, Any]:
    """Refresh one OPRA index OI feed from Schwab (primary) with Alpaca fallback."""
    if feed not in BROKER_FEEDS:
        raise ValueError(
            f"Feed {feed!r} is not supported in broker mode (supported: {sorted(BROKER_FEEDS)})"
        )
    spec = BROKER_FEEDS[feed]
    now = now_et or datetime.now(_ET)
    today_et = now.date().isoformat()
    last = _last_stored_date(conn, feed)

    rows: dict[tuple[str, str, str, float], int] | None = None
    as_of: str | None = None
    provider_used: str | None = None
    schwab_err: Exception | None = None

    try:
        schwab_client = schwab
        if schwab_client is None:
            from brokers.schwab_market_data import SchwabMarketData

            schwab_client = SchwabMarketData.from_settings()
        fetched = schwab_client.get_option_chain_oi_sync(
            spec["schwab_symbol"],
            allowed_roots=spec["roots"],
            chunk_size=spec["chunk_size"],
        )
        if len(fetched) < spec["min_rows"]:
            raise RuntimeError(
                f"Schwab returned only {len(fetched)} rows for {spec['schwab_symbol']}"
                f" (min {spec['min_rows']})"
            )
        rows = fetched
        as_of = as_of_override.isoformat() if as_of_override else _schwab_publish_date(now)
        provider_used = "schwab"
    except Exception as exc:
        schwab_err = exc
        logger.warning("[%s] Schwab OI fetch failed (%s)", feed, exc)

    if rows is None:
        alpaca_sym = spec["alpaca_symbol"]
        if not allow_alpaca_fallback or not alpaca_sym:
            raise RuntimeError(
                f"[{feed}] Schwab failed ({schwab_err}) and no Alpaca fallback is available"
            ) from schwab_err
        logger.warning("[%s] Falling back to Alpaca /v2/options/contracts (%s)", feed, alpaca_sym)
        alpaca_client = alpaca
        if alpaca_client is None:
            from brokers.factory import get_broker

            alpaca_client = get_broker()
        alpaca_date, fetched = _fetch_alpaca_oi(
            alpaca_client,
            alpaca_sym,
            spec["roots"],
            today_et=today_et,
        )
        if len(fetched) < spec["min_rows"]:
            raise RuntimeError(
                f"Alpaca returned only {len(fetched)} rows for {alpaca_sym}"
                f" (min {spec['min_rows']})"
            )
        rows = fetched
        as_of = as_of_override.isoformat() if as_of_override else alpaca_date
        provider_used = "alpaca"

    assert as_of is not None and provider_used is not None
    total_oi = sum(rows.values())
    by_root: Counter[str] = Counter()
    for (root, _exp, _cp, _strike), _oi in rows.items():
        by_root[root] += 1

    if not dry_run:
        _store_oi_snapshot(
            conn,
            as_of_date=as_of,
            source=feed,
            rows=rows,
            min_rows=spec["min_rows"],
        )

    action = "dry-run" if dry_run else "stored"
    logger.info(
        "[%s] %s %d rows (total_oi=%s, roots=%s) via %s for %s (was %s)",
        feed,
        action,
        len(rows),
        f"{total_oi:,}",
        dict(sorted(by_root.items())),
        provider_used,
        as_of,
        last,
    )
    top_walls = sorted(rows.items(), key=lambda kv: kv[1], reverse=True)[:5]
    for (root, expiry, cp, strike), oi in top_walls:
        logger.info("  [%s] wall %s %s %s %g: %s", feed, root, expiry, cp, strike, f"{oi:,}")

    return {
        "feed": feed,
        "provider": provider_used,
        "as_of": as_of,
        "rows": len(rows),
        "total_oi": total_oi,
        "roots": dict(sorted(by_root.items())),
        "dry_run": dry_run,
    }


# --- Legacy Databento helpers (kept for --provider databento & existing tests) ---


def _instant(value: str) -> datetime:
    """ISO string -> aware UTC datetime. Dates and timestamps must be compared as
    instants, never as strings: '2026-08-01' sorts BEFORE '2026-08-01T00:00:00Z' while
    naming the same moment, which is how an empty window reached the API as a 422."""
    text = value.replace("Z", "+00:00")
    dt = datetime.fromisoformat(text if len(text) > 10 else f"{text}T00:00:00+00:00")
    return dt if dt.tzinfo else dt.replace(tzinfo=UTC)


def _windows(start: date, end_ts: str, per_day: bool) -> list[tuple[str, str, str]]:
    """(start, end, label) requests covering [start, end_ts]. The final window ends at
    the dataset's exact end so today's records are not left for tomorrow. Empty windows
    are dropped — a dataset whose end is exactly midnight has no data on that date yet."""
    end_day = end_ts[:10]
    if not per_day:
        spans = [(start.isoformat(), end_ts, f"{start.isoformat()}_{end_day}")]
    else:
        spans, d = [], start
        last = date.fromisoformat(end_day)
        while d <= last:
            nxt = d + timedelta(days=1)
            spans.append((d.isoformat(), end_ts if d == last else nxt.isoformat(), d.isoformat()))
            d = nxt
    return [s for s in spans if _instant(s[0]) < _instant(s[1])]


def _download(client: Any, spec: dict, start: str, end: str, part: Path) -> None:
    """Download one Databento statistics window with retries."""
    for attempt in range(1, DL_ATTEMPTS + 1):
        try:
            client.timeseries.get_range(
                dataset=spec["dataset"],
                schema=SCHEMA,
                symbols=spec["symbols"],
                stype_in=STYPE,
                start=start,
                end=end,
                path=str(part),
            )
            return
        except Exception as exc:
            part.unlink(missing_ok=True)
            if attempt == DL_ATTEMPTS:
                raise
            wait = DL_BACKOFF_S * attempt
            logger.warning(
                "download %s->%s attempt %d/%d failed (%s) — retrying in %ds",
                start,
                end,
                attempt,
                DL_ATTEMPTS,
                exc,
                wait,
            )
            time.sleep(wait)


def refresh(
    client: Any,
    conn: sqlite3.Connection,
    feed: str,
    *,
    start_override: date | None,
    max_cost: float | None,
    dry_run: bool,
) -> None:
    """Legacy Databento statistics refresh."""
    spec = FEEDS[feed]
    last = _last_stored_date(conn, feed)
    start = start_override or (date.fromisoformat(last) if last else spec["first_date"])
    end_ts = str(client.metadata.get_dataset_range(dataset=spec["dataset"])["end"])
    ceiling = spec["max_cost"] if max_cost is None else max_cost
    windows = _windows(start, end_ts, spec["per_day"])
    if not windows:
        logger.info("[%s] nothing new: stored through %s, dataset ends %s", feed, last, end_ts)
        return
    quoted = 0.0
    kept = []
    for w_start, w_end, label in windows:
        try:
            cost = client.metadata.get_cost(
                dataset=spec["dataset"],
                schema=SCHEMA,
                symbols=spec["symbols"],
                stype_in=STYPE,
                start=w_start,
                end=w_end,
            )
        except Exception as exc:
            if "symbology_invalid_request" not in str(exc):
                raise
            logger.info("[%s] %s: no symbols resolve (holiday/no session) — skipped", feed, w_start)
            continue
        kept.append((w_start, w_end, label))
        quoted += cost
        if cost > ceiling:
            raise RuntimeError(
                f"[{feed}] {w_start}: quoted ${cost:.4f} > max-cost ${ceiling:.4f}; aborting run"
            )
    windows = kept
    if not windows:
        logger.info("[%s] nothing new: every window since %s is a no-session day", feed, last)
        return
    logger.info(
        "[%s] %d window(s) %s -> %s quote $%.4f total (stored through %s)",
        feed,
        len(windows),
        start,
        end_ts,
        quoted,
        last,
    )
    if dry_run:
        return

    from tools import oi_condense

    parser = getattr(oi_condense, spec["parser_name"])
    out_dir = spec["out_dir"]
    out_dir.mkdir(parents=True, exist_ok=True)
    total = 0
    for w_start, w_end, label in windows:
        raw = out_dir / f"{label}.dbn.zst"
        if not raw.exists() or (w_start, w_end, label) == windows[-1]:
            part = raw.with_name(raw.name + ".part")
            part.unlink(missing_ok=True)
            _download(client, spec, w_start, w_end, part)
            part.replace(raw)
        total += oi_condense.condense_file(conn, raw, feed, parser, day=None)
    new_last = _last_stored_date(conn, feed)
    logger.info(
        "[%s] condensed %d rows from %d file(s); stored through %s (was %s)",
        feed,
        total,
        len(windows),
        new_last,
        last,
    )
    for r in conn.execute(
        "SELECT root, expiry, cp, strike, oi FROM oi_daily"
        " WHERE source=? AND date=? ORDER BY oi DESC LIMIT 5",
        (feed, new_last),
    ):
        logger.info("  [%s] wall %s %s %s %g: %s", feed, *r[:4], f"{r[4]:,}")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument(
        "--provider",
        choices=("broker", "databento"),
        default="broker",
        help="OI source: broker (free Schwab + Alpaca fallback, default) or legacy databento",
    )
    ap.add_argument("--feed", choices=[*FEEDS, "all"], default="all")
    ap.add_argument(
        "--as-of",
        type=date.fromisoformat,
        default=None,
        help="override stored date in broker mode (YYYY-MM-DD)",
    )
    ap.add_argument(
        "--no-alpaca-fallback",
        action="store_true",
        help="in broker mode, fail instead of falling back to Alpaca when Schwab errors",
    )
    ap.add_argument(
        "--start",
        type=date.fromisoformat,
        help="(databento) override the resume point (default: the feed's last stored date)",
    )
    ap.add_argument(
        "--max-cost",
        type=float,
        help="(databento) override the feed's spend ceiling for this run",
    )
    ap.add_argument("--dry-run", action="store_true", help="fetch/quote only, write nothing")
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    load_dotenv(ROOT / ".env")
    conn = open_oi_db()
    try:
        failed: list[str] = []
        if args.provider == "broker":
            if args.feed == "all":
                feeds = list(BROKER_FEEDS)
            elif args.feed in BROKER_FEEDS:
                feeds = [args.feed]
            else:
                logger.error(
                    "Feed %r is Databento-only; use --provider databento or one of %s",
                    args.feed,
                    sorted(BROKER_FEEDS),
                )
                return 2

            schwab_client: Any = None
            try:
                from brokers.schwab_market_data import SchwabMarketData

                schwab_client = SchwabMarketData.from_settings()
            except Exception as exc:
                logger.warning("Schwab client init failed (%s) — per-feed fallback active", exc)

            for feed in feeds:
                try:
                    refresh_broker(
                        conn,
                        feed,
                        schwab=schwab_client,
                        as_of_override=args.as_of,
                        dry_run=args.dry_run,
                        allow_alpaca_fallback=not args.no_alpaca_fallback,
                    )
                except Exception as exc:
                    logger.error("[%s] FAILED: %s", feed, exc)
                    failed.append(feed)
        else:
            import databento as db

            client = db.Historical(os.environ["DATABENTO_API_KEY"])
            feeds = list(FEEDS) if args.feed == "all" else [args.feed]
            for feed in feeds:
                try:
                    refresh(
                        client,
                        conn,
                        feed,
                        start_override=args.start,
                        max_cost=args.max_cost,
                        dry_run=args.dry_run,
                    )
                except Exception as exc:
                    logger.error("[%s] FAILED: %s", feed, exc)
                    failed.append(feed)

        if failed:
            logger.error("feeds failed: %s", ", ".join(failed))
            return 1
        return 0
    finally:
        conn.close()


if __name__ == "__main__":
    raise SystemExit(main())
