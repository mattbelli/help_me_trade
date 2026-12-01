"""Momentum universe bar refresh and production target-set ranking."""

from __future__ import annotations

import asyncio
import logging
from collections import Counter
from datetime import UTC, datetime
from decimal import ROUND_FLOOR, Decimal
from pathlib import Path
from typing import Any

from brokers.errors import BrokerError
from brokers.factory import get_market_data_provider
from config.settings import is_entries_halted, trading_config
from db.accounts import get_account
from db.base import DEFAULT_DB_PATH, now_iso
from db.managed_positions import close_position, list_open_positions
from db.momentum_bars import load_daily_bars, upsert_daily_bars
from db.momentum_rebalance import complete_run, get_run, start_run
from db.order_executions import recent_open_buy_exists, recent_open_sell_exists
from db.sqlite import get_latest_snapshot
from db.strategies import update_strategy
from research.momentum_reference import compute_target_set, load_sector_map
from signals.notify import notify
from signals.strategy_universe import resolve_universe_spec
from trading.execution_service import ExecutionService
from trading.market_hours import _ET, is_market_open
from trading.models import OrderIntent, RiskRejectedError
from trading.proposal_intake import _AUTO_ENTRY_DEDUP_SECONDS

logger = logging.getLogger(__name__)

# CALENDAR days to fetch. compute_target_set needs MOM_LONG(252)+MOM_SKIP(21)=273 TRADING
# days of history at the rank date; 273 trading days ≈ 396 calendar days, so 480 gives a
# comfortable margin (~331 trading days). (Schwab's `days` param is a calendar lookback.)
DEFAULT_REFRESH_DAYS = 480
_REBALANCE_PACE_SECONDS = 0.3
# A healthy top-quintile is ~95-100 names. If the target collapses to far fewer (stale/partial
# bar data), the diff would spuriously SELL most of the book — abort the rebalance instead.
MINIMUM_MOMENTUM_TARGET = 50
# A rebalance normally completes in well under a minute. If a run stays 'executing' far longer,
# some leg is persistently rejecting (e.g. buying-power exhaustion) and rejected orders bypass
# the 900s dedup — so without a bound it retries that leg every scan forever. Give up after this.
MAX_REBALANCE_AGE_SECONDS = 1800  # 30 min
# A snapshot older than this cannot prove a symbol is ABSENT from the account — a
# poll gap would read every holding as gone and mass-sell the book. Older than this,
# fall back to the managed rows (the pre-snapshot behavior).
_SNAPSHOT_MAX_AGE_SECONDS = 300
# Never reconcile a managed row against a snapshot taken before the row existed:
# a fill's managed row can reach the ledger a poll cycle before the position does.
_MANAGED_ROW_RECONCILE_GRACE_SECONDS = 600


def _rebalance_run_age(run: dict[str, Any]) -> float:
    created = run.get("created_at")
    if not created:
        return 0.0
    try:
        return (datetime.now(UTC) - datetime.fromisoformat(str(created))).total_seconds()
    except (ValueError, TypeError):
        return 0.0


def _bar_date(time_str: str) -> str:
    return str(time_str).strip()[:10]


def _default_as_of(
    bars: dict[str, tuple[list[str], list[float], list[float]]],
) -> str | None:
    if "SPY" in bars and bars["SPY"][0]:
        return bars["SPY"][0][-1]

    latest_dates = [dates[-1] for dates, _closes, _opens in bars.values() if dates]
    if not latest_dates:
        return None
    return Counter(latest_dates).most_common(1)[0][0]


