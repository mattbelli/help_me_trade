#!/usr/bin/env python3
"""Post-close options-chain sampler — the forward arm of the IV corpus.

The DoltHub snapshot in ``data/options_iv_history.db`` is frozen at 2026-07-17 and
cannot be extended (shallow clone, no pull). Everything after that date has to be
collected, and this is the collector: one sweep after each close, writing a per-
contract band plus a per-underlying IV row for every symbol the universe has ever
contained.

Read-only against the broker — contract metadata and market data only, never an
order path. Safe to re-run: a session's rows are replaced, not duplicated.

    python tools/options_chain_sampler.py                # today's session
    python tools/options_chain_sampler.py --session 2026-07-24
    python tools/options_chain_sampler.py --dry-run --symbols SPY,AAPL
    python tools/options_chain_sampler.py --preclose      # the 15:45 ET reading

``--preclose`` is the pre-close twin: the deep-tier names only, IV reading only
(no contract rows, no OI, no HV — the daily bar is still partial), written to
``iv_preclose``. It self-gates to the last 10-20 minutes of the session so one
cron line firing at :45 every hour covers both DST regimes and 13:00 half-days;
outside the window it exits before touching the broker. Why it exists: with
0DTE the close is the expiration boundary, and the 3:45 PM ATM short-dated IV
predicts next-day realized variance far better than the 4:00 PM one (SSRN
7279624). This captures both stamps under ONE construction so that claim can be
measured here before any vol model leans on either.
"""

from __future__ import annotations

import argparse
import logging
import sys
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from brokers.alpaca import AlpacaAdapter  # noqa: E402
from db.options_chain_history import (  # noqa: E402
    backfill_iv_daily_oi,
    backfill_open_interest,
    finish_run,
    init_chain_tables,
    register_universe,
    start_run,
    universe_symbols,
    universe_tiers,
    write_chain_rows,
    write_iv_daily,
    write_iv_preclose,
)
from signals.options_chain_snapshot import (  # noqa: E402
    atm_iv,
    bar_volume,
    board_aggregates,
    constant_maturity_iv,
    front_atm_iv,
    in_band,
    is_optionable_symbol,
    parse_occ,
    wide_fetch_window,
)
from signals.universe import all_watchlist_symbols_fresh  # noqa: E402
from signals.volatility import forecast_vol  # noqa: E402
from trading.market_calendar import is_early_close, is_trading_day  # noqa: E402

logger = logging.getLogger("options_chain_sampler")
_ET = ZoneInfo("America/New_York")

# Index ETFs anchor the vol surface whatever the watchlist happens to hold today,
# so they are always in the universe (watchlists-are-dynamic doctrine: the sweep
# is sized by the append-only universe table, never by today's list).
CORE_ROOTS = ("SPY", "QQQ", "IWM", "DIA")

# Enough history for the EWMA seed plus its regime lookback.
HV_BAR_DAYS = 400
# The vendor pages the chain 1,000 at a time; SPY's board is ~13,600 contracts.
CHAIN_MAX_PAGES = 25
# Bar requests are chunked so one unfetchable ticker cannot empty the HV column.
BAR_BATCH = 25
# Wide tier reads a filtered slice, but the vendor still pages ALPHABETICALLY —
# a dense chain on one page comes back near-dated only and cannot bracket 30 DTE
# (measured: SPY returned 7/10/11-DTE expiries). A few pages covers ordinary names.
WIDE_MAX_PAGES = 5


# The pre-close reading is taken 10-20 minutes before the session close: late
# enough to carry nearly all of the day's information, early enough that the
# same-day expiries still have time value. Session-relative, never a fixed 15:45
# — a half-day closes at 13:00 and a fixed clock would read a closed market.
PRECLOSE_LEAD_MIN = (10, 20)


