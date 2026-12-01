"""HybridMarketData — per-symbol REST routing, batch partition+merge, deny-by-default.

Hermetic: children are hand-rolled fakes; no Alpaca/Schwab/network.
"""

from __future__ import annotations

import pytest

from brokers.errors import BrokerError
from brokers.factory import _create_market_data_provider
from brokers.hybrid_market_data import HybridMarketData


class _FakeChild:
    def __init__(self, name: str) -> None:
        self.name = name
        self.batch_calls: list[list[str]] = []
        self.single_calls: list[str] = []
        self.quote_calls: list[list[str]] = []
        self.crypto_batch_calls: list[list[str]] = []
        self.crypto_range_calls: list[str] = []
        self.crypto_latest_calls: list[str] = []
        self.ext_quote_calls: list[list[str]] = []
        self.ext_not_before: list[object] = []

    async def aget_stock_bars(self, symbol, *, timeframe="1Day", days=180, extended_hours=False):
        self.single_calls.append(symbol)
        return [f"{self.name}:{symbol}"]

    async def aget_stock_bars_batch(self, symbols, *, timeframe="1Day", days=12):
        self.batch_calls.append(list(symbols))
        return {s: [f"{self.name}:{s}"] for s in symbols}

    async def aget_crypto_bars_range(self, symbol, *, timeframe="1Day", start=None, end=None):
        self.crypto_range_calls.append(symbol)
        return [f"{self.name}:crypto:{symbol}"]

    async def aget_crypto_bars_latest(self, symbol, *, timeframe="1Day", limit=300, before=None):
        self.crypto_latest_calls.append(symbol)
        return [f"{self.name}:crypto:{symbol}"], True

    async def aget_crypto_bars_batch(self, symbols, *, timeframe="1Day", days=12):
        self.crypto_batch_calls.append(list(symbols))
        return {s: [f"{self.name}:crypto:{s}"] for s in symbols}

    async def aget_ext_quotes(self, symbols, *, feed=None, not_before=None):
        self.ext_quote_calls.append((list(symbols), feed))
        self.ext_not_before.append(not_before)
        return {
            s: {"ext_last": 100.0, "ext_change_pct": 1.5}
            for s in symbols
        }

    async def aget_quotes(self, symbols):
        self.quote_calls.append(list(symbols))
        return {
            s: {
                "src": self.name,
                "pe_ratio": 25.0,
                "total_volume": 1_000_000,
            }
            for s in symbols
        }


def _hybrid() -> tuple[HybridMarketData, _FakeChild, _FakeChild]:
    alpaca = _FakeChild("alpaca")
    schwab = _FakeChild("schwab")
    return HybridMarketData(alpaca=alpaca, schwab=schwab), alpaca, schwab


@pytest.mark.asyncio
async def test_batch_partitions_and_merges() -> None:
    hybrid, alpaca, schwab = _hybrid()
    out = await hybrid.aget_stock_bars_batch(["AAPL", "SPY", "/ESU25", "/NQZ25"])

    # Each child saw ONLY its own slice.
    assert alpaca.batch_calls == [["AAPL", "SPY"]]
    assert schwab.batch_calls == [["/ESU25", "/NQZ25"]]
    # Merged result covers all four with the right provenance.
    assert set(out) == {"AAPL", "SPY", "/ESU25", "/NQZ25"}
    assert out["AAPL"] == ["alpaca:AAPL"]
    assert out["/ESU25"] == ["schwab:/ESU25"]


@pytest.mark.asyncio
async def test_batch_all_equities_never_touches_schwab() -> None:
    hybrid, alpaca, schwab = _hybrid()
    await hybrid.aget_stock_bars_batch(["AAPL", "SPY", "QQQ"])
    assert alpaca.batch_calls == [["AAPL", "SPY", "QQQ"]]
    assert schwab.batch_calls == []


@pytest.mark.asyncio
async def test_single_bar_routes_per_symbol() -> None:
    hybrid, alpaca, schwab = _hybrid()
    assert await hybrid.aget_stock_bars("SPY") == ["alpaca:SPY"]
    assert await hybrid.aget_stock_bars("/ESU25") == ["schwab:/ESU25"]
    assert alpaca.single_calls == ["SPY"]
    assert schwab.single_calls == ["/ESU25"]