async def refresh_universe_bars(
    *,
    days: int = DEFAULT_REFRESH_DAYS,
    db_path: Path = DEFAULT_DB_PATH,
) -> int:
    """Backfill/refresh daily bars for the S&P 500 momentum universe."""
    symbols = resolve_universe_spec("sp500")
    if not symbols:
        return 0

    logger.info(
        "Momentum bars refresh: fetching %d symbols (%d calendar days)",
        len(symbols),
        days,
    )

    try:
        provider = get_market_data_provider()
    except BrokerError as exc:
        logger.warning("Momentum bars refresh skipped — provider unavailable: %s", exc)
        return 0

    try:
        bars_by_symbol = await provider.aget_stock_bars_batch(
            symbols,
            timeframe="1Day",
            days=days,
        )
    except BrokerError:
        logger.exception("Momentum bars batch fetch failed")
        return 0
    except Exception:
        logger.exception("Momentum bars batch fetch failed")
        return 0

    rows: list[tuple[str, str, float, float]] = []
    missing: list[str] = []
    for sym in symbols:
        sym_bars = bars_by_symbol.get(sym)
        if not sym_bars:
            missing.append(sym)
            continue
        for bar in sym_bars:
            rows.append((sym, _bar_date(bar.time), float(bar.open), float(bar.close)))

    if missing:
        # "absent", not "no data". The adapter chunks and is fail-soft per chunk,
        # so a symbol lands here for two completely different reasons: it has no
        # listing in the window, or its whole chunk failed. Calling both "no data"
        # is what let a 97-symbol pagination truncation read as 97 delistings on
        # 2026-08-11 — the symbols were fine, the request was not. The adapter
        # logs "batch bars chunk failed" when it is the second kind; that line is
        # the one to grep, and a run with BOTH lines has lost real data.
        logger.warning(
            "Momentum bars refresh: %d/%d symbols absent from the response — "
            "no listing in the window, OR their chunk failed (grep 'chunk failed' "
            "above to tell which) (sample: %s)",
            len(missing),
            len(symbols),
            ", ".join(missing[:5]),
        )

    if not rows:
        logger.info("Momentum bars refresh: no rows to upsert")
        return 0

    written = await asyncio.to_thread(upsert_daily_bars, rows, db_path=db_path)
    logger.info(
        "Momentum bars refresh: upserted %d rows across %d symbols",
        written,
        len(bars_by_symbol),
    )
    return written


def production_target_set(
    *,
    as_of: str | None = None,
    db_path: Path = DEFAULT_DB_PATH,
) -> list[dict]:
    """Compute the live residual-momentum top-quintile target set."""
    sector_map = load_sector_map()
    universe = resolve_universe_spec("sp500")
    bars = load_daily_bars(universe, db_path=db_path)

    rank_date = as_of
    if not rank_date:
        rank_date = _default_as_of(bars)
    if not rank_date:
        return []

    # Min-real-history is enforced upstream: compute_target_set requires a 252-bar lookback
    # index, so any symbol with <252 real bars at rank_date is skipped (no padding in prod
    # bars). The remaining safety screen is the extreme-residual guard below.
    target = compute_target_set(bars, sector_map, rank_date)
    return _apply_extreme_residual_gate(target)


# Calibrated on 15yr Norgate (180 month-ends, 16,190 selections): legit residuals top out at
# +10.83 (CVNA's real 25x recovery), p99.9 = +5.0. Hard-drop > +12 passes every legit selection
# ever observed and catches data artifacts (e.g. SNDK's +32 spin-off glitch); soft-flag > +8.
RESIDUAL_HARD_DROP = 12.0
RESIDUAL_SOFT_FLAG = 8.0


def _apply_extreme_residual_gate(target: list[dict]) -> list[dict]:
    """Drop implausible-residual names (data artifacts) before they can be bought.

    Momentum auto-BUYS the top quintile, and "huge 12-month return" is exactly what a
    price-history glitch (spin-off / split / incomplete listing) produces — so a bad bar
    doesn't just add noise, it gets selected. Hard-drop > +12; soft-flag (keep + log) > +8.
    """
    screened: list[dict] = []
    for row in target:
        r = float(row.get("residual_momentum", 0.0))
        if r > RESIDUAL_HARD_DROP:
            logger.warning(
                "Momentum sanity gate: HARD-DROP %s — residual %.2f > %.1f (data artifact?)",
                row.get("symbol"),
                r,
                RESIDUAL_HARD_DROP,
            )
            continue
        if r > RESIDUAL_SOFT_FLAG:
            logger.warning(
                "Momentum sanity gate: SOFT-FLAG %s — residual %.2f > %.1f (review)",
                row.get("symbol"),
                r,
                RESIDUAL_SOFT_FLAG,
            )
        screened.append(row)
    return screened


