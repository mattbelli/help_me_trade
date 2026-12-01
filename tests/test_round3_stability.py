"""Round 3 regression tests — SQLite stability, event-loop offloads, and execution/risk chokepoints."""

from __future__ import annotations

import asyncio
import sqlite3
import threading
import time
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
from fastapi.testclient import TestClient

from brokers.alpaca import (
    AlpacaAdapter,
    AlpacaAmbiguousError,
    AlpacaConflictError,
    AlpacaError,
)
from brokers.alpaca_tier import clear_alpaca_tier_cache
from brokers.base import Account, Order, PlaceOrderResponse, Position
from brokers.errors import BrokerError
from brokers.factory import clear_broker_cache, get_broker_for_account
from brokers.market_stream import AlpacaMarketStreamHub, QuoteState
from config import settings as settings_mod
from db import ai_tables
from db import base as db_base
from db import order_executions as order_executions_mod
from db import sqlite as sqlite_mod
from trading.execution_service import ExecutionService
from trading.exit_engine import _exit_in_flight
from trading.fill_tracker import (
    reconcile_open_executions,
    reconcile_pending_executions,
)
from trading.models import OrderIntent, RiskRejectedError
from trading.risk_engine import RiskEngine, _live_market_price

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _intent(**overrides) -> OrderIntent:
    base = dict(
        proposal_id="round3_test",
        session_id=None,
        symbol="AAPL",
        side="buy",
        qty=Decimal("10"),
        order_type="market",
        limit_price=None,
        broker="alpaca",
    )
    base.update(overrides)
    return OrderIntent(**base)


def _option_intent(**overrides) -> OrderIntent:
    exp = (datetime.now(UTC).date() + timedelta(days=30)).strftime("%y%m%d")
    occ = f"AAPL{exp}C00200000"
    base = dict(
        proposal_id="round3_opt",
        session_id=None,
        symbol="AAPL",
        side="buy",
        qty=Decimal("2"),
        order_type="limit",
        limit_price=Decimal("3.50"),
        broker="alpaca",
        asset_class="us_option",
        occ_symbol=occ,
        multiplier=100,
    )
    base.update(overrides)
    return OrderIntent(**base)


def _paper_stub(*, paper: bool = True) -> AlpacaAdapter:
    stub = object.__new__(AlpacaAdapter)
    stub._base_url = (
        "https://paper-api.alpaca.markets" if paper else "https://api.alpaca.markets"
    )
    stub.symbol_exists = lambda _symbol: True  # type: ignore[method-assign]
    stub.option_contract_exists = lambda _occ: True  # type: ignore[method-assign]
    stub.aplace_order = AsyncMock(  # type: ignore[method-assign]
        return_value=PlaceOrderResponse(
            broker_order_id="broker-ord-r3",
            status="accepted",
            raw={"id": "broker-ord-r3"},
        )
    )
    return stub


def _save_snapshot(
    db_path: Path,
    *,
    positions: list[Position] | None = None,
    open_orders: list[Order] | None = None,
    buying_power: float = 100_000.0,
    portfolio_value: float = 100_000.0,
    account_id: str | None = None,
) -> None:
    account = Account(
        id="acc1",
        status="ACTIVE",
        cash=50_000.0,
        buying_power=buying_power,
        portfolio_value=portfolio_value,
    )
    pos = (
        positions
        if positions is not None
        else [
            Position(
                symbol="AAPL",
                qty=10.0,
                side="long",
                market_value=1_500.0,
                unrealized_pl=50.0,
                avg_entry_price=145.0,
                current_price=150.0,
            )
        ]
    )
    sqlite_mod.save_snapshot(
        account,
        pos,
        open_orders or [],
        broker="alpaca",
        account_id=account_id,
        db_path=db_path,
    )


def _patch_risk_env(
    monkeypatch: pytest.MonkeyPatch,
    db_path: Path,
    *,
    stub: AlpacaAdapter | None = None,
    positions: list[Position] | None = None,
    open_orders: list[Order] | None = None,
    quote_price: float = 150.0,
    **cfg_overrides,
) -> AlpacaAdapter:
    from db import risk_breaker as risk_breaker_mod

    monkeypatch.setattr(db_base, "DEFAULT_DB_PATH", db_path)
    monkeypatch.setattr(sqlite_mod, "DEFAULT_DB_PATH", db_path)
    monkeypatch.setattr(order_executions_mod, "DEFAULT_DB_PATH", db_path)
    monkeypatch.setattr(risk_breaker_mod, "DEFAULT_DB_PATH", db_path)
    _save_snapshot(db_path, positions=positions, open_orders=open_orders)

    adapter = stub or _paper_stub()
    monkeypatch.setattr("trading.risk_engine.get_broker", lambda _n: adapter)
    monkeypatch.setattr("trading.execution_service.get_broker", lambda _n: adapter)
    monkeypatch.setattr(
        "trading.risk_engine.market_hub.quote_snapshot",
        lambda _symbols: {"AAPL": {"price": quote_price}, "MSFT": {"price": 400.0}},
    )
    monkeypatch.setattr("trading.risk_engine.is_kill_switch_active", lambda: False)
    monkeypatch.setattr(
        "trading.execution_service.is_kill_switch_active", lambda: False
    )
    cfg = {**settings_mod.DEFAULT_SETTINGS["trading"], **cfg_overrides}
    monkeypatch.setattr("trading.risk_engine.trading_config", lambda: cfg)
    monkeypatch.setattr("trading.execution_service.trading_config", lambda: cfg)
    monkeypatch.setattr(
        "trading.risk_engine.notify", AsyncMock(return_value={})
    )
    monkeypatch.setattr(
        "trading.execution_service.notify", AsyncMock(return_value={})
    )
    return adapter


