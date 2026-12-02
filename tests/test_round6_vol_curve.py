"""Round 6 Part 1 — Schwab-backed Cboe vol-curve refresh, backfill, and market-data helpers.

No network anywhere: Schwab clients and broker factory are mocked/monkeypatched.
"""

from __future__ import annotations

import asyncio
import math
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from brokers.errors import BrokerError
from brokers.schwab import SchwabError
from brokers.schwab_market_data import SchwabMarketData
from db.macro import latest_value, series_history
from signals import macro_substrate
from signals.macro_substrate import (
    CBOE_SERIES,
    DEPTH_NOTES,
    SCHWAB_VOL_SYMBOLS,
    _fetch_cboe,
    _fetch_cboe_batch_schwab,
    backfill_cboe_curve,
    refresh_cboe_curve,
    refresh_macro_substrate,
)
from tools import macro_backfill


class _FakeResponse:
    def __init__(self, payload: object, status_code: int = 200) -> None:
        self._payload = payload
        self.status_code = status_code

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")

    def json(self) -> object:
        return self._payload


def _epoch_ms(iso_utc: str) -> int:
    dt = datetime.fromisoformat(iso_utc.replace("Z", "+00:00")).astimezone(UTC)
    return int(dt.timestamp() * 1000)


@pytest.fixture
def macro_db(tmp_path: Path) -> Path:
    return tmp_path / "macro.db"