def preclose_window_open(now_et: datetime) -> bool:
    """Whether ``now_et`` sits inside the pre-close sampling window."""
    d = now_et.date()
    if not is_trading_day(d):
        return False
    close = now_et.replace(hour=13 if is_early_close(d) else 16, minute=0, second=0, microsecond=0)
    lead = (close - now_et).total_seconds() / 60
    return PRECLOSE_LEAD_MIN[0] <= lead <= PRECLOSE_LEAD_MIN[1]


def et_clock_allows(
    now_et: datetime,
    *,
    at_et_hour: int | None = None,
    min_et_hour: int | None = None,
    min_et_minute: int = 0,
) -> bool:
    """Return True if ``now_et`` passes optional DST-safe ET clock guards."""
    if at_et_hour is not None and now_et.hour != at_et_hour:
        return False
    if min_et_hour is not None and (now_et.hour, now_et.minute) < (
        min_et_hour,
        min_et_minute,
    ):
        return False
    return True


def resolve_universe() -> list[str]:
    """Register today's sources into the append-only universe, then return all of it."""
    try:
        watch = all_watchlist_symbols_fresh()
    except Exception:
        logger.exception("Watchlist read failed — falling back to the stored universe")
        watch = []
    register_universe(list(CORE_ROOTS), source="core")
    tradable = [s for s in watch if is_optionable_symbol(s)]
    skipped = sorted(set(watch) - set(tradable))
    if skipped:
        # Never let these into an append-only table — see is_optionable_symbol.
        logger.info("Skipping %d non-optionable watchlist symbols: %s", len(skipped), ", ".join(skipped))
    if tradable:
        register_universe(tradable, source="watchlist")
    return [s for s in universe_symbols() if is_optionable_symbol(s)]


def fetch_daily_bars(adapter: AlpacaAdapter, symbols: list[str]) -> dict:
    """Daily bars for the HV column, chunked so one bad symbol cannot empty it.

    A single unfetchable ticker 400s the whole batch request, and an append-only
    universe steadily accumulates them as names delist. On a chunk failure the
    chunk is retried symbol-by-symbol so only the genuinely-bad ones are lost.
    """
    out: dict = {}
    for start in range(0, len(symbols), BAR_BATCH):
        chunk = symbols[start : start + BAR_BATCH]
        try:
            out.update(adapter.get_stock_bars_batch(chunk, timeframe="1Day", days=HV_BAR_DAYS) or {})
            continue
        except Exception:
            logger.warning("Daily-bar batch failed for %d symbols — retrying singly", len(chunk))
        for sym in chunk:
            try:
                out.update(adapter.get_stock_bars_batch([sym], timeframe="1Day", days=HV_BAR_DAYS) or {})
            except Exception:
                logger.warning("Daily bars unavailable for %s — no HV this run", sym)
    return out