# ---------------------------------------------------------------------------
# Part 1 — SQLite Core Stability
# ---------------------------------------------------------------------------


def test_db_base_closes_connection_on_context_exit_and_sets_pragmas(
    tmp_path: Path,
) -> None:
    db = tmp_path / "pragmas.db"
    assert db_base.BUSY_TIMEOUT_MS == 30000

    with db_base.connect(db) as conn:
        busy = conn.execute("PRAGMA busy_timeout").fetchone()[0]
        sync = conn.execute("PRAGMA synchronous").fetchone()[0]
        mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
        conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)")
        conn.execute("INSERT INTO t VALUES (1)")
    assert busy == 30000
    assert sync == 1  # NORMAL
    assert str(mode).lower() == "wal"

    # Connection must be closed upon leaving the `with` block.
    with pytest.raises(sqlite3.ProgrammingError, match="closed"):
        conn.execute("SELECT 1")

    # Closing again is idempotent (safe for callers with explicit finally: conn.close()).
    conn.close()

    # Transaction committed before close.
    with db_base.connect(db) as verify_conn:
        assert verify_conn.execute("SELECT COUNT(*) FROM t").fetchone()[0] == 1


def test_db_base_reentrant_nested_context_closes_only_on_outermost_exit(
    tmp_path: Path,
) -> None:
    """Nested `with connect(db) as conn: with conn:` (e.g. db/trades.py) must
    stay open until the outermost `with` block exits, then close cleanly."""
    db = tmp_path / "nested.db"
    with db_base.connect(db) as conn:
        conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)")
        with conn:
            conn.execute("INSERT INTO t VALUES (1)")
        # Still open inside outer `with` block after inner `with conn:` commits.
        assert conn.execute("SELECT COUNT(*) FROM t").fetchone()[0] == 1
        # Inner rollback caught inside outer block must also leave outer healthy.
        try:
            with conn:
                conn.execute("INSERT INTO t VALUES (2)")
                raise ValueError("abort inner")
        except ValueError:
            pass
        assert conn.execute("SELECT COUNT(*) FROM t").fetchone()[0] == 1

    # Closed once the outermost `with` block exits.
    with pytest.raises(sqlite3.ProgrammingError, match="closed"):
        conn.execute("SELECT 1")

    with db_base.connect(db) as verify_conn:
        assert verify_conn.execute("SELECT COUNT(*) FROM t").fetchone()[0] == 1


def test_db_base_closes_connection_on_exception_and_rolls_back(
    tmp_path: Path,
) -> None:
    db = tmp_path / "rollback.db"
    with db_base.connect(db) as setup:
        setup.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)")

    leaked: sqlite3.Connection | None = None
    with pytest.raises(RuntimeError, match="boom"):
        with db_base.connect(db) as conn:
            leaked = conn
            conn.execute("INSERT INTO t VALUES (1)")
            raise RuntimeError("boom")

    assert leaked is not None
    with pytest.raises(sqlite3.ProgrammingError, match="closed"):
        leaked.execute("SELECT 1")

    with db_base.connect(db) as verify_conn:
        assert verify_conn.execute("SELECT COUNT(*) FROM t").fetchone()[0] == 0


