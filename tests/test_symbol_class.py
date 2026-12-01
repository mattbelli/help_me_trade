"""Truth table for the shared per-asset-class router used by both hybrid seams."""

from __future__ import annotations

import pytest

from brokers.symbol_class import classify_symbol, rest_provider_for, vendor_symbol


@pytest.mark.parametrize(
    ("sym", "expected"),
    [
        # future — leading slash, checked BEFORE the crypto "contains /" rule.
        ("/ES", "future"),
        ("/ESU25", "future"),
        ("/CL", "future"),
        ("/nqz25", "future"),  # lower-case normalizes
        # crypto — internal slash, no leading slash.
        ("BTC/USD", "crypto"),
        ("ETH/USD", "crypto"),
        # index — Schwab's "$" cash-index names (Alpaca carries none).
        ("$SPX", "index"),
        ("$ndx", "index"),
        # option — full OSI/OCC contract.
        ("AAPL240119C00190000", "option"),
        ("SPY251219P00450000", "option"),
        # equity — everything else, incl. ETFs and dotted tickers.
        ("SPY", "equity"),
        ("AAPL", "equity"),
        ("BRK.B", "equity"),
        # The BARE spelling users type into the watchlist is an index too
        # (2026-10-23: it classified as equity, so it routed to Alpaca, got no
        # bars, and vanished from the watchlist quote payload).
        ("SPX", "index"),
        ("spx", "index"),
        ("NDX", "index"),
        ("VIX", "index"),
        ("RUT", "index"),
        ("XSP", "index"),
        # A weekly index ROOT is not a quotable cash index (Schwab has no "$SPXW"
        # quote) — only the settled index names ride the alias map.
        ("SPXW", "equity"),
    ],
)
def test_classify_truth_table(sym: str, expected: str) -> None:
    assert classify_symbol(sym) == expected


def test_future_and_crypto_do_not_collide() -> None:
    # /ES has a slash but it's LEADING → future wins (rule 1 before rule 2).
    assert classify_symbol("/ES") == "future"
    # BTC/USD has a slash that is NOT leading → crypto.
    assert classify_symbol("BTC/USD") == "crypto"


@pytest.mark.parametrize(
    ("sym", "provider"),
    [
        ("/ESU25", "schwab"),
        ("$SPX", "schwab"),
        ("SPX", "schwab"),
        ("NDX", "schwab"),
        ("SPY", "alpaca"),
        ("BTC/USD", "alpaca"),
        ("AAPL240119C00190000", "alpaca"),
    ],
)
def test_rest_provider_routing(sym: str, provider: str) -> None:
    assert rest_provider_for(sym) == provider


@pytest.mark.parametrize(
    ("sym", "expected"),
    [
        # Bare cash index → Schwab's "$" spelling (its price history returns an
        # empty candle list for the bare form, which is what blanked SPX).
        ("SPX", "$SPX"),
        (" spx ", "$SPX"),
        ("NDX", "$NDX"),
        ("VIX", "$VIX"),
        # Already vendor-spelled → unchanged (never double-prefixed).
        ("$SPX", "$SPX"),
        # Everything else passes through untouched.
        ("SPY", "SPY"),
        ("/ESU25", "/ESU25"),
        ("BTC/USD", "BTC/USD"),
        ("AAPL240119C00190000", "AAPL240119C00190000"),
    ],
)
def test_vendor_symbol(sym: str, expected: str) -> None:
    assert vendor_symbol(sym) == expected