def sample_symbol(
    adapter: AlpacaAdapter, sym: str, session: str, session_date: date, bars: list,
    tier: str = "deep", wide_pages: int = WIDE_MAX_PAGES,
) -> tuple[list[dict], dict, list[tuple[str, str, int]], tuple[int, int], str | None]:
    """Sample one underlying.

    Returns ``(banded_rows, iv_row, oi_observations, board_oi_totals, error)``.
    ``oi_observations`` and ``board_oi_totals`` describe the PRIOR session — the
    vendor publishes open interest a session in arrears.

    ``tier='wide'`` collects an IV reading ONLY: a filtered slice of the chain
    instead of the board, no per-contract rows stored, and no open-interest call.
    That is what makes breadth affordable (~0.06s vs ~0.3-0.9s per name, one row
    instead of ~1,100). Study B measured the cost of NOT having breadth: the
    IV-level effect is real on 2,112 names and absent on our 37.
    """
    snap = adapter.get_stock_snapshot_fields(sym) or {}
    spot = snap.get("last_price")
    if not spot or spot <= 0:
        return [], {}, [], (0, 0), "no spot"

    wide = tier == "wide"
    if wide:
        snaps = adapter.get_option_chain_snapshot(
            sym, limit=1000, max_pages=wide_pages,
            **wide_fetch_window(session_date, spot),
        )
    else:
        snaps = adapter.get_option_chain_snapshot(sym, limit=1000, max_pages=CHAIN_MAX_PAGES)
    if not snaps:
        return [], {}, [], (0, 0), "empty chain"

    board: list[dict] = []
    banded: list[dict] = []
    iv_by_expiry: dict[date, list[tuple[float, float]]] = {}

    for occ, s in snaps.items():
        c = parse_occ(occ)
        if c is None:
            continue
        volume, bar_date = bar_volume(s.get("dailyBar"), session)
        quote = s.get("latestQuote") or {}
        trade = s.get("latestTrade") or {}
        greeks = s.get("greeks") or {}
        iv = s.get("impliedVolatility")
        dte = (c.expiration - session_date).days

        # Whole-board row: aggregates must not be band-truncated.
        board.append(
            {"opt_type": c.opt_type, "volume": volume, "bar_date": bar_date,
             "session": session, "open_interest": 0}
        )
        if iv and iv > 0:
            iv_by_expiry.setdefault(c.expiration, []).append((c.strike, float(iv)))

        if wide or not in_band(c.strike, spot, dte):
            continue
        banded.append(
            {
                "session": session, "occ": c.occ, "underlying": sym,
                "expiration": c.expiration.isoformat(), "strike": c.strike,
                "opt_type": c.opt_type, "style": None, "spot": spot,
                "bid": quote.get("bp"), "ask": quote.get("ap"),
                "bid_size": quote.get("bs"), "ask_size": quote.get("as"),
                "last_price": trade.get("p"), "volume": volume, "bar_date": bar_date,
                "open_interest": None, "oi_date": None, "iv": iv,
                "delta": greeks.get("delta"), "gamma": greeks.get("gamma"),
                "theta": greeks.get("theta"), "vega": greeks.get("vega"),
                "rho": greeks.get("rho"),
            }
        )

    agg = board_aggregates(board)
    front_iv, front_dte = front_atm_iv(iv_by_expiry, spot, session_date)
    cm_points: list[tuple[int, float]] = []
    for expiry, points in iv_by_expiry.items():
        value = atm_iv(points, spot)
        if value is not None:
            cm_points.append(((expiry - session_date).days, value))
    iv30 = constant_maturity_iv(cm_points)

    hv = None
    fc = forecast_vol(sym, bars, today=session_date) if bars else None
    if fc is not None:
        hv = fc.annualized

    iv_row = {
        "session": session, "underlying": sym, "spot": spot,
        "atm_iv_30d": iv30, "atm_iv_front": front_iv, "front_dte": front_dte,
        "hv_ewma": hv,
        "vrp": (iv30 - hv) if (iv30 is not None and hv is not None) else None,
        # A wide fetch reads a slice, so these are NOT board totals and must not be
        # written as if they were — the tier column is what tells a reader that.
        "call_volume": 0 if wide else agg.call_volume,
        "put_volume": 0 if wide else agg.put_volume,
        "call_oi": 0, "put_oi": 0,
        "contracts_observed": agg.contracts_observed,
        "contracts_stored": len(banded), "bars_current": agg.bars_current,
        "tier": tier,
    }

    if wide:
        # No open-interest call: it is a second request per name, and OI is not an
        # input to the IV reading this tier exists for.
        return [], iv_row, [], (0, 0), None

    # Open interest, for whichever session the vendor stamped it with.
    oi_obs: list[tuple[str, str, int]] = []
    call_oi = put_oi = 0
    contracts = adapter.get_option_contracts(sym, expiration_date_gte=session, limit=10000)
    for item in contracts:
        occ = str(item.get("symbol") or "").strip().upper()
        oi_date = item.get("open_interest_date")
        raw_oi = item.get("open_interest")
        if not occ or not oi_date or raw_oi in (None, ""):
            continue
        try:
            oi = int(raw_oi)
        except (TypeError, ValueError):
            continue
        parsed = parse_occ(occ)
        if parsed is None:
            continue
        oi_obs.append((occ, str(oi_date), oi))
        if parsed.opt_type == "call":
            call_oi += oi
        else:
            put_oi += oi

    return banded, iv_row, oi_obs, (call_oi, put_oi), None


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--session", help="ET session date (default: today)")
    ap.add_argument("--symbols", help="comma-separated override of the universe")
    ap.add_argument("--dry-run", action="store_true", help="fetch and report, write nothing")
    ap.add_argument("--force", action="store_true", help="run even on a non-trading day")
    ap.add_argument(
        "--preclose",
        action="store_true",
        help="pre-close IV reading of the deep tier into iv_preclose (self-gated to "
        "10-20 min before the close; --force overrides the window)",
    )
    ap.add_argument(
        "--allow-backdate",
        action="store_true",
        help="permit a past --session (testing only; the capture is NOT that session)",
    )
    ap.add_argument(
        "--at-et-hour",
        type=int,
        default=None,
        help="only run when current America/New_York hour equals this (0-23); exits 0 otherwise",
    )
    ap.add_argument(
        "--min-et-hour",
        type=int,
        default=None,
        help="only run at or after this ET hour (0-23, paired with --min-et-minute); exits 0 earlier",
    )
    ap.add_argument(
        "--min-et-minute",
        type=int,
        default=0,
        help="ET minute threshold paired with --min-et-hour (0-59)",
    )
    args = ap.parse_args(argv)

    if args.at_et_hour is not None and not (0 <= args.at_et_hour <= 23):
        ap.error("--at-et-hour must be between 0 and 23")
    if args.min_et_hour is not None and not (0 <= args.min_et_hour <= 23):
        ap.error("--min-et-hour must be between 0 and 23")
    if not (0 <= args.min_et_minute <= 59):
        ap.error("--min-et-minute must be between 0 and 59")

    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s"
    )

    now_et = datetime.now(_ET)
    if not args.force and not et_clock_allows(
        now_et,
        at_et_hour=args.at_et_hour,
        min_et_hour=args.min_et_hour,
        min_et_minute=args.min_et_minute,
    ):
        logger.info(
            "ET clock %02d:%02d outside guard (--at-et-hour=%s --min-et-hour=%s:%02d) — exiting",
            now_et.hour,
            now_et.minute,
            args.at_et_hour,
            args.min_et_hour,
            args.min_et_minute,
        )
        return 0

    today = now_et.date()
    session = args.session or today.isoformat()
    session_date = date.fromisoformat(session)
    if not is_trading_day(session_date) and not args.force:
        logger.info("%s is not a trading day — nothing to sample", session)
        return 0
    if args.preclose and not args.force and not preclose_window_open(now_et):
        return 0  # the hourly cron firing that isn't the one before the close
    # Snapshots are a LIVE read with no history endpoint, so a past --session does
    # not sample that session — it labels today's quotes with an old date, and the
    # daily bars attached can even postdate the label. Writing that into the corpus
    # would be indistinguishable from real history later, so it takes an explicit flag.
    if session_date != today and not args.allow_backdate:
        logger.error(
            "Refusing --session %s: snapshots are live-only, so this would store "
            "today's chain under a past date. Pass --allow-backdate if you are "
            "testing and understand the rows are not real history.",
            session,
        )
        return 2
    if session_date != today:
        logger.warning(
            "BACKDATED RUN: rows stored for %s are today's live chain, not that "
            "session's history — do not treat them as observations.",
            session,
        )

    if not args.dry_run:
        init_chain_tables()
    if args.symbols:
        symbols = sorted({s.strip().upper() for s in args.symbols.split(",") if s.strip()})
    elif args.dry_run:
        # A dry run must not create or write the corpus DB, so it previews today's
        # sources rather than reading (and extending) the append-only universe.
        symbols = sorted(set(CORE_ROOTS) | set(all_watchlist_symbols_fresh()))
    elif args.preclose:
        # The close run owns the universe; this reads the names we might trade.
        symbols = sorted(set(CORE_ROOTS) | set(universe_symbols(tier="deep")))
    else:
        symbols = resolve_universe()
    if not symbols:
        logger.warning("Universe is empty — nothing to sample")
        return 0

    adapter = AlpacaAdapter.from_settings()
    if args.preclose:
        # Slice fetch for everyone: the IV reading is the whole point, and a board
        # read per name inside the last minutes of RTH would contend with the live
        # backend for the same vendor pipe. No bars: today's is still in progress.
        tiers = dict.fromkeys(symbols, "wide")
        raw_bars = {}
        logger.info("Pre-close IV reading of %d symbols for session %s", len(symbols), session)
    else:
        tiers = {} if args.dry_run else universe_tiers()
        if not args.dry_run:
            start_run(session)
        n_wide = sum(1 for s in symbols if tiers.get(s, "deep") == "wide")
        logger.info(
            "Sampling %d symbols for session %s (%d deep, %d wide)",
            len(symbols), session, len(symbols) - n_wide, n_wide,
        )
        raw_bars = fetch_daily_bars(adapter, symbols)

    from signals.strategy_scan import _stock_bars_to_dated

    total_contracts = total_oi = ok = 0
    failures: list[str] = []
    oi_by_date: dict[str, list[tuple[str, str, int]]] = {}
    oi_totals_by_date: dict[str, dict[str, tuple[int, int]]] = {}

    for sym in symbols:
        try:
            bars = _stock_bars_to_dated(list(raw_bars.get(sym) or []))
        except Exception:
            bars = []
        try:
            rows, iv_row, oi_obs, board_oi, err = sample_symbol(
                adapter, sym, session, session_date, bars, tiers.get(sym, "deep"),
                # 66 names, not 1,800: the slice can afford every page, and SPY's
                # window alone is >5,000 contracts (the 5-page cap was measured hit).
                wide_pages=CHAIN_MAX_PAGES if args.preclose else WIDE_MAX_PAGES,
            )
        except Exception:
            logger.exception("Sampling failed for %s", sym)
            failures.append(sym)
            continue
        if err:
            logger.warning("%s: %s", sym, err)
            failures.append(sym)
            continue

        ok += 1
        total_contracts += len(rows)
        logger.info(
            "%-6s spot=%-9.2f stored=%-5d board=%-6d iv30=%s hv=%s vol(c/p)=%d/%d bars_current=%d",
            sym, iv_row["spot"], len(rows), iv_row["contracts_observed"],
            f"{iv_row['atm_iv_30d']:.4f}" if iv_row["atm_iv_30d"] else "-",
            f"{iv_row['hv_ewma']:.4f}" if iv_row["hv_ewma"] else "-",
            iv_row["call_volume"], iv_row["put_volume"], iv_row["bars_current"],
        )
        # Group the OI observations by the session they describe (normally D-1).
        for occ, oi_date, oi in oi_obs:
            oi_by_date.setdefault(oi_date, []).append((occ, oi_date, oi))
        if oi_obs:
            stamp = oi_obs[0][1]
            oi_totals_by_date.setdefault(stamp, {})[sym] = board_oi

        if args.dry_run:
            continue
        if args.preclose:
            write_iv_preclose([iv_row])
        else:
            write_chain_rows(rows)
            write_iv_daily([iv_row])

    if not args.dry_run and not args.preclose:
        for oi_date, obs in oi_by_date.items():
            if oi_date == session:
                continue  # same-session OI needs no backfill
            total_oi += backfill_open_interest(obs)
            backfill_iv_daily_oi(oi_date, oi_totals_by_date.get(oi_date, {}))
        finish_run(
            session, attempted=len(symbols), ok=ok, contracts=total_contracts,
            oi_backfilled=total_oi, failures=failures,
        )

    logger.info(
        "Session %s%s: %d/%d symbols, %d contract rows, %d OI backfilled%s",
        session, " pre-close" if args.preclose else "", ok, len(symbols), total_contracts,
        total_oi, " (dry run — nothing written)" if args.dry_run else "",
    )
    if failures:
        logger.warning("Failed: %s", ", ".join(sorted(failures)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