@pytest.mark.asyncio
async def test_quotes_route_equities_to_alpaca_drop_futures(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Pin a daytime session so the ext feed is the default (None), not overnight.
    monkeypatch.setattr(
        "brokers.hybrid_market_data.market_session", lambda: "regular"
    )
    hybrid, alpaca, schwab = _hybrid()
    out = await hybrid.aget_quotes(["AAPL", "/ESU25", "SPY"])
    # Extended price from Alpaca SIP; Schwab only for supplemental fields.
    assert alpaca.ext_quote_calls == [(["AAPL", "SPY"], None)]
    assert schwab.quote_calls == [["AAPL", "SPY"]]
    assert alpaca.quote_calls == []
    assert set(out) == {"AAPL", "SPY"}
    assert out["AAPL"]["ext_last"] == 100.0
    assert out["AAPL"]["ext_change_pct"] == 1.5
    assert out["AAPL"]["pe_ratio"] == 25.0
    assert out["AAPL"]["total_volume"] == 1_000_000


@pytest.mark.asyncio
async def test_quotes_survive_schwab_outage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Regression: 2026-07-08 Schwab OAuth death must not blank equity ext prices."""
    monkeypatch.setattr(
        "brokers.hybrid_market_data.market_session", lambda: "regular"
    )
    hybrid, alpaca, schwab = _hybrid()

    async def _schwab_boom(symbols):
        schwab.quote_calls.append(list(symbols))
        raise BrokerError("Schwab token stale")

    schwab.aget_quotes = _schwab_boom  # type: ignore[method-assign]

    out = await hybrid.aget_quotes(["AAPL", "MSFT"])
    assert alpaca.ext_quote_calls == [(["AAPL", "MSFT"], None)]
    assert schwab.quote_calls == [["AAPL", "MSFT"]]
    assert out["AAPL"]["ext_last"] == 100.0
    assert out["AAPL"]["ext_change_pct"] == 1.5
    assert out["MSFT"]["ext_last"] == 100.0
    assert "pe_ratio" not in out["AAPL"]  # Schwab leg failed — no supplemental merge


@pytest.mark.asyncio
async def test_quotes_only_futures_short_circuits() -> None:
    hybrid, alpaca, schwab = _hybrid()
    assert await hybrid.aget_quotes(["/ESU25", "/NQZ25"]) == {}
    assert schwab.quote_calls == []
    assert alpaca.ext_quote_calls == []


class _RaisingChild(_FakeChild):
    async def aget_stock_bars_batch(self, symbols, *, timeframe="1Day", days=12):
        raise BrokerError("Schwab WAF cooldown active")


@pytest.mark.asyncio
async def test_batch_faults_isolate_partial_serve() -> None:
    # A Schwab (futures) failure must NOT discard the already-fetched equity bars
    # or propagate — the whole watchlist would 502 + retry-storm otherwise.
    alpaca = _FakeChild("alpaca")
    schwab = _RaisingChild("schwab")
    hybrid = HybridMarketData(alpaca=alpaca, schwab=schwab)
    out = await hybrid.aget_stock_bars_batch(["AAPL", "SPY", "/ESU25"])
    assert set(out) == {"AAPL", "SPY"}  # equities served
    assert "/ESU25" not in out  # futures leg failed → skipped, not fatal
    assert out["AAPL"] == ["alpaca:AAPL"]


@pytest.mark.asyncio
async def test_batch_partitions_crypto_to_its_own_endpoint() -> None:
    # A slashed pair 400s the stock endpoint, so crypto goes to the Alpaca child's
    # crypto batch — never its stock batch. Options are still a documented gap.
    hybrid, alpaca, schwab = _hybrid()
    out = await hybrid.aget_stock_bars_batch(
        ["AAPL", "BTC/USD", "ETH/USD", "AAPL240119C00190000", "/ESU25"]
    )
    assert alpaca.batch_calls == [["AAPL"]]  # stock endpoint: equity only
    assert alpaca.crypto_batch_calls == [["BTC/USD", "ETH/USD"]]
    assert schwab.batch_calls == [["/ESU25"]]
    assert set(out) == {"AAPL", "BTC/USD", "ETH/USD", "/ESU25"}
    assert out["BTC/USD"] == ["alpaca:crypto:BTC/USD"]
    assert "AAPL240119C00190000" not in out


@pytest.mark.asyncio
async def test_crypto_batch_leg_faults_isolate() -> None:
    hybrid, alpaca, schwab = _hybrid()

    async def _boom(symbols, *, timeframe="1Day", days=12):
        raise BrokerError("crypto endpoint down")

    alpaca.aget_crypto_bars_batch = _boom  # type: ignore[method-assign]
    out = await hybrid.aget_stock_bars_batch(["AAPL", "BTC/USD"])
    assert set(out) == {"AAPL"}  # equities still served


@pytest.mark.asyncio
async def test_single_crypto_routes_to_alpaca_crypto_bars() -> None:
    hybrid, alpaca, schwab = _hybrid()
    assert await hybrid.aget_stock_bars("BTC/USD") == ["alpaca:crypto:BTC/USD"]
    assert alpaca.crypto_range_calls == ["BTC/USD"]
    assert alpaca.single_calls == []  # never the stock endpoint
    assert schwab.single_calls == []


@pytest.mark.asyncio
async def test_crypto_range_and_latest_route_to_crypto_methods() -> None:
    from datetime import UTC, datetime

    hybrid, alpaca, schwab = _hybrid()
    bars = await hybrid.aget_stock_bars_range(
        "BTC/USD",
        timeframe="1Min",
        start=datetime(2026, 8, 20, tzinfo=UTC),
        end=datetime(2026, 8, 21, tzinfo=UTC),
        extended_hours=True,
    )
    assert bars == ["alpaca:crypto:BTC/USD"]
    latest, has_more = await hybrid.aget_stock_bars_latest(
        "BTC/USD", timeframe="1Min", limit=50, extended_hours=True
    )
    assert latest == ["alpaca:crypto:BTC/USD"] and has_more is True
    assert alpaca.crypto_range_calls == ["BTC/USD"]
    assert alpaca.crypto_latest_calls == ["BTC/USD"]
    assert alpaca.single_calls == []


@pytest.mark.asyncio
async def test_options_still_return_empty_without_touching_children() -> None:
    hybrid, alpaca, schwab = _hybrid()
    occ = "AAPL240119C00190000"
    assert await hybrid.aget_stock_bars(occ) == []
    assert await hybrid.aget_stock_bars_latest(occ) == ([], False)
    assert alpaca.single_calls == [] and alpaca.crypto_range_calls == []
    assert schwab.single_calls == []


@pytest.mark.asyncio
async def test_quotes_drop_crypto_there_is_no_ext_session() -> None:
    hybrid, alpaca, schwab = _hybrid()
    assert await hybrid.aget_quotes(["BTC/USD"]) == {}


@pytest.mark.asyncio
async def test_bare_index_symbols_route_to_schwab_unchanged() -> None:
    """"SPX" (what the watchlist stores) is an index → Schwab, not Alpaca.

    Regression 2026-10-23: bare SPX classified as equity, went to Alpaca, which
    400s "invalid symbol: $SPX" — so the row came back with no price at all. The
    requested spelling stays intact through the hybrid (the Schwab child does the
    "$SPX" translation), so the watchlist can still key its quote map by "SPX".
    """
    hybrid, alpaca, schwab = _hybrid()
    out = await hybrid.aget_stock_bars_batch(["SPX", "NDX", "AAPL"])

    assert alpaca.batch_calls == [["AAPL"]]
    assert schwab.batch_calls == [["SPX", "NDX"]]
    assert out["SPX"] == ["schwab:SPX"]
    assert out["NDX"] == ["schwab:NDX"]

    # Single-symbol path (the chart's /api/bars) routes the same way.
    assert await hybrid.aget_stock_bars("SPX") == ["schwab:SPX"]
    assert "SPX" not in alpaca.single_calls


@pytest.mark.asyncio
async def test_quotes_exclude_indices_no_extended_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A cash index has no pre/post/overnight session — no ext-quote leg for it."""
    monkeypatch.setattr("brokers.hybrid_market_data.market_session", lambda: "regular")
    hybrid, alpaca, schwab = _hybrid()
    out = await hybrid.aget_quotes(["SPX", "AAPL"])
    assert set(out) == {"AAPL"}
    # The ext-quote leg saw only the equity — an index has no pre/post/overnight price.
    assert alpaca.ext_quote_calls == [(["AAPL"], None)]
    assert schwab.quote_calls == [["AAPL"]]


def test_deny_by_default_when_alpaca_unconfigured(monkeypatch) -> None:
    monkeypatch.setattr(
        "brokers.factory.broker_is_configured", lambda name: False
    )
    with pytest.raises(BrokerError, match="Hybrid market data requires Alpaca"):
        _create_market_data_provider("hybrid")


def test_factory_builds_hybrid_when_alpaca_configured(monkeypatch) -> None:
    monkeypatch.setattr(
        "brokers.factory.broker_is_configured", lambda name: name == "alpaca"
    )
    provider = _create_market_data_provider("hybrid")
    assert isinstance(provider, HybridMarketData)


def test_alpaca_parse_ext_quote_snapshot_post_market() -> None:
    from brokers.alpaca import AlpacaAdapter

    adapter = AlpacaAdapter(
        base_url="https://paper-api.alpaca.markets",
        key_id="test-key",
        secret="test-secret",
    )
    snap = {
        "latestTrade": {"p": 195.5, "t": "2026-07-08T21:00:00Z"},
        "latestQuote": {"bp": 195.4, "ap": 195.6, "t": "2026-07-08T21:00:00Z"},
        "dailyBar": {
            "t": "2026-07-08T04:00:00Z",
            "o": 190.0,
            "h": 196.0,
            "l": 189.0,
            "c": 194.0,
            "v": 1_000_000,
        },
        "prevDailyBar": {
            "t": "2026-07-07T04:00:00Z",
            "o": 188.0,
            "h": 192.0,
            "l": 187.0,
            "c": 190.0,
            "v": 900_000,
        },
    }
    parsed = adapter._parse_ext_quote_snapshot(snap)
    assert parsed is not None
    assert parsed["ext_last"] == 195.5
    # Post-market move vs today's RTH close (194.0), not prev (190.0).
    assert parsed["ext_change_pct"] == round((195.5 - 194.0) / 194.0 * 100, 2)


@pytest.mark.asyncio
async def test_overnight_quotes_use_boats_feed_on_paid_tier(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    hybrid, alpaca, _schwab = _hybrid()
    monkeypatch.setattr(
        "brokers.hybrid_market_data.market_session", lambda: "overnight"
    )
    monkeypatch.setattr(
        "brokers.hybrid_market_data._overnight_quote_feed", lambda _a: "boats"
    )
    monkeypatch.setattr(
        "brokers.hybrid_market_data._overnight_delayed", lambda _a: False
    )

    await hybrid.aget_quotes(["AAPL"])

    assert alpaca.ext_quote_calls == [(["AAPL"], "boats")]


@pytest.mark.asyncio
async def test_overnight_quotes_use_overnight_feed_and_delayed_flag_on_free(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    hybrid, alpaca, _schwab = _hybrid()
    monkeypatch.setattr(
        "brokers.hybrid_market_data.market_session", lambda: "overnight"
    )
    monkeypatch.setattr(
        "brokers.hybrid_market_data._overnight_quote_feed",
        lambda _a: "overnight",
    )
    monkeypatch.setattr(
        "brokers.hybrid_market_data._overnight_delayed", lambda _a: True
    )

    out = await hybrid.aget_quotes(["AAPL"])

    assert alpaca.ext_quote_calls == [(["AAPL"], "overnight")]
    assert out["AAPL"]["overnight_delayed"] is True


@pytest.mark.asyncio
async def test_overnight_quotes_fallback_to_default_feed_when_overnight_empty(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    hybrid, alpaca, _schwab = _hybrid()

    async def _empty_then_default(symbols, *, feed=None, not_before=None):
        alpaca.ext_quote_calls.append((list(symbols), feed))
        if feed == "boats":
            return {}
        return {s: {"ext_last": 99.0, "ext_change_pct": 0.5} for s in symbols}

    alpaca.aget_ext_quotes = _empty_then_default  # type: ignore[method-assign]
    monkeypatch.setattr(
        "brokers.hybrid_market_data.market_session", lambda: "overnight"
    )
    monkeypatch.setattr(
        "brokers.hybrid_market_data._overnight_quote_feed", lambda _a: "boats"
    )
    monkeypatch.setattr(
        "brokers.hybrid_market_data._overnight_delayed", lambda _a: False
    )

    out = await hybrid.aget_quotes(["AAPL"])

    assert alpaca.ext_quote_calls == [
        (["AAPL"], "boats"),
        (["AAPL"], None),
    ]
    assert out["AAPL"]["ext_last"] == 99.0


@pytest.mark.asyncio
async def test_overnight_passes_staleness_guard_to_alpaca(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Overnight must carry a not_before cutoff; the daytime path must not."""
    hybrid, alpaca, _schwab = _hybrid()
    monkeypatch.setattr(
        "brokers.hybrid_market_data.market_session", lambda: "overnight"
    )
    monkeypatch.setattr(
        "brokers.hybrid_market_data._overnight_quote_feed", lambda _a: "boats"
    )
    monkeypatch.setattr(
        "brokers.hybrid_market_data._overnight_delayed", lambda _a: False
    )

    await hybrid.aget_quotes(["AAPL"])
    assert alpaca.ext_not_before[0] is not None

    hybrid2, alpaca2, _s2 = _hybrid()
    monkeypatch.setattr("brokers.hybrid_market_data.market_session", lambda: "post")
    await hybrid2.aget_quotes(["AAPL"])
    assert alpaca2.ext_not_before == [None]


@pytest.mark.asyncio
async def test_overnight_fallback_is_per_symbol_not_all_or_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A mixed watchlist: AAPL trades overnight, NTSK does not. NTSK's stale
    print is dropped by the guard, so only NTSK falls back to the default feed —
    AAPL must keep its genuine overnight price."""
    hybrid, alpaca, _schwab = _hybrid()

    async def _ext(symbols, *, feed=None, not_before=None):
        alpaca.ext_quote_calls.append((list(symbols), feed))
        if feed == "boats":
            # NTSK's ghost print was rejected by the staleness guard.
            return {"AAPL": {"ext_last": 200.0, "ext_change_pct": 0.4}}
        return {s: {"ext_last": 14.44, "ext_change_pct": 1.22} for s in symbols}

    alpaca.aget_ext_quotes = _ext  # type: ignore[method-assign]
    monkeypatch.setattr(
        "brokers.hybrid_market_data.market_session", lambda: "overnight"
    )
    monkeypatch.setattr(
        "brokers.hybrid_market_data._overnight_quote_feed", lambda _a: "boats"
    )
    monkeypatch.setattr(
        "brokers.hybrid_market_data._overnight_delayed", lambda _a: False
    )

    out = await hybrid.aget_quotes(["AAPL", "NTSK"])

    assert alpaca.ext_quote_calls == [
        (["AAPL", "NTSK"], "boats"),
        (["NTSK"], None),
    ]
    assert out["AAPL"]["ext_last"] == 200.0
    assert out["NTSK"]["ext_last"] == 14.44


@pytest.mark.asyncio
async def test_overnight_ext_change_pct_recomputed_from_regular_close(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Overnight the boats snapshot's dailyBar ≈ the latest trade, so aget_ext_quotes
    returns ext_change_pct ≈ 0. Hybrid must recompute the overnight move against the
    real regular close (regular_last), not pass the ~0 through."""
    monkeypatch.setattr(
        "brokers.hybrid_market_data.market_session", lambda: "overnight"
    )
    monkeypatch.setattr(
        "brokers.hybrid_market_data._overnight_quote_feed", lambda _a: "boats"
    )
    monkeypatch.setattr(
        "brokers.hybrid_market_data._overnight_delayed", lambda _a: False
    )
    hybrid, alpaca, schwab = _hybrid()

    async def _ext(symbols, *, feed=None, not_before=None):
        alpaca.ext_quote_calls.append((list(symbols), feed))
        return {s: {"ext_last": 100.0, "ext_change_pct": 0.0} for s in symbols}

    async def _schwab_quotes(symbols):
        schwab.quote_calls.append(list(symbols))
        return {s: {"regular_last": 98.0, "prev_close": 90.0} for s in symbols}

    alpaca.aget_ext_quotes = _ext  # type: ignore[method-assign]
    schwab.aget_quotes = _schwab_quotes  # type: ignore[method-assign]

    out = await hybrid.aget_quotes(["AAPL"])
    # Recomputed vs regular_last (98.0) — not the ~0 input, not prev_close (90.0).
    assert out["AAPL"]["ext_change_pct"] == round((100.0 - 98.0) / 98.0 * 100.0, 2)
    assert out["AAPL"]["ext_last"] == 100.0
