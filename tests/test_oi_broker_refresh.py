"""Tests for broker-backed OPRA OI refresh (Schwab primary + Alpaca fallback) and cron wrappers."""

from __future__ import annotations

from datetime import date, datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import httpx
import pytest

from brokers import schwab_market_data as smd_mod
from brokers.schwab_market_data import SchwabMarketData
from tools import oi_refresh

_ET = ZoneInfo("America/New_York")


class _FakeResp:
    def __init__(self, status_code: int, payload: Any = None, url: str = "https://api.schwabapi.com/test"):
        self.status_code = status_code
        self._payload = payload
        self._url = url

    def json(self) -> Any:
        return self._payload

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            req = httpx.Request("GET", self._url)
            resp = httpx.Response(self.status_code, request=req)
            raise httpx.HTTPStatusError(f"HTTP {self.status_code}", request=req, response=resp)


def _chain_payload(contracts: list[dict[str, Any]]) -> dict[str, Any]:
    calls: dict[str, list[dict[str, Any]]] = {}
    puts: dict[str, list[dict[str, Any]]] = {}
    for c in contracts:
        target = calls if "C" in str(c["symbol"])[-9:-8] else puts
        target.setdefault("7000.0", []).append(c)
    return {
        "status": "SUCCESS",
        "callExpDateMap": {"2026-12-18:10": calls} if calls else {},
        "putExpDateMap": {"2026-12-18:10": puts} if puts else {},
    }