def _current_rebalance_month() -> str:
    return datetime.now(_ET).strftime("%Y-%m")


def _latest_close(symbol: str, *, db_path: Path) -> Decimal | None:
    bars = load_daily_bars([symbol], db_path=db_path)
    sym = symbol.strip().upper()
    if sym not in bars:
        return None
    _dates, closes, _opens = bars[sym]
    if not closes:
        return None
    return Decimal(str(closes[-1]))


def _account_snapshot(
    account_id: str | None,
    *,
    db_path: Path,
) -> dict[str, Any] | None:
    """Newest snapshot for the strategy's bound account (never another account's)."""
    if not account_id:
        return None
    account = get_account(str(account_id), db_path=db_path)
    if account is None:
        return None
    broker = str(account["broker"]).strip().lower()
    return get_latest_snapshot(broker, account_id=str(account_id), db_path=db_path)


def _snapshot_is_fresh(snapshot: dict[str, Any] | None) -> bool:
    if not snapshot:
        return False
    captured = snapshot.get("captured_at")
    if not captured:
        return False
    try:
        age = (datetime.now(UTC) - datetime.fromisoformat(str(captured))).total_seconds()
    except (ValueError, TypeError):
        return False
    return age <= _SNAPSHOT_MAX_AGE_SECONDS


def _snapshot_trusts_absence(snapshot: dict[str, Any] | None) -> bool:
    """Can this snapshot prove a symbol is GONE from the account?

    A fresh positions list may. An EMPTY list is trusted only when the account
    reports itself all-cash (portfolio ≈ cash) — a legitimately liquidated
    account. An empty list with non-cash portfolio value is a broken/partial
    response; treating it as truth would close every managed row and re-buy the
    whole book. Absence is never trusted from a stale snapshot.
    """
    if not _snapshot_is_fresh(snapshot):
        return False
    if snapshot.get("positions"):
        return True
    account = snapshot.get("account") or {}
    try:
        portfolio = Decimal(str(account.get("portfolio_value") or 0))
        cash = Decimal(str(account.get("cash") or 0))
    except Exception:
        return False
    return portfolio > 0 and cash >= portfolio


def _snapshot_holdings(snapshot: dict[str, Any] | None) -> dict[str, Decimal]:
    holdings: dict[str, Decimal] = {}
    if not snapshot:
        return holdings
    for pos in snapshot.get("positions") or []:
        if str(pos.get("side", "")).lower() != "long":
            continue
        sym = str(pos.get("symbol", "")).strip().upper()
        if not sym:
            continue
        try:
            qty = Decimal(str(pos.get("qty", 0)))
        except Exception:
            continue
        if qty > 0:
            holdings[sym] = qty
    return holdings