@pytest.fixture(autouse=True)
def _no_waf_sleep(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep Schwab WAF pacing instant and breaker reset during unit tests."""
    from brokers import schwab_market_data as smd

    monkeypatch.setattr(smd, "_waf_blocked_until", 0.0)
    monkeypatch.setattr(smd, "_MIN_SPACING_S", 0.0)
    monkeypatch.setattr(smd, "_last_request_mono", 0.0)


# ---- SchwabMarketData sync helpers ------------------------------------------


def test_get_raw_quotes_sync_batches_sorted_unique_and_keys_by_requested() -> None:
    client = MagicMock()
    client.get_quotes.return_value = _FakeResponse(
        {
            "$VIX1D": {"quote": {"lastPrice": 14.2, "closePrice": 13.8}},
            "$SKEW": {"quote": {"lastPrice": 142.5, "closePrice": 140.1}},
        }
    )
    provider = SchwabMarketData(client)

    raw = provider.get_raw_quotes_sync(["$SKEW", "$VIX1D", "$SKEW"])

    client.get_quotes.assert_called_once_with(["$SKEW", "$VIX1D"])
    assert set(raw) == {"$VIX1D", "$SKEW"}
    assert raw["$VIX1D"]["quote"]["lastPrice"] == 14.2
    assert raw["$SKEW"]["quote"]["lastPrice"] == 142.5


def test_get_raw_quotes_sync_empty_and_bad_payload() -> None:
    client = MagicMock()
    provider = SchwabMarketData(client)
    assert provider.get_raw_quotes_sync([]) == {}
    client.get_quotes.assert_not_called()

    client.get_quotes.return_value = _FakeResponse(["not", "a", "dict"])
    with pytest.raises(SchwabError, match="Unexpected get_quotes response"):
        provider.get_raw_quotes_sync(["$VIX1D"])


def test_get_daily_close_history_sync_converts_et_dates_filters_and_dedupes() -> None:
    # 2026-12-01 00:00 EST == 2026-12-01T05:00:00Z
    # 2026-12-01 20:30 EST == 2026-12-02T01:30:00Z (would be 2026-12-02 in UTC!)
    # 2026-11-30 00:00 EST == 2026-11-30T05:00:00Z
    client = MagicMock()
    client.get_price_history_every_day.return_value = _FakeResponse(
        {
            "symbol": "$VIX9D",
            "empty": False,
            "candles": [
                {"datetime": _epoch_ms("2026-12-01T05:00:00Z"), "close": 15.10},
                {"datetime": _epoch_ms("2026-11-30T05:00:00Z"), "close": 16.25},
                # Same ET date as 2026-12-01 (20:30 EST -> next UTC day), last wins:
                {"datetime": _epoch_ms("2026-12-02T01:30:00Z"), "close": 15.55},
                # Invalid candles must be skipped cleanly:
                {"datetime": _epoch_ms("2026-11-28T05:00:00Z"), "close": 0.0},
                {"datetime": _epoch_ms("2026-11-27T05:00:00Z"), "close": -1.2},
                {"datetime": _epoch_ms("2026-11-26T05:00:00Z"), "close": float("nan")},
                {"datetime": _epoch_ms("2026-11-25T05:00:00Z"), "close": float("inf")},
                {"datetime": 0, "close": 14.0},
                {"datetime": None, "close": 14.0},
                {"datetime": _epoch_ms("2026-11-24T05:00:00Z"), "close": True},
            ],
        }
    )
    provider = SchwabMarketData(client)

    rows = provider.get_daily_close_history_sync("$VIX9D")

    client.get_price_history_every_day.assert_called_once_with("$VIX9D")
    assert rows == [
        ("2026-11-30", 16.25),
        ("2026-12-01", 15.55),
    ]


def test_get_daily_close_history_sync_empty_and_waf_status(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from brokers import schwab_market_data as smd

    client = MagicMock()
    client.get_price_history_every_day.return_value = _FakeResponse({"empty": True, "candles": []})
    provider = SchwabMarketData(client)
    assert provider.get_daily_close_history_sync("$VIX1D") == []

    # 429 opens the WAF breaker via _waf_check.
    client.get_price_history_every_day.return_value = _FakeResponse({}, status_code=429)
    with pytest.raises(RuntimeError, match="HTTP 429"):
        provider.get_daily_close_history_sync("$VIX1D")
    assert smd._waf_blocked_until > 0.0
    with pytest.raises(BrokerError, match="WAF cooldown"):
        provider.get_raw_quotes_sync(["$VIX1D"])


# ---- macro_substrate Schwab batch refresh -----------------------------------


def test_refresh_cboe_curve_batches_in_one_call_uses_last_price_and_et_date(
    macro_db: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 2026-12-02T01:15:00Z == 2026-12-01 20:15 EST (UTC date is 2026-12-02, ET is 2026-12-01!).
    late_utc_ms = _epoch_ms("2026-12-02T01:15:00Z")
    # 2026-07-17T01:30:00Z == 2026-07-16 21:30 EDT (UTC date is 2026-07-17, ET is 2026-07-16!).
    edt_late_utc_ms = _epoch_ms("2026-07-17T01:30:00Z")

    payload = {
        "$VIX1D": {"quote": {"lastPrice": 12.34, "closePrice": 11.00, "tradeTime": late_utc_ms}},
        "$VIX9D": {"quote": {"lastPrice": 14.56, "closePrice": 13.00, "tradeTime": late_utc_ms}},
        "$VIX6M": {"quote": {"lastPrice": 18.90, "closePrice": 18.10, "tradeTime": late_utc_ms}},
        "$VVIX": {"quote": {"lastPrice": 94.20, "closePrice": 90.00, "tradeTime": late_utc_ms}},
        "$COR1M": {"quote": {"lastPrice": 19.75, "closePrice": 18.00, "tradeTime": late_utc_ms}},
        "$COR3M": {"quote": {"lastPrice": 24.50, "closePrice": 23.00, "tradeTime": late_utc_ms}},
        "$SKEW": {"quote": {"lastPrice": 141.80, "closePrice": 139.00, "tradeTime": edt_late_utc_ms}},
    }
    client = MagicMock()
    client.get_quotes.return_value = _FakeResponse(payload)
    provider = SchwabMarketData(client)

    monkeypatch.setattr("brokers.factory.get_market_data_provider", lambda name=None: provider)

    written = refresh_cboe_curve(db_path=macro_db)

    # ONE single batched Schwab HTTP call for all 7 indices.
    client.get_quotes.assert_called_once()
    assert set(client.get_quotes.call_args.args[0]) == set(SCHWAB_VOL_SYMBOLS.values())
    assert written == {idx: 1 for idx in CBOE_SERIES}

    # lastPrice (NOT closePrice) was stored under America/New_York date (NOT UTC date).
    assert latest_value("VIX1D", db_path=macro_db) == ("2026-12-01", 12.34)
    assert latest_value("VVIX", db_path=macro_db) == ("2026-12-01", 94.20)
    assert latest_value("SKEW", db_path=macro_db) == ("2026-07-16", 141.80)


def test_fetch_cboe_batch_rejects_bad_prices_and_trade_times(
    macro_db: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    good_ms = _epoch_ms("2026-12-01T21:00:00Z")  # 16:00 EST -> 2026-12-01
    payload = {
        "$VIX1D": {"quote": {"lastPrice": 0.0, "closePrice": 15.0, "tradeTime": good_ms}},
        "$VIX9D": {"quote": {"lastPrice": -3.5, "closePrice": 15.0, "tradeTime": good_ms}},
        "$VIX6M": {"quote": {"lastPrice": math.nan, "closePrice": 19.0, "tradeTime": good_ms}},
        "$VVIX": {"quote": {"lastPrice": 95.0, "closePrice": 91.0}},  # missing tradeTime
        "$COR1M": {"quote": {"lastPrice": 20.0, "closePrice": 19.0, "tradeTime": 0}},
        # $COR3M missing entirely from response
        "$SKEW": {"quote": {"lastPrice": 144.0, "closePrice": 140.0, "tradeTime": good_ms}},
    }
    client = MagicMock()
    client.get_quotes.return_value = _FakeResponse(payload)
    provider = SchwabMarketData(client)
    monkeypatch.setattr("brokers.factory.get_market_data_provider", lambda name=None: provider)

    written = refresh_cboe_curve(db_path=macro_db)

    assert written["SKEW"] == 1
    assert latest_value("SKEW", db_path=macro_db) == ("2026-12-01", 144.0)
    for bad in ("VIX1D", "VIX9D", "VIX6M", "VVIX", "COR1M", "COR3M"):
        assert written[bad] == 0
        assert latest_value(bad, db_path=macro_db) is None


def test_fetch_cboe_single_delegates_and_schwab_unavailable_fails_soft(
    macro_db: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def _boom(name: str | None = None) -> object:
        raise BrokerError("Schwab is not configured")

    monkeypatch.setattr("brokers.factory.get_market_data_provider", _boom)

    assert _fetch_cboe_batch_schwab(["VIX1D", "SKEW"]) == {}
    assert _fetch_cboe("VIX1D") == []
    assert refresh_cboe_curve(db_path=macro_db) == {idx: 0 for idx in CBOE_SERIES}
    assert backfill_cboe_curve(db_path=macro_db) == {idx: 0 for idx in CBOE_SERIES}


# ---- backfill_cboe_curve ----------------------------------------------------


def test_backfill_cboe_curve_upserts_and_is_fail_soft_per_index(
    macro_db: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    day1 = _epoch_ms("2026-11-28T05:00:00Z")  # 2026-11-28 ET
    day2 = _epoch_ms("2026-12-01T05:00:00Z")  # 2026-12-01 ET

    def fake_history(symbol: str) -> _FakeResponse:
        if symbol == "$VVIX":
            raise RuntimeError("transient Schwab 500")
        return _FakeResponse(
            {
                "symbol": symbol,
                "empty": False,
                "candles": [
                    {"datetime": day1, "close": 15.0},
                    {"datetime": day2, "close": 16.5},
                ],
            }
        )

    client = MagicMock()
    client.get_price_history_every_day.side_effect = fake_history
    provider = SchwabMarketData(client)
    monkeypatch.setattr("brokers.factory.get_market_data_provider", lambda name=None: provider)

    written = backfill_cboe_curve(db_path=macro_db)

    assert written["VVIX"] == 0
    assert series_history("VVIX", db_path=macro_db) == []
    for idx in CBOE_SERIES:
        if idx == "VVIX":
            continue
        assert written[idx] == 2
        assert series_history(idx, db_path=macro_db) == [
            ("2026-11-28", 15.0),
            ("2026-12-01", 16.5),
        ]


def test_refresh_macro_substrate_offloads_cboe_curve_to_thread(
    macro_db: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    called_via_thread: list[object] = []
    real_to_thread = asyncio.to_thread

    async def spy_to_thread(func, /, *args, **kwargs):
        called_via_thread.append(func)
        return await real_to_thread(func, *args, **kwargs)

    monkeypatch.setattr(macro_substrate.asyncio, "to_thread", spy_to_thread)
    monkeypatch.setattr(macro_substrate, "fetch_fred_csv", lambda *a, **k: [])
    monkeypatch.setattr(macro_substrate, "_fetch_cboe", lambda idx: [(idx, "2026-12-01", 20.0)])
    monkeypatch.setattr(macro_substrate, "refresh_macro_events", lambda **k: {})
    monkeypatch.setattr(macro_substrate, "compute_internals", lambda **k: {})

    written = asyncio.run(refresh_macro_substrate(db_path=macro_db))

    assert written == len(CBOE_SERIES)
    assert macro_substrate.refresh_cboe_curve in called_via_thread


def test_depth_notes_document_short_vs_multiyear_cboe_series() -> None:
    for short_idx in ("VIX1D", "COR1M", "COR3M"):
        assert short_idx in DEPTH_NOTES
        note = DEPTH_NOTES[short_idx].lower()
        assert "forward-only" in note or "short" in note
    for deep_idx in ("VIX9D", "VIX6M", "VVIX", "SKEW"):
        assert deep_idx in DEPTH_NOTES
        note = DEPTH_NOTES[deep_idx].lower()
        assert "multi-year" in note and "schwab" in note


def test_macro_backfill_cli_flags_and_exit_codes(monkeypatch: pytest.MonkeyPatch) -> None:
    all_ok = {idx: 1 for idx in CBOE_SERIES}
    partial = {**all_ok, "COR1M": 0}

    monkeypatch.setattr(macro_backfill, "refresh_cboe_curve", lambda: all_ok)
    monkeypatch.setattr(macro_backfill.sys, "argv", ["macro_backfill.py", "--cboe"])
    assert macro_backfill.main() == 0

    monkeypatch.setattr(macro_backfill, "refresh_cboe_curve", lambda: partial)
    assert macro_backfill.main() == 1

    monkeypatch.setattr(macro_backfill, "backfill_cboe_curve", lambda: {idx: 7 for idx in CBOE_SERIES})
    monkeypatch.setattr(macro_backfill.sys, "argv", ["macro_backfill.py", "--cboe-backfill"])
    assert macro_backfill.main() == 0

    monkeypatch.setattr(macro_backfill, "backfill_cboe_curve", lambda: partial)
    assert macro_backfill.main() == 1