def test_init_ai_tables_memoizes_when_memories_fts_already_exists(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = tmp_path / "ai_memo.db"
    key = str(db)
    ai_tables._INIT_DONE.discard(key)

    # First call initializes schema + memories_fts.
    ai_tables.init_ai_tables(db)
    assert key in ai_tables._INIT_DONE

    # Simulate fresh process startup against an existing DB that already has memories_fts.
    ai_tables._INIT_DONE.discard(key)
    ai_tables.init_ai_tables(db)
    assert key in ai_tables._INIT_DONE

    # Subsequent calls must hit _INIT_DONE and open zero DB connections.
    def _fail_connect(*_a, **_k):
        raise AssertionError("init_ai_tables should not open a DB connection after memoization")

    monkeypatch.setattr(ai_tables, "_connect", _fail_connect)
    ai_tables.init_ai_tables(db)


# ---------------------------------------------------------------------------
# Part 2 — FastAPI Event-Loop Offloads & Unbounded Input Guard
# ---------------------------------------------------------------------------


def test_web_and_mobile_chat_offload_finalize_chat_turn(
    monkeypatch: pytest.MonkeyPatch, mutation_client
) -> None:
    calls: list[tuple[str, int]] = []
    loop_threads: list[int] = []

    async def fake_web_stream(*_args, result, **_kwargs):
        loop_threads.append(threading.get_ident())
        result.assistant_text = "hi web"
        yield 'data: {"type":"finish"}\n\n'

    async def fake_mobile_stream(*_args, result, **_kwargs):
        loop_threads.append(threading.get_ident())
        result.assistant_text = "hi mobile"
        yield {"type": "done"}

    def fake_finalize(**kwargs):
        calls.append((kwargs["assistant_text"], threading.get_ident()))

    monkeypatch.setattr("api.ai_routes.run_web_chat_stream", fake_web_stream)
    monkeypatch.setattr("api.ai_routes.run_mobile_chat_stream", fake_mobile_stream)
    monkeypatch.setattr("api.ai_routes.finalize_chat_turn", fake_finalize)

    r_web = mutation_client.post(
        "/api/chat",
        json={
            "messages": [{"role": "user", "parts": [{"type": "text", "text": "hello"}]}],
            "mode": "temporary",
        },
    )
    assert r_web.status_code == 200
    r_mob = mutation_client.post(
        "/api/chat/stream",
        json={
            "messages": [{"role": "user", "content": "hello"}],
            "mode": "temporary",
        },
    )
    assert r_mob.status_code == 200

    assert len(calls) == 2
    assert len(loop_threads) == 2
    assert calls[0][0] == "hi web"
    assert calls[0][1] != loop_threads[0]
    assert calls[1][0] == "hi mobile"
    assert calls[1][1] != loop_threads[1]


def test_api_memory_extract_blocks_private_and_temporary_modes(
    monkeypatch: pytest.MonkeyPatch, mutation_client
) -> None:
    called = {"n": 0}

    def fake_extract(**_kwargs):
        called["n"] += 1
        return [{"id": 1, "content": "saved"}]

    monkeypatch.setattr("api.ai_routes.extract_memories_from_turn", fake_extract)

    for mode in ("private", "temporary", "quick"):
        resp = mutation_client.post(
            "/api/memory/extract",
            json={
                "userText": "Remember I like momentum.",
                "assistantText": "Noted.",
                "mode": mode,
            },
        )
        assert resp.status_code == 200
        assert resp.json() == {"memories": []}
    assert called["n"] == 0

    # Saved mode (and omitted mode) still runs extraction.
    resp_saved = mutation_client.post(
        "/api/memory/extract",
        json={
            "userText": "Remember I like momentum.",
            "assistantText": "Noted.",
            "mode": "saved",
        },
    )
    assert resp_saved.status_code == 200
    assert len(resp_saved.json()["memories"]) == 1
    assert called["n"] == 1


def test_scanner_rvol_offloads_profile_scoring_to_worker_thread(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from api.main import app
    from brokers.schwab_market_data import SchwabMarketData
    from signals.volume_profile import N_BUCKETS, Profile, save_profile

    monkeypatch.setenv("VOLUME_PROFILE_DIR", str(tmp_path))
    save_profile(
        Profile(
            symbol="AAA",
            cumfrac=[(i + 1) / N_BUCKETS for i in range(N_BUCKETS)],
            median_daily_total=100_000.0,
            n_days=20,
        )
    )

    loop_tid: list[int] = []
    score_tid: list[int] = []

    provider = MagicMock(spec=SchwabMarketData)

    async def fake_quotes(_chunk):
        loop_tid.append(threading.get_ident())
        return {"AAA": {"regular_last": 50.0, "ext_last": None, "total_volume": 150_000}}

    provider.aget_quotes = fake_quotes
    monkeypatch.setattr("api.scanner_routes.get_market_data_provider", lambda: provider)
    monkeypatch.setattr("api.scanner_routes._market_session", lambda: "regular")
    monkeypatch.setattr("api.scanner_routes._rvol_bucket_now", lambda: 38)

    import api.scanner_routes as scanner_routes

    real_score = scanner_routes._score_rvol_profiles

    def spy_score(*args, **kwargs):
        score_tid.append(threading.get_ident())
        return real_score(*args, **kwargs)

    monkeypatch.setattr("api.scanner_routes._score_rvol_profiles", spy_score)

    with TestClient(app, base_url="http://127.0.0.1") as client:
        resp = client.get("/api/scanner/rvol?min_rvol=1.5&limit=10")
        assert resp.status_code == 200
        assert resp.json()["count"] == 1

    assert loop_tid and score_tid
    assert score_tid[0] != loop_tid[0]


def test_watchlist_market_rejects_over_200_symbols_and_deduplicates(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from api.main import app

    too_many = ",".join(f"S{i}" for i in range(201))
    with TestClient(app, base_url="http://127.0.0.1") as client:
        resp = client.get(f"/api/watchlist/market?symbols={too_many}")
        assert resp.status_code == 400
        assert "200" in resp.json()["error"]

    # 250 raw items that deduplicate to 2 symbols must pass validation and offload load_profile.
    loop_tid: list[int] = []
    load_tids: list[int] = []
    scheduled_tids: list[int] = []

    provider = MagicMock()

    async def fake_bars_batch(_provider, symbol_list, **_kwargs):
        loop_tid.append(threading.get_ident())
        return {}

    def fake_load_profile(_sym: str):
        load_tids.append(threading.get_ident())
        return None

    def fake_schedule(_provider, _sym: str, **_kwargs):
        scheduled_tids.append(threading.get_ident())

    monkeypatch.setattr("api.watchlist_routes.get_market_data_provider", lambda: provider)
    monkeypatch.setattr("api.watchlist_routes._wl_cached_bars_batch", fake_bars_batch)
    monkeypatch.setattr("api.watchlist_routes._wl_baselines_batch", AsyncMock(return_value={}))
    monkeypatch.setattr("api.watchlist_routes.load_profile", fake_load_profile)
    monkeypatch.setattr("api.watchlist_routes._schedule_profile_build", fake_schedule)

    duped = ",".join(["AAPL", "MSFT"] * 125)
    with TestClient(app, base_url="http://127.0.0.1") as client:
        # Returns 502 because fake_bars_batch returns empty, proving it passed the 200 cap.
        resp2 = client.get(f"/api/watchlist/market?symbols={duped}")
        assert resp2.status_code == 502

    assert len(load_tids) == 2
    assert len(scheduled_tids) == 2
    assert loop_tid
    assert all(tid != loop_tid[0] for tid in load_tids)
    assert all(tid == loop_tid[0] for tid in scheduled_tids)


@pytest.mark.asyncio
async def test_alpaca_adata_feed_offloads_auto_probe_and_fast_paths_explicit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clear_alpaca_tier_cache()
    loop_tid = threading.get_ident()
    probe_tids: list[int] = []

    adapter_auto = AlpacaAdapter(
        base_url="https://paper-api.alpaca.markets",
        key_id="k",
        secret="s",
        data_feed="auto",
    )

    def fake_get_data(_path: str, *, params=None):
        probe_tids.append(threading.get_ident())
        return {"symbol": "SPY"}

    monkeypatch.setattr(adapter_auto, "_get_data", fake_get_data)
    feed = await adapter_auto._adata_feed()
    assert feed == "sip"
    assert probe_tids and probe_tids[0] != loop_tid

    # Explicit "iex" / "sip" fast-path without spawning a thread.
    to_thread_called = {"n": 0}

    async def fail_to_thread(*_a, **_k):
        to_thread_called["n"] += 1
        raise AssertionError("explicit feed should not call asyncio.to_thread")

    monkeypatch.setattr("brokers.alpaca.asyncio.to_thread", fail_to_thread)
    adapter_iex = AlpacaAdapter(
        base_url="https://paper-api.alpaca.markets",
        key_id="k",
        secret="s",
        data_feed="iex",
    )
    assert await adapter_iex._adata_feed() == "iex"
    assert to_thread_called["n"] == 0
    clear_alpaca_tier_cache()


# ---------------------------------------------------------------------------
# Part 3A — Fail-Closed Account-to-Connection Resolution
# ---------------------------------------------------------------------------


def test_get_broker_for_account_fails_closed_on_missing_connection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clear_broker_cache()
    fallback_called = {"n": 0}

    def fake_get_broker(_broker: str):
        fallback_called["n"] += 1
        return object()

    monkeypatch.setattr("brokers.factory.get_broker", fake_get_broker)
    monkeypatch.setattr(
        "db.accounts.get_account",
        lambda _aid: {
            "id": "acct_strat2",
            "broker": "alpaca",
            "connection_id": "conn_deleted",
        },
    )
    monkeypatch.setattr("db.accounts.get_connection", lambda _cid: None)

    with pytest.raises(BrokerError, match="unknown connection 'conn_deleted'"):
        get_broker_for_account("acct_strat2")
    assert fallback_called["n"] == 0

    # Legacy account without connection_id still falls back to get_broker.
    monkeypatch.setattr(
        "db.accounts.get_account",
        lambda _aid: {"id": "acct_legacy", "broker": "alpaca", "connection_id": None},
    )
    assert get_broker_for_account("acct_legacy") is not None
    assert fallback_called["n"] == 1


# ---------------------------------------------------------------------------
# Part 3B — Option In-Flight Concentration Lookup
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_sum_inflight_notional_matches_options_by_occ_symbol(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    db = tmp_path / "opt_conc.db"
    order_executions_mod.init_execution_tables(db)
    opt_a = _option_intent()
    assert opt_a.occ_symbol is not None
    opt_b_occ = opt_a.occ_symbol.replace("C00200000", "P00200000")

    # Seed an in-flight option buy for opt_a, an in-flight option buy for opt_b,
    # and an in-flight equity buy for AAPL.
    for eid, occ, notional in (
        ("exec_opt_a", opt_a.occ_symbol, Decimal("2500")),
        ("exec_opt_b", opt_b_occ, Decimal("4000")),
        ("exec_eq_aapl", None, Decimal("9000")),
    ):
        order_executions_mod.create_execution_record(
            execution_id=eid,
            proposal_id="p",
            session_id=None,
            symbol="AAPL",
            side="buy",
            qty=Decimal("2"),
            order_type="limit" if occ else "market",
            limit_price=Decimal("3.50") if occ else None,
            execution_mode="paper",
            status="submitted",
            broker="alpaca",
            occ_symbol=occ,
            db_path=db,
        )
        order_executions_mod.update_execution_status(
            eid, "submitted", notional_usd=notional, db_path=db
        )

    assert (
        order_executions_mod.sum_inflight_notional(symbol=opt_a.occ_symbol, db_path=db)
        == Decimal("2500")
    )
    assert (
        order_executions_mod.sum_inflight_notional(symbol=opt_b_occ, db_path=db)
        == Decimal("4000")
    )
    assert (
        order_executions_mod.sum_inflight_notional(symbol="AAPL", db_path=db)
        == Decimal("9000")
    )

    # End-to-end RiskEngine concentration: portfolio $10k, max_position_pct=30 ($3k max).
    # In-flight $2500 + new $700 = $3200 > 30% -> must block!
    _patch_risk_env(monkeypatch, db, max_position_pct=30, max_order_value_usd=50_000)
    _save_snapshot(db, positions=[], buying_power=50_000.0, portfolio_value=10_000.0)
    res = await RiskEngine.validate(opt_a, db_path=db)
    assert res.passed is False
    assert res.blocked_reason == "concentration limit exceeded"


# ---------------------------------------------------------------------------
# Part 3C — Freshness Guard on market_hub.quote_snapshot
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_quote_snapshot_freshness_guard_and_rest_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    hub = AlpacaMarketStreamHub()
    now_ms = int(time.time() * 1000)
    hub._quotes["AAPL"] = QuoteState(price=150.0, prev_close=148.0)
    hub._last_print_ms["AAPL"] = now_ms

    snap = hub.quote_snapshot({"AAPL"})
    assert snap["AAPL"]["price_ts_ms"] == now_ms

    rest_calls: list[str] = []

    async def fake_rest(sym: str) -> float | None:
        rest_calls.append(sym)
        return 155.25

    monkeypatch.setattr("trading.risk_engine._rest_quote_price", fake_rest)

    # 1. Fresh quote (<60s old): uses hub price, never calls REST.
    monkeypatch.setattr(
        "trading.risk_engine.market_hub.quote_snapshot",
        lambda _s: {"AAPL": {"price": 150.0, "price_ts_ms": now_ms}},
    )
    assert await _live_market_price("AAPL") == Decimal("150.0")
    assert rest_calls == []

    # 2. Stale quote (>60s old): ignores hub price, falls back to REST.
    stale_ms = now_ms - 120_000
    monkeypatch.setattr(
        "trading.risk_engine.market_hub.quote_snapshot",
        lambda _s: {"AAPL": {"price": 150.0, "price_ts_ms": stale_ms}},
    )
    assert await _live_market_price("AAPL") == Decimal("155.25")
    assert rest_calls == ["AAPL"]

    # 3. Missing timestamp (price_ts_ms=None): ignores hub price, falls back to REST.
    monkeypatch.setattr(
        "trading.risk_engine.market_hub.quote_snapshot",
        lambda _s: {"AAPL": {"price": 150.0, "price_ts_ms": None}},
    )
    assert await _live_market_price("AAPL") == Decimal("155.25")
    assert rest_calls == ["AAPL", "AAPL"]


# ---------------------------------------------------------------------------
# Part 3D — RiskEngine Numeric Hygiene, Exit Exemptions, Buy-to-Cover
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "bad_qty",
    [Decimal("NaN"), Decimal("Infinity"), Decimal("-Infinity"), Decimal("0"), Decimal("-5")],
)
async def test_risk_engine_rejects_non_finite_or_non_positive_qty(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, bad_qty: Decimal
) -> None:
    db = tmp_path / "qty.db"
    _patch_risk_env(monkeypatch, db)
    res = await RiskEngine.validate(_intent(qty=bad_qty), db_path=db)
    assert res.passed is False
    assert res.blocked_reason == "qty out of bounds"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "bad_price",
    [None, Decimal("0"), Decimal("-1.50"), Decimal("NaN"), Decimal("Infinity")],
)
async def test_risk_engine_rejects_invalid_limit_price_equity_and_option(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, bad_price: Decimal | None
) -> None:
    db = tmp_path / "limit.db"
    _patch_risk_env(monkeypatch, db)

    eq_res = await RiskEngine.validate(
        _intent(order_type="limit", limit_price=bad_price), db_path=db
    )
    assert eq_res.passed is False
    assert eq_res.blocked_reason is not None

    opt_res = await RiskEngine.validate(
        _option_intent(order_type="limit", limit_price=bad_price), db_path=db
    )
    assert opt_res.passed is False
    assert opt_res.blocked_reason is not None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "bad_stop",
    [None, Decimal("0"), Decimal("-10"), Decimal("NaN"), Decimal("Infinity")],
)
async def test_risk_engine_rejects_invalid_stop_price(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, bad_stop: Decimal | None
) -> None:
    db = tmp_path / "stop.db"
    _patch_risk_env(monkeypatch, db)
    res = await RiskEngine.validate(
        _intent(side="sell", order_type="stop", stop_price=bad_stop), db_path=db
    )
    assert res.passed is False
    assert res.blocked_reason == "invalid stop order shape"


@pytest.mark.asyncio
async def test_reduce_only_exits_exempt_from_open_and_daily_order_throttles(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    db = tmp_path / "throttles.db"
    open_orders = [
        Order(
            id=f"o{i}",
            symbol="MSFT",
            qty=1.0,
            side="buy",
            order_type="market",
            status="new",
            filled_qty=0.0,
            limit_price=None,
        )
        for i in range(5)
    ]
    _patch_risk_env(
        monkeypatch,
        db,
        open_orders=open_orders,
        max_open_orders=2,
        max_daily_orders=1,
        allow_short_selling=True,
        execution_mode="paper",
    )
    # Seed 2 executions today so daily_orders limit (1) is also exhausted.
    for i in range(2):
        order_executions_mod.create_execution_record(
            execution_id=f"exec_today_{i}",
            proposal_id="p",
            session_id=None,
            symbol="MSFT",
            side="buy",
            qty=Decimal("1"),
            order_type="market",
            limit_price=None,
            execution_mode="paper",
            status="filled",
            broker="alpaca",
            db_path=db,
        )

    # Exposure-increasing buy is STILL blocked by open_orders_cap.
    buy_res = await RiskEngine.validate(_intent(side="buy", qty=Decimal("1")), db_path=db)
    assert buy_res.passed is False
    assert buy_res.blocked_reason == "too many open orders"

    # Reduce-only sell closing held AAPL long is EXEMPT from both throttles.
    sell_res = await RiskEngine.validate(_intent(side="sell", qty=Decimal("5")), db_path=db)
    assert sell_res.passed is True
    assert "exempt" in sell_res.checks["open_orders_cap"]
    assert "exempt" in sell_res.checks["daily_orders"]

    # Exposure-increasing short-open (selling MSFT with no held long) is STILL blocked.
    short_open_res = await RiskEngine.validate(
        _intent(symbol="MSFT", side="sell", qty=Decimal("1")), db_path=db
    )
    assert short_open_res.passed is False
    assert short_open_res.blocked_reason == "too many open orders"

    # Reduce-only buy-to-cover closing held short is EXEMPT from both throttles.
    _save_snapshot(
        db,
        positions=[
            Position(
                symbol="AAPL",
                qty=10.0,
                side="short",
                market_value=-1_500.0,
                unrealized_pl=0.0,
                avg_entry_price=150.0,
                current_price=150.0,
            )
        ],
        open_orders=open_orders,
    )
    cover_res = await RiskEngine.validate(_intent(side="buy", qty=Decimal("5")), db_path=db)
    assert cover_res.passed is True
    assert cover_res.is_buy_to_cover is True
    assert "exempt" in cover_res.checks["open_orders_cap"]
    assert "exempt" in cover_res.checks["daily_orders"]


@pytest.mark.asyncio
async def test_buy_to_cover_propagates_position_intent_to_broker(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    db = tmp_path / "btc.db"
    stub = _patch_risk_env(
        monkeypatch,
        db,
        execution_mode="paper",
        positions=[
            Position(
                symbol="AAPL",
                qty=10.0,
                side="short",
                market_value=-1_500.0,
                unrealized_pl=0.0,
                avg_entry_price=150.0,
                current_price=150.0,
            )
        ],
    )

    result = await ExecutionService.submit(
        _intent(side="buy", qty=Decimal("5")), db_path=db
    )
    assert result.status == "submitted"
    req = stub.aplace_order.call_args[0][0]
    assert req.position_intent == "buy_to_cover"


# ---------------------------------------------------------------------------
# Part 3E — Ambiguous Submit Failure & Stop-Release No-Live-Quote Pre-Check
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_alpaca_apost_classifies_ambiguous_vs_deterministic_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    adapter = AlpacaAdapter(
        base_url="https://paper-api.alpaca.markets",
        key_id="k",
        secret="s",
    )

    # 1. Network timeout -> AlpacaAmbiguousError
    class _TimeoutClient:
        async def post(self, _url, json=None):
            raise httpx.ReadTimeout("timed out")

    monkeypatch.setattr(adapter, "_async_http", lambda: _TimeoutClient())
    with pytest.raises(AlpacaAmbiguousError):
        await adapter._apost("/v2/orders", body={"symbol": "AAPL"})

    # 2. 503 -> AlpacaAmbiguousError
    class _503Client:
        async def post(self, _url, json=None):
            return httpx.Response(503, text="service unavailable")

    monkeypatch.setattr(adapter, "_async_http", lambda: _503Client())
    with pytest.raises(AlpacaAmbiguousError):
        await adapter._apost("/v2/orders", body={"symbol": "AAPL"})

    # 3. 400 -> deterministic AlpacaError (NOT AlpacaAmbiguousError)
    class _400Client:
        async def post(self, _url, json=None):
            return httpx.Response(400, text="bad order")

    monkeypatch.setattr(adapter, "_async_http", lambda: _400Client())
    with pytest.raises(AlpacaError) as exc_info:
        await adapter._apost("/v2/orders", body={"symbol": "AAPL"})
    assert not isinstance(exc_info.value, AlpacaAmbiguousError)

    # 4. 422 -> AlpacaConflictError (NOT AlpacaAmbiguousError)
    class _422Client:
        async def post(self, _url, json=None):
            return httpx.Response(422, text="duplicate")

    monkeypatch.setattr(adapter, "_async_http", lambda: _422Client())
    with pytest.raises(AlpacaConflictError) as exc_422:
        await adapter._apost("/v2/orders", body={"symbol": "AAPL"})
    assert not isinstance(exc_422.value, AlpacaAmbiguousError)


@pytest.mark.asyncio
async def test_ambiguous_submit_keeps_row_pending_and_reconcile_recovers_it(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    db = tmp_path / "ambig.db"
    stub = _patch_risk_env(monkeypatch, db, execution_mode="paper")
    stub.aplace_order = AsyncMock(  # type: ignore[method-assign]
        side_effect=AlpacaAmbiguousError("POST /v2/orders failed (503): upstream")
    )

    with pytest.raises(RiskRejectedError, match="ambiguous"):
        await ExecutionService.submit(_intent(qty=Decimal("10")), db_path=db)

    rows = order_executions_mod.list_executions(db_path=db)
    assert len(rows) == 1
    row = rows[0]
    exec_id = row["id"]
    assert row["status"] == "pending"
    assert row["notional_usd"] == "1500.0"
    assert "broker_ambiguous_error" in row["risk_checks_json"]
    # Existing risk checks preserved, not wiped!
    assert row["risk_checks_json"].get("buying_power") == "pass"

    # Age created_at so reconcile_pending_executions picks it up, and verify it
    # recovers the order via aget_order_by_client_id(execution_id).
    old_ts = (datetime.now(UTC) - timedelta(seconds=60)).isoformat()
    with db_base.connect(db) as conn:
        conn.execute(
            "UPDATE order_executions SET created_at = ? WHERE id = ?",
            (old_ts, exec_id),
        )

    stub.aget_order_by_client_id = AsyncMock(  # type: ignore[method-assign]
        return_value=Order(
            id="broker-recovered-1",
            symbol="AAPL",
            qty=10.0,
            side="buy",
            order_type="market",
            status="new",
            filled_qty=0.0,
            limit_price=None,
        )
    )
    monkeypatch.setattr("trading.fill_tracker.get_broker", lambda _n: stub)

    await reconcile_pending_executions("alpaca", db_path=db)

    recovered = order_executions_mod.get_execution(exec_id, db_path=db)
    assert recovered is not None
    assert recovered["status"] == "submitted"
    assert recovered["broker_order_id"] == "broker-recovered-1"


@pytest.mark.asyncio
async def test_deterministic_broker_error_marks_rejected_and_preserves_risk_checks(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    db = tmp_path / "det_err.db"
    stub = _patch_risk_env(monkeypatch, db, execution_mode="paper")
    stub.aplace_order = AsyncMock(  # type: ignore[method-assign]
        side_effect=AlpacaError("POST /v2/orders failed (403): forbidden")
    )

    with pytest.raises(RiskRejectedError, match="forbidden"):
        await ExecutionService.submit(_intent(qty=Decimal("10")), db_path=db)

    row = order_executions_mod.list_executions(db_path=db)[0]
    assert row["status"] == "rejected"
    assert "forbidden" in row["risk_checks_json"]["broker_error"]
    assert row["risk_checks_json"].get("buying_power") == "pass"


@pytest.mark.asyncio
async def test_stop_release_skipped_when_no_live_quote_available(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    db = tmp_path / "stop_no_quote.db"
    stop_order = Order(
        id="broker-stop-live",
        symbol="AAPL",
        qty=10.0,
        side="sell",
        order_type="stop",
        status="new",
        filled_qty=0.0,
        limit_price=None,
        stop_price=140.0,
    )
    stub = _patch_risk_env(
        monkeypatch,
        db,
        execution_mode="paper",
        open_orders=[stop_order],
    )
    stub.acancel_order = AsyncMock()  # type: ignore[method-assign]
    stub.aget_order = AsyncMock(return_value=stop_order)  # type: ignore[method-assign]

    # Seed our app's resting protective stop execution row.
    order_executions_mod.create_execution_record(
        execution_id="exec_stop_live",
        proposal_id="stop|entry_1",
        session_id=None,
        symbol="AAPL",
        side="sell",
        qty=Decimal("10"),
        order_type="stop",
        limit_price=None,
        execution_mode="paper",
        status="submitted",
        broker="alpaca",
        broker_order_id="broker-stop-live",
        submitted_at="2026-01-01T12:00:00+00:00",
        db_path=db,
    )

    # Simulate quote outage / off-hours: no live quote!
    monkeypatch.setattr("trading.risk_engine.market_hub.quote_snapshot", lambda _s: {})
    monkeypatch.setattr(
        "trading.risk_engine._rest_quote_price", AsyncMock(return_value=None)
    )

    with pytest.raises(RiskRejectedError, match="no live quote"):
        await ExecutionService.submit(
            _intent(side="sell", qty=Decimal("10"), order_type="market"),
            db_path=db,
        )

    # Protective stop must NEVER have been cancelled!
    stub.acancel_order.assert_not_called()
    stop_row = order_executions_mod.get_execution("exec_stop_live", db_path=db)
    assert stop_row is not None
    assert stop_row["status"] == "submitted"


# ---------------------------------------------------------------------------
# Part 3F — Partial-Fill Tracking Fixes
# ---------------------------------------------------------------------------


def test_exit_in_flight_returns_true_for_partially_filled_auto_exit(
    tmp_path: Path,
) -> None:
    db = tmp_path / "exit_pf.db"
    order_executions_mod.create_execution_record(
        execution_id="exec_exit_pf",
        proposal_id="exit_1",
        session_id=None,
        symbol="AAPL",
        side="sell",
        qty=Decimal("10"),
        order_type="market",
        limit_price=None,
        execution_mode="paper",
        status="partially_filled",
        broker="alpaca",
        broker_order_id="broker-exit-pf",
        db_path=db,
    )
    old_at = (datetime.now(UTC) - timedelta(hours=2)).isoformat()
    later_snapshot = (datetime.now(UTC) - timedelta(hours=1)).isoformat()
    row = {
        "id": "mp_1",
        "exit_context": {
            "pending_exit": {
                "kind": "auto",
                "ref": "exec_exit_pf",
                "at": old_at,
            }
        },
    }
    assert (
        _exit_in_flight(row, snapshot_captured_at=later_snapshot, db_path=db) is True
    )


@pytest.mark.asyncio
async def test_fill_tracker_updates_incremental_partial_fills_without_duplicate_notify(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    db = tmp_path / "pf_inc.db"
    monkeypatch.setattr(order_executions_mod, "DEFAULT_DB_PATH", db)
    order_executions_mod.create_execution_record(
        execution_id="exec_pf_inc",
        proposal_id="prop_pf",
        session_id=None,
        symbol="AAPL",
        side="buy",
        qty=Decimal("10"),
        order_type="limit",
        limit_price=Decimal("105.00"),
        execution_mode="paper",
        status="partially_filled",
        broker="alpaca",
        broker_order_id="broker-pf-inc",
        submitted_at="2026-01-01T12:00:00+00:00",
        db_path=db,
    )
    order_executions_mod.update_execution_status(
        "exec_pf_inc",
        "partially_filled",
        filled_qty=Decimal("4"),
        avg_fill_price=Decimal("100.00"),
        db_path=db,
    )

    notify_mock = AsyncMock(return_value={})
    push_mock = AsyncMock()
    strategy_fill_mock = MagicMock()
    monkeypatch.setattr("trading.fill_tracker.notify", notify_mock)
    monkeypatch.setattr("trading.fill_tracker._try_send_fill_report_push", push_mock)
    monkeypatch.setattr("trading.fill_tracker.record_strategy_fill", strategy_fill_mock)

    # 1. Additional shares fill (4 -> 7) while still partially_filled.
    order_7 = Order(
        id="broker-pf-inc",
        symbol="AAPL",
        qty=10.0,
        side="buy",
        order_type="limit",
        status="partially_filled",
        filled_qty=7.0,
        limit_price=105.0,
        filled_avg_price=101.5,
    )
    monkeypatch.setattr(
        "trading.fill_tracker.get_broker",
        lambda _n: type("S", (), {"aget_order": AsyncMock(return_value=order_7)})(),
    )

    await reconcile_open_executions("alpaca", db_path=db)

    updated = order_executions_mod.get_execution("exec_pf_inc", db_path=db)
    assert updated is not None
    assert updated["status"] == "partially_filled"
    assert Decimal(str(updated["filled_qty"])) == Decimal("7")
    assert Decimal(str(updated["avg_fill_price"])) == Decimal("101.5")
    notify_mock.assert_not_awaited()
    push_mock.assert_not_awaited()
    strategy_fill_mock.assert_not_called()

    # 2. Next poll with unchanged filled_qty (7 -> 7) must not bump updated_at.
    ts_after_inc = updated["updated_at"]
    await asyncio.sleep(0.01)
    await reconcile_open_executions("alpaca", db_path=db)
    unchanged = order_executions_mod.get_execution("exec_pf_inc", db_path=db)
    assert unchanged is not None
    assert unchanged["updated_at"] == ts_after_inc
    notify_mock.assert_not_awaited()