def _held_qty_map(
    strategy_id: str,
    account_id: str | None,
    *,
    db_path: Path,
) -> dict[str, Decimal]:
    """Quantity held per symbol for this strategy.

    With a FRESH broker snapshot, the broker is authoritative: a managed row whose
    symbol is absent from the snapshot is a phantom (delisted / acquired position)
    and must NOT be sold. That stale-row fallback is exactly what kept EA and WBD
    sell orders retrying every scan after those assets went inactive. When the
    snapshot is missing or stale we keep the old advisory-row fallback, because
    absence in a stale snapshot proves nothing.
    """
    snapshot = _account_snapshot(account_id, db_path=db_path)
    broker_truth = _snapshot_trusts_absence(snapshot)
    snapshot_qty = _snapshot_holdings(snapshot)

    held: dict[str, Decimal] = {}
    for row in list_open_positions(db_path=db_path):
        if row["strategy_id"] != strategy_id:
            continue
        sym = str(row["symbol"]).strip().upper()
        if broker_truth:
            qty = snapshot_qty.get(sym)
            if not qty or qty <= 0:
                continue
        elif sym in snapshot_qty and snapshot_qty[sym] > 0:
            qty = snapshot_qty[sym]
        elif row.get("qty"):
            qty = Decimal(str(row["qty"]))
        else:
            continue
        if qty > 0:
            held[sym] = qty
    return held


def _reconcile_absent_positions(
    strategy_id: str,
    account_id: str,
    *,
    db_path: Path,
) -> int:
    """Close managed rows the broker says we do not hold.

    A delisting/acquisition removes the broker position without a sell fill, so the
    managed row would otherwise stay open forever and be planned as a sell every
    rebalance. Only a FRESH snapshot may prove absence, and never for a row younger
    than the snapshot grace (its fill may not have hit the last poll yet).
    """
    snapshot = _account_snapshot(account_id, db_path=db_path)
    if not _snapshot_trusts_absence(snapshot):
        return 0
    snapshot_qty = _snapshot_holdings(snapshot)
    now = datetime.now(UTC)
    closed = 0
    for row in list_open_positions(account_id=str(account_id), db_path=db_path):
        if row["strategy_id"] != strategy_id:
            continue
        sym = str(row["symbol"]).strip().upper()
        if sym in snapshot_qty:
            continue
        try:
            row_age = (
                now - datetime.fromisoformat(str(row.get("created_at")))
            ).total_seconds()
        except (ValueError, TypeError):
            continue  # unparsable timestamp — never close on that uncertainty
        if row_age < _MANAGED_ROW_RECONCILE_GRACE_SECONDS:
            continue
        close_position(
            str(row["id"]),
            reason="broker_position_missing",
            db_path=db_path,
        )
        closed += 1
        logger.warning(
            "Momentum rebalance: closed managed row %s %s — absent from broker "
            "snapshot at %s (delisted / acquired position)",
            row["id"],
            sym,
            snapshot.get("captured_at"),
        )
    return closed


def _compute_rebalance_plan(
    strategy: dict[str, Any],
    *,
    db_path: Path,
) -> dict[str, list[dict[str, str]]] | None:
    sid = strategy["id"]
    target_rows = production_target_set(db_path=db_path)
    if not target_rows or len(target_rows) < MINIMUM_MOMENTUM_TARGET:
        return None

    residual = {
        str(d["symbol"]).strip().upper(): float(d.get("residual_momentum", 0.0))
        for d in target_rows
    }
    target_syms = set(residual)
    held = _held_qty_map(sid, strategy.get("account_id"), db_path=db_path)

    sell_syms = sorted(s for s in held if s not in target_syms)
    # Highest-conviction first, so a tight max_deployed_usd cap drops the LOWEST-residual
    # names — not late-alphabet ones (which a plain sorted() would).
    buy_syms = sorted(
        (s for s in target_syms if s not in held),
        key=lambda s: residual.get(s, 0.0),
        reverse=True,
    )

    notional = Decimal(str(strategy.get("notional_usd") or 0))
    if notional <= 0 or not target_syms:
        return {"buys": [], "sells": []}

    per_name = notional / Decimal(len(target_syms))
    max_deployed_raw = strategy.get("max_deployed_usd")
    max_deployed = (
        Decimal(str(max_deployed_raw))
        if max_deployed_raw is not None
        else None
    )

    sells: list[dict[str, str]] = []
    for sym in sell_syms:
        # Sell the ENTIRE held position (fractional included) to fully exit a dropout —
        # flooring to whole shares would strand the fractional remainder forever.
        qty = held[sym]
        if qty > 0:
            sells.append({"symbol": sym, "qty": str(qty)})

    buys: list[dict[str, str]] = []
    deployed = Decimal(0)
    for i, sym in enumerate(buy_syms):
        price = _latest_close(sym, db_path=db_path)
        if price is None or price <= 0:
            logger.warning(
                "Momentum rebalance: skip buy %s — no bar price", sym
            )
            continue
        # Dollar-weighted FRACTIONAL shares (matches the dollar-weighted backtest):
        # deploy the full per-name budget instead of flooring to whole shares, which
        # left ~24% in cash and dropped every name priced above per_name (NVDA/META/…).
        # ROUND_FLOOR keeps us at or under budget (never over-deploy / over-spend BP).
        qty = (per_name / price).quantize(Decimal("0.000001"), rounding=ROUND_FLOOR)
        if qty <= 0:
            continue
        cost = qty * price
        if max_deployed is not None and deployed + cost > max_deployed:
            logger.warning(
                "Momentum rebalance: max_deployed_usd cap reached (~$%s) — dropping %d "
                "lower-conviction names: %s",
                deployed,
                len(buy_syms) - i,
                buy_syms[i:][:10],
            )
            break
        buys.append({"symbol": sym, "qty": str(qty)})
        deployed += cost

    return {"buys": buys, "sells": sells}