@pytest.fixture(autouse=True)
def _reset_waf(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(smd_mod, "_waf_blocked_until", 0.0)
    monkeypatch.setattr(smd_mod, "_last_request_mono", 0.0)
    monkeypatch.setattr(smd_mod, "_MIN_SPACING_S", 0.0)


def test_schwab_option_chain_oi_parses_filters_and_dedups() -> None:
    calls: list[tuple[date, date, Any]] = []

    class FakeClient:
        def get_option_expiration_chain(self, sym: str):
            assert sym == "$SPX"
            return _FakeResp(
                200,
                {
                    "expirationList": [
                        {"expirationDate": "2026-12-18"},
                        {"expirationDate": "2026-12-11"},
                        {"expirationDate": "2026-12-18"},  # duplicate
                        {"expirationDate": "bad-date"},
                    ]
                },
            )

        def get_option_chain(self, sym: str, *, from_date: date, to_date: date, contract_type=None):
            calls.append((from_date, to_date, contract_type))
            return _FakeResp(
                200,
                _chain_payload(
                    [
                        {"symbol": "SPX   261218P07000000", "openInterest": 460655},
                        {"symbol": "SPX   261218P07000000", "openInterest": 100},  # lower dup ignored
                        {"symbol": "SPXW  261211C07200000", "openInterest": 12345},
                        {"symbol": "SPXO  261218C07800000", "openInterest": 500},  # excluded root
                        {"symbol": "SPX   261218C07000000", "openInterest": 0},  # zero OI
                        {"symbol": "SPX   261218C07100000", "openInterest": True},  # bool rejected
                        {"symbol": "SPX   261218C07200000", "openInterest": float("nan")},
                    ]
                ),
            )

    smd = SchwabMarketData(FakeClient())  # type: ignore[arg-type]
    oi = smd.get_option_chain_oi_sync(
        "$SPX", allowed_roots=frozenset({"SPX", "SPXW"}), chunk_size=6
    )
    assert calls == [(date(2026, 12, 11), date(2026, 12, 18), None)]
    assert oi == {
        ("SPX", "2026-12-18", "P", 7000.0): 460655,
        ("SPXW", "2026-12-11", "C", 7200.0): 12345,
    }


def test_schwab_option_chain_oi_bisects_on_502_and_splits_call_put() -> None:
    calls: list[tuple[date, date, Any]] = []

    class FakeClient:
        def get_option_expiration_chain(self, sym: str):
            return _FakeResp(
                200,
                {
                    "expirationList": [
                        {"expirationDate": "2026-12-11"},
                        {"expirationDate": "2026-12-18"},
                    ]
                },
            )

        def get_option_chain(self, sym: str, *, from_date: date, to_date: date, contract_type=None):
            calls.append((from_date, to_date, contract_type))
            # Multi-expiry fails with 502 -> must bisect
            if from_date != to_date:
                return _FakeResp(502)
            # Single expiry 2026-12-18 fails without contract_type -> must split CALL/PUT
            if from_date == date(2026, 12, 18) and contract_type is None:
                return _FakeResp(502)
            if from_date == date(2026, 12, 11):
                return _FakeResp(
                    200,
                    _chain_payload([{"symbol": "SPXW  261211P06900000", "openInterest": 5000}]),
                )
            if contract_type is not None and "CALL" in str(contract_type):
                return _FakeResp(
                    200,
                    _chain_payload([{"symbol": "SPX   261218C07000000", "openInterest": 443188}]),
                )
            return _FakeResp(
                200,
                _chain_payload([{"symbol": "SPX   261218P07000000", "openInterest": 460655}]),
            )

    smd = SchwabMarketData(FakeClient())  # type: ignore[arg-type]
    oi = smd.get_option_chain_oi_sync(
        "$SPX", allowed_roots=frozenset({"SPX", "SPXW"}), chunk_size=6
    )
    assert len(calls) == 5  # 1 multi 502 + 12-11 ok + 12-18 502 + 12-18 CALL + 12-18 PUT
    assert oi == {
        ("SPXW", "2026-12-11", "P", 6900.0): 5000,
        ("SPX", "2026-12-18", "C", 7000.0): 443188,
        ("SPX", "2026-12-18", "P", 7000.0): 460655,
    }


def test_schwab_option_chain_oi_does_not_bisect_on_waf_403() -> None:
    calls = 0

    class FakeClient:
        def get_option_expiration_chain(self, sym: str):
            return _FakeResp(
                200,
                {
                    "expirationList": [
                        {"expirationDate": "2026-12-11"},
                        {"expirationDate": "2026-12-18"},
                    ]
                },
            )

        def get_option_chain(self, sym: str, **_kw):
            nonlocal calls
            calls += 1
            return _FakeResp(403)

    smd = SchwabMarketData(FakeClient())  # type: ignore[arg-type]
    with pytest.raises(httpx.HTTPStatusError):
        smd.get_option_chain_oi_sync("$SPX", chunk_size=6)
    assert calls == 1
    assert smd_mod._waf_blocked_until > 0.0


def test_schwab_publish_date_clock_and_calendar_rules() -> None:
    # Tuesday 13:00 ET (after OCC 08:44 publish) -> same day
    assert oi_refresh._schwab_publish_date(datetime(2026, 12, 8, 13, 0, tzinfo=_ET)) == "2026-12-08"
    # Tuesday 07:30 ET (before OCC publish) -> Monday
    assert oi_refresh._schwab_publish_date(datetime(2026, 12, 8, 7, 30, tzinfo=_ET)) == "2026-12-07"
    # Saturday -> Friday
    assert oi_refresh._schwab_publish_date(datetime(2026, 12, 5, 14, 0, tzinfo=_ET)) == "2026-12-04"
    # Thanksgiving 2026-11-26 (NYSE holiday) -> Wednesday 2026-11-25
    assert oi_refresh._schwab_publish_date(datetime(2026, 11, 26, 14, 0, tzinfo=_ET)) == "2026-11-25"


def test_refresh_broker_schwab_stores_and_replaces_atomically(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setitem(
        oi_refresh.BROKER_FEEDS,
        "opra",
        {**oi_refresh.BROKER_FEEDS["opra"], "min_rows": 2},
    )
    conn = oi_refresh.open_oi_db(tmp_path / "oi_walls.db")
    try:
        # Seed a stale ghost row on the same date that should be replaced
        conn.execute(
            "INSERT INTO oi_daily VALUES ('2026-12-08', 'opra', 'SPX', '2026-12-18', 'C', 9999.0, 1)"
        )
        conn.commit()

        class FakeSchwab:
            def get_option_chain_oi_sync(self, sym: str, *, allowed_roots, chunk_size):
                assert sym == "$SPX"
                assert allowed_roots == frozenset({"SPX", "SPXW"})
                return {
                    ("SPX", "2026-12-18", "P", 7000.0): 460655,
                    ("SPXW", "2026-12-11", "C", 7200.0): 12000,
                }

        res = oi_refresh.refresh_broker(
            conn,
            "opra",
            schwab=FakeSchwab(),
            now_et=datetime(2026, 12, 8, 13, 0, tzinfo=_ET),
        )
        assert res["provider"] == "schwab"
        assert res["as_of"] == "2026-12-08"
        assert res["rows"] == 2
        stored = conn.execute(
            "SELECT root, expiry, cp, strike, oi FROM oi_daily WHERE date='2026-12-08' AND source='opra' ORDER BY strike"
        ).fetchall()
        assert stored == [
            ("SPX", "2026-12-18", "P", 7000.0, 460655),
            ("SPXW", "2026-12-11", "C", 7200.0, 12000),
        ]
    finally:
        conn.close()


def test_refresh_broker_alpaca_fallback_preserves_real_date_and_excludes_spxo(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setitem(
        oi_refresh.BROKER_FEEDS,
        "opra",
        {**oi_refresh.BROKER_FEEDS["opra"], "min_rows": 2},
    )
    conn = oi_refresh.open_oi_db(tmp_path / "oi_walls.db")
    try:
        class FailingSchwab:
            def get_option_chain_oi_sync(self, *_a, **_kw):
                raise RuntimeError("WAF cooldown")

        class FakeAlpaca:
            def get_option_contracts(self, underlying: str, *, expiration_date_gte: str, limit: int):
                assert underlying == "SPX"
                return [
                    {
                        "symbol": "SPX261218P07000000",
                        "open_interest": "460947",
                        "open_interest_date": "2026-12-04",
                    },
                    {
                        "symbol": "SPXW261211P06100000",
                        "open_interest": "73532",
                        "open_interest_date": "2026-12-04",
                    },
                    {
                        "symbol": "SPXO261216C07825000",
                        "open_interest": "274",
                        "open_interest_date": "2026-12-04",
                    },
                ]

        res = oi_refresh.refresh_broker(
            conn,
            "opra",
            schwab=FailingSchwab(),
            alpaca=FakeAlpaca(),
            now_et=datetime(2026, 12, 8, 13, 0, tzinfo=_ET),
        )
        assert res["provider"] == "alpaca"
        assert res["as_of"] == "2026-12-04"  # real Alpaca date, NOT 2026-12-08
        assert res["rows"] == 2
        roots = {
            r[0]
            for r in conn.execute("SELECT DISTINCT root FROM oi_daily WHERE source='opra'")
        }
        assert roots == {"SPX", "SPXW"}
    finally:
        conn.close()


def test_refresh_broker_alpaca_fallback_fails_closed_without_oi_date(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setitem(
        oi_refresh.BROKER_FEEDS,
        "opra",
        {**oi_refresh.BROKER_FEEDS["opra"], "min_rows": 1},
    )
    conn = oi_refresh.open_oi_db(tmp_path / "oi_walls.db")
    try:
        class FailingSchwab:
            def get_option_chain_oi_sync(self, *_a, **_kw):
                raise RuntimeError("down")

        class BadAlpaca:
            def get_option_contracts(self, *_a, **_kw):
                return [{"symbol": "SPX261218P07000000", "open_interest": "100"}]

        with pytest.raises(RuntimeError, match="open_interest_date"):
            oi_refresh.refresh_broker(
                conn,
                "opra",
                schwab=FailingSchwab(),
                alpaca=BadAlpaca(),
                now_et=datetime(2026, 12, 8, 13, 0, tzinfo=_ET),
            )
    finally:
        conn.close()


def test_refresh_broker_opra_ndx_has_no_alpaca_fallback(tmp_path: Path) -> None:
    conn = oi_refresh.open_oi_db(tmp_path / "oi_walls.db")
    try:
        class FailingSchwab:
            def get_option_chain_oi_sync(self, *_a, **_kw):
                raise RuntimeError("schwab down")

        with pytest.raises(RuntimeError, match="no Alpaca fallback"):
            oi_refresh.refresh_broker(
                conn,
                "opra_ndx",
                schwab=FailingSchwab(),
                now_et=datetime(2026, 12, 8, 13, 0, tzinfo=_ET),
            )
    finally:
        conn.close()


def test_refresh_broker_refuses_partial_snapshot_below_floor(tmp_path: Path) -> None:
    conn = oi_refresh.open_oi_db(tmp_path / "oi_walls.db")
    try:
        class TinySchwab:
            def get_option_chain_oi_sync(self, *_a, **_kw):
                return {("NDX", "2026-12-18", "P", 25000.0): 100}

        with pytest.raises(RuntimeError, match="min 1000"):
            oi_refresh.refresh_broker(
                conn,
                "opra_ndx",
                schwab=TinySchwab(),
                now_et=datetime(2026, 12, 8, 13, 0, tzinfo=_ET),
            )
        assert conn.execute("SELECT COUNT(*) FROM oi_daily").fetchone()[0] == 0
    finally:
        conn.close()


def test_cron_wrappers_are_executable() -> None:
    root = Path(__file__).resolve().parent.parent
    for rel in ("tools/oi_refresh.sh", "tools/gex_refresh_cron.sh"):
        p = root / rel
        assert p.exists(), f"{rel} missing"
        assert p.stat().st_mode & 0o111, f"{rel} not executable"
        text = p.read_text()
        assert "NTFY_TOPIC" in text
        assert "is_trading_day" in text
        assert "hmt-deadman-" not in text  # never hardcode ntfy topic in git
