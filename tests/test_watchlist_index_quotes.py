"""Regression tests: cash indices (SPX) on /api/watchlist/market.

2026-10-23: the watchlist listed SPX (the bare spelling) and the row came back
blank — no price, no change %, no sparkline. Bare "SPX" classified as an equity,
so the hybrid routed it to Alpaca, whose bars endpoint 400s on it; every bar-less
symbol is dropped from the quote payload, silently.

These tests pin the two halves of the fix:
- the index symbol now reaches the provider and comes back as a quote row with
  price / change % / prev close / range / sparkline, and
- routing it to the Schwab leg does not change how equities/enrichment behave.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from unittest.mock import AsyncMock, MagicMock
from zoneinfo import ZoneInfo

import pytest

from brokers.alpaca import StockBar

_ET = ZoneInfo("America/New_York")


def _day(offset: int, *, hour_z: int = 14, minute: int = 30) -> str:
    """A UTC stamp whose ET calendar date is today+offset — date-independent so
    the prev-close reference logic (which compares against _today_ in ET) holds
    whenever this test runs."""
    day = datetime.now(_ET).date() + timedelta(days=offset)
    return f"{day.isoformat()}T{hour_z:02d}:{minute:02d}:00Z"


@pytest.fixture(autouse=True)
def _clear_wl_bars_cache():
    """The endpoint's TTL bars cache is module-level; clear it so one test's mock
    bars can't leak into the next."""
    from api import watchlist_routes as wl_routes

    wl_routes._wl_bars_cache.clear()
    yield
    wl_routes._wl_bars_cache.clear()


def _bar(t: str, close: float, volume: float = 0.0) -> StockBar:
    return StockBar(
        time=t, open=close - 2, high=close + 5, low=close - 6, close=close, volume=volume
    )


def _make_provider() -> MagicMock:
    """Provider stub: Schwab-shaped, serving $SPX daily + intraday and AAPL too."""
    from brokers.schwab_market_data import SchwabMarketData

    provider = MagicMock(spec=SchwabMarketData)

    spx_daily = [
        _bar(_day(-3), 7600.0),
        _bar(_day(-2), 7620.0),
        _bar(_day(-1), 7663.43),
        _bar(_day(0), 7642.5),
    ]
    aapl_daily = [
        _bar(_day(-2), 250.0),
        _bar(_day(-1), 252.0),
        _bar(_day(0), 254.0),
    ]
    spx_intraday = [
        _bar(_day(0), 7640.0),  # 09:30 ET through the session
        _bar(_day(0, minute=35), 7645.0),
    ]
    aapl_intraday = [_bar(_day(0), 253.5, 80_000.0)]

    async def _batch(symbols: list[str], timeframe: str = "1Day", days: int = 12):
        result: dict[str, list[StockBar]] = {}
        if timeframe == "5Min":
            for sym in symbols:
                if sym == "SPX":
                    result["SPX"] = spx_intraday
                elif sym == "AAPL":
                    result["AAPL"] = aapl_intraday
            return result
        for sym in symbols:
            if sym == "SPX":
                result["SPX"] = spx_daily
            elif sym == "AAPL":
                result["AAPL"] = aapl_daily
        return result

    provider.aget_stock_bars_batch = _batch
    provider.aget_quotes = AsyncMock(return_value={})
    return provider


@pytest.fixture()
def test_client():
    from fastapi.testclient import TestClient

    from api.main import app

    with TestClient(app, raise_server_exceptions=True) as client:
        yield client


def test_index_symbol_populates_a_quote_row(
    test_client, tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    provider = _make_provider()
    monkeypatch.setattr("api.watchlist_routes.get_market_data_provider", lambda: provider)
    monkeypatch.setattr("api.watchlist_routes._market_session", lambda: "regular")
    monkeypatch.setattr("api.main.market_hub.apply_extended", AsyncMock())
    monkeypatch.setenv("VOLUME_PROFILE_DIR", str(tmp_path))

    resp = test_client.get("/api/watchlist/market?symbols=SPX,AAPL")
    assert resp.status_code == 200
    quotes = resp.json()["quotes"]

    # The bug: SPX was simply absent from this map.
    assert "SPX" in quotes
    spx = quotes["SPX"]
    assert spx["price"] == pytest.approx(7642.5)
    # Change % is vs the PRIOR session's close (day-1), not today's own bar.
    assert spx["change_pct"] == pytest.approx(
        round((7642.5 - 7663.43) / 7663.43 * 100, 2)
    )
    assert spx["prev_close"] == pytest.approx(7663.43)
    assert spx["day_high"] == pytest.approx(7647.5)
    assert spx["day_low"] == pytest.approx(7636.5)
    assert spx["sparkline"][-1] == pytest.approx(7642.5)
    assert spx["intraday"] == [7640.0, 7645.0]
    assert spx["market_session"] == "regular"
    # A cash index has no fundamentals / ext session; those stay None, never invented.
    for field in ("pe", "eps", "div_yield", "market_cap", "ext_price", "ext_change_pct"):
        assert spx[field] is None, f"Expected {field}=None for SPX, got {spx[field]}"
    # Volume is genuinely 0 on index candles (Schwab reports none) and RVOL needs a
    # volume profile, so both are absent rather than fabricated.
    assert spx["volume"] == pytest.approx(0.0)
    assert spx["rvol"] is None

    # The equity next to it is untouched.
    assert "AAPL" in quotes
    aapl = quotes["AAPL"]
    assert aapl["price"] == pytest.approx(254.0)
    assert aapl["volume"] == pytest.approx(0.0)


def test_index_never_schedules_a_volume_profile_build(
    test_client, tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """SPX candles carry no volume, so a profile can never form — scheduling one
    every poll would just re-ask Schwab forever."""
    provider = _make_provider()
    monkeypatch.setattr("api.watchlist_routes.get_market_data_provider", lambda: provider)
    monkeypatch.setattr("api.watchlist_routes._market_session", lambda: "regular")
    monkeypatch.setattr("api.main.market_hub.apply_extended", AsyncMock())
    monkeypatch.setenv("VOLUME_PROFILE_DIR", str(tmp_path))

    scheduled: list[str] = []
    monkeypatch.setattr(
        "api.watchlist_routes._schedule_profile_build",
        lambda provider, symbol, *, session="rth": scheduled.append(symbol),
    )
    monkeypatch.setattr("api.watchlist_routes.load_profile", lambda sym: None)

    resp = test_client.get("/api/watchlist/market?symbols=SPX,AAPL")
    assert resp.status_code == 200
    assert scheduled == ["AAPL"]