def _open_position_id(
    *,
    account_id: str,
    symbol: str,
    strategy_id: str,
    db_path: Path,
) -> str | None:
    sym = symbol.strip().upper()
    for row in list_open_positions(account_id=account_id, db_path=db_path):
        if row["strategy_id"] == strategy_id and str(row["symbol"]).upper() == sym:
            return str(row["id"])
    return None


def _is_not_fractionable(exc: Exception) -> bool:
    """Alpaca rejects a fractional qty on a non-fractionable name (40310000)."""
    return "not fractionable" in str(exc).lower()


async def _submit_buy(
    *,
    sid: str,
    account_id: str,
    broker_name: str,
    symbol: str,
    qty: Decimal,
    db_path: Path,
) -> None:
    intent = OrderIntent(
        proposal_id=f"auto_entry|{sid}|{now_iso()}",
        session_id=None,
        symbol=symbol,
        side="buy",
        qty=qty,
        order_type="market",
        limit_price=None,
        broker=broker_name,
        asset_class="us_equity",
        account_id=account_id,
        rebalance=True,
    )
    await ExecutionService.submit(intent, db_path=db_path)


async def execute_rebalance(
    strategy: dict[str, Any],
    *,
    db_path: Path = DEFAULT_DB_PATH,
) -> dict[str, Any]:
    """Execute a monthly momentum portfolio rebalance (paper-fenced upstream).

    ★ PRECONDITION — bind this strategy to a DEDICATED account. "Held" for buy-suppression is
    sourced from this strategy's managed_positions, so a broker long that exists WITHOUT a
    managed row (shared account with another strategy, or a fill whose ledger row failed to
    create) would be re-bought. Acceptable on a dedicated paper account; a LIVE unlock must add
    an explicit account-dedicated guard first.
    """
    sid = strategy["id"]
    month = _current_rebalance_month()
    account_id = strategy.get("account_id")
    if not account_id:
        logger.warning("Momentum rebalance skipped for %s — no bound account", sid)
        return {"status": "no_account", "month": month}

    account = get_account(str(account_id), db_path=db_path)
    if account is None:
        logger.warning("Momentum rebalance skipped for %s — account missing", sid)
        return {"status": "no_account", "month": month}

    broker_name = str(account["broker"]).strip().lower()

    # Stale managed rows (delisted/acquired positions) would otherwise be planned
    # as sells and rejected forever. Reconcile against the broker before any plan
    # or resume so the diff sees real holdings only.
    reconciled = _reconcile_absent_positions(sid, str(account_id), db_path=db_path)

    existing_run = get_run(sid, month, db_path=db_path)
    if existing_run is not None and existing_run.get("status") == "complete":
        # The run table is authoritative: a 'complete' run means this month is done even if
        # last_rebalanced_month never stamped (crash between complete_run and update_strategy).
        return {"status": "already_rebalanced", "month": month}
    last_month = strategy.get("last_rebalanced_month")
    if last_month == month and (
        existing_run is None or existing_run.get("status") != "executing"
    ):
        return {"status": "already_rebalanced", "month": month}

    # Only rebalance during the regular session. The month ticks at MIDNIGHT ET, so the first
    # scan of a new month is after-hours — firing then means no live quotes (RiskEngine rejects
    # every order, the run gets stuck) and partial fills based on whichever names happen to be
    # cached in the hub. Defer to the first regular-session scan, when the whole universe prices.
    if not is_market_open():
        return {"status": "market_closed", "month": month}

    # HALT pauses the rebalance ENTIRELY — sells and buys alike. A rebalance is
    # not a protective exit: letting its sell legs flow while RiskEngine blocks
    # the buy legs would sell winners to raise cash for buys that never happen
    # (a lopsided book). Placed before any run state is created or resumed, so
    # zero legs dispatch; the month is never stamped and the run defers to a
    # later scan (same shape as market_closed). Protective exits keep flowing
    # through the exit engine — this guard is rebalance-only.
    if is_entries_halted():
        logger.warning(
            "Momentum rebalance deferred for %s month=%s — entries halted", sid, month
        )
        return {"status": "entries_halted", "month": month}

    if existing_run is not None and existing_run.get("status") == "executing":
        plan = existing_run.get("plan") or {}
        # Bound the retry of a stuck run: persistent rejects keep it 'executing', and rejected
        # orders bypass the 900s dedup — so without this it retries the stuck leg every scan
        # forever. Give up after MAX_REBALANCE_AGE: stamp the month, alert, move on.
        if _rebalance_run_age(existing_run) > MAX_REBALANCE_AGE_SECONDS:
            complete_run(sid, month, db_path=db_path)
            update_strategy(sid, last_rebalanced_month=month, db_path=db_path)
            logger.error(
                "Momentum rebalance %s month=%s ABANDONED after >%ds stuck — unfinished plan "
                "(%d sells, %d buys); persistent rejects? Next month recomputes fresh.",
                sid,
                month,
                MAX_REBALANCE_AGE_SECONDS,
                len(plan.get("sells") or []),
                len(plan.get("buys") or []),
            )
            await notify(
                kind="rebalance",
                title=f"Momentum rebalance abandoned: {sid} {month}",
                body=(
                    f"{sid} {month}: orders kept failing — rebalance abandoned, "
                    "retries next month."
                ),
                severity="warning",
                strategy_id=sid,
                group_key=f"rebalance:{sid}:{month}",
                data={"strategy_id": sid, "month": month, "status": "abandoned"},
                db_path=db_path,
            )
            return {"status": "abandoned", "month": month}
        logger.info(
            "Momentum rebalance RESUME for %s month=%s — %d sells, %d buys",
            sid,
            month,
            len(plan.get("sells") or []),
            len(plan.get("buys") or []),
        )
    else:
        plan = _compute_rebalance_plan(strategy, db_path=db_path)
        if plan is None:
            logger.warning(
                "Momentum rebalance skipped for %s — empty target set (no bars yet?)",
                sid,
            )
            return {"status": "no_target", "month": month}
        start_run(sid, month, plan, db_path=db_path)

    target_rows = production_target_set(db_path=db_path)
    target_syms = {
        str(d["symbol"]).strip().upper() for d in target_rows
    } if target_rows else set()

    # Idempotent-by-STATE: drop legs already reflected in current holdings so a partial run
    # that resumes after the 900s dedup window can't re-fire completed orders (sells of names
    # no longer held; buys of names already held). The recent_open_* guards below still cover
    # the brief submit→fill-reconcile gap within a single run.
    current_held = _held_qty_map(sid, account_id, db_path=db_path)
    sells = [
        s for s in (plan.get("sells") or [])
        if str(s["symbol"]).strip().upper() in current_held
    ]
    buys = [
        b for b in (plan.get("buys") or [])
        if str(b["symbol"]).strip().upper() not in current_held
    ]
    nb = 0
    ns = 0
    failed = 0
    deployed = Decimal(0)
    run_total = Decimal(0)
    max_run_notional = Decimal(str(trading_config()["max_rebalance_run_notional_usd"]))
    skipped_no_price = 0
    skipped_not_fractionable = 0
    skipped_cap = 0

    for leg in sells:
        symbol = str(leg["symbol"]).strip().upper()
        qty = Decimal(str(leg["qty"]))
        if recent_open_sell_exists(
            symbol,
            account_id=str(account_id),
            within_seconds=_AUTO_ENTRY_DEDUP_SECONDS,
            db_path=db_path,
        ):
            continue
        intent = OrderIntent(
            proposal_id=f"rebalance_sell|{sid}|{now_iso()}",
            session_id=None,
            symbol=symbol,
            side="sell",
            qty=qty,
            order_type="market",
            limit_price=None,
            broker=broker_name,
            asset_class="us_equity",
            account_id=str(account_id),
            rebalance=True,
        )
        try:
            await ExecutionService.submit(intent, db_path=db_path)
            # Paper simplification: close the managed row on submit (paper market orders fill
            # instantly + the exit engine skips portfolio rows, so the rebalance is the sole
            # closer). For live / non-trivial order types this should move to fill-confirmation
            # so an unfilled sell can't orphan a still-held position. (Feature is paper-fenced.)
            position_id = _open_position_id(
                account_id=str(account_id),
                symbol=symbol,
                strategy_id=sid,
                db_path=db_path,
            )
            if position_id is not None:
                close_position(
                    position_id,
                    reason="rebalance_dropout",
                    db_path=db_path,
                )
            ns += 1
        except RiskRejectedError as exc:
            logger.warning(
                "Momentum rebalance sell rejected for %s: %s", symbol, exc
            )
            failed += 1
        except Exception:
            logger.exception(
                "Momentum rebalance sell failed for %s", symbol
            )
            failed += 1
        await asyncio.sleep(_REBALANCE_PACE_SECONDS)

    for leg_idx, leg in enumerate(buys):
        symbol = str(leg["symbol"]).strip().upper()
        qty = Decimal(str(leg["qty"]))
        price = _latest_close(symbol, db_path=db_path)
        if price is None:
            skipped_no_price += 1
            logger.warning(
                "Momentum rebalance buy skipped for %s — no price (leg not submitted)",
                symbol,
            )
            continue
        leg_notional = qty * price
        if run_total + leg_notional > max_run_notional:
            skipped_cap = len(buys) - leg_idx
            logger.warning(
                "Momentum rebalance run notional cap hit at %s — stopping (%s legs skipped)",
                symbol,
                skipped_cap,
            )
            try:
                await notify(
                    kind="risk_block",
                    title="Rebalance run notional cap reached",
                    body=(
                        f"Stopped after {nb} buys; {skipped_cap} leg(s) skipped "
                        f"(cap {max_run_notional} USD)"
                    ),
                    severity="critical",
                    account_id=str(account_id),
                    strategy_id=sid,
                    push=True,
                    db_path=db_path,
                )
            except Exception:
                logger.exception("rebalance run cap notify failed")
            break
        if recent_open_buy_exists(
            symbol,
            account_id=str(account_id),
            within_seconds=_AUTO_ENTRY_DEDUP_SECONDS,
            db_path=db_path,
        ):
            continue
        try:
            await _submit_buy(
                sid=sid,
                account_id=str(account_id),
                broker_name=broker_name,
                symbol=symbol,
                qty=qty,
                db_path=db_path,
            )
            deployed += qty * price
            run_total += leg_notional
            nb += 1
        except RiskRejectedError as exc:
            whole_qty = qty.to_integral_value(rounding=ROUND_FLOOR)
            if not _is_not_fractionable(exc) or whole_qty >= qty:
                logger.warning(
                    "Momentum rebalance buy rejected for %s: %s", symbol, exc
                )
                failed += 1
            elif whole_qty <= 0:
                # Not fractionable and the per-name budget buys less than one
                # share — no executable order exists, so skip the leg (never let
                # it hold the whole run 'executing' until the abandon timeout).
                skipped_not_fractionable += 1
                logger.warning(
                    "Momentum rebalance buy skipped for %s — not fractionable and "
                    "the per-name budget buys less than one whole share",
                    symbol,
                )
            else:
                logger.info(
                    "Momentum rebalance buy %s retried at %s whole shares "
                    "(asset is not fractionable; planned %s)",
                    symbol,
                    whole_qty,
                    qty,
                )
                try:
                    await _submit_buy(
                        sid=sid,
                        account_id=str(account_id),
                        broker_name=broker_name,
                        symbol=symbol,
                        qty=whole_qty,
                        db_path=db_path,
                    )
                    deployed += whole_qty * price
                    run_total += whole_qty * price
                    nb += 1
                except RiskRejectedError as retry_exc:
                    logger.warning(
                        "Momentum rebalance buy rejected for %s at whole shares: %s",
                        symbol,
                        retry_exc,
                    )
                    failed += 1
                except Exception:
                    logger.exception(
                        "Momentum rebalance buy failed for %s at whole shares", symbol
                    )
                    failed += 1
        except Exception:
            logger.exception(
                "Momentum rebalance buy failed for %s", symbol
            )
            failed += 1
        await asyncio.sleep(_REBALANCE_PACE_SECONDS)

    if failed:
        return {
            "status": "partial",
            "month": month,
            "bought": nb,
            "sold": ns,
            "failed": failed,
            "reconciled": reconciled,
        }

    complete_run(sid, month, db_path=db_path)
    update_strategy(
        sid,
        last_rebalanced_month=month,
        db_path=db_path,
    )

    nh = len(target_syms)
    mode = trading_config()["execution_mode"]
    skip_notes = []
    if skipped_no_price:
        skip_notes.append(f"{skipped_no_price} leg(s) skipped (no price)")
    if skipped_not_fractionable:
        skip_notes.append(
            f"{skipped_not_fractionable} leg(s) skipped (not fractionable, "
            "under one share)"
        )
    if skipped_cap:
        skip_notes.append(f"{skipped_cap} leg(s) skipped (run notional cap)")
    skipped_note = "".join(f", {note}" for note in skip_notes)
    reconciled_note = (
        f", {reconciled} stale row(s) reconciled" if reconciled else ""
    )
    await notify(
        kind="rebalance",
        title=f"Momentum rebalance complete: {sid} {month}",
        body=(
            f"Bought {nb}, sold {ns}, holding {nh}{skipped_note}"
            f"{reconciled_note} · ~${float(deployed):,.0f} [{mode}]"
        ),
        severity="success",
        strategy_id=sid,
        group_key=f"rebalance:{sid}:{month}",
        data={
            "strategy_id": sid,
            "month": month,
            "bought": nb,
            "sold": ns,
            "held": nh,
            "deployed_usd": float(deployed),
            "execution_mode": mode,
            "reconciled": reconciled,
        },
        db_path=db_path,
    )
    return {
        "status": "rebalanced",
        "month": month,
        "bought": nb,
        "sold": ns,
        "held": nh,
        "reconciled": reconciled,
    }
