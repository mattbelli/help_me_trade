"""A never-priced hub row must not reach clients as a quote frame.

2026-11-05: the watchlist's SPX row flipped between 0% and its real change. Bare
"SPX" is REST-only, so the ext poll created a default QuoteState (price 0.0) and
broadcast it; clients took the 0 as real until the next REST poll corrected it.
"""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

from brokers.market_stream import BaseMarketHub, QuoteState


def _hub_with_client(symbol: str) -> tuple[BaseMarketHub, AsyncMock]:
    hub = BaseMarketHub()
    ws = AsyncMock()
    hub._clients[ws] = {symbol}
    return hub, ws


def test_ext_poll_on_a_new_symbol_sends_no_frame():
    hub, ws = _hub_with_client("SPX")
    asyncio.run(
        hub.apply_extended(
            "SPX", ext_price=None, ext_change_pct=None, market_session="regular"
        )
    )
    assert hub._quotes["SPX"].price == 0.0  # the row exists, unpriced
    ws.send_json.assert_not_awaited()


def test_ext_price_alone_does_not_send_a_zero_price():
    hub, ws = _hub_with_client("SPX")
    hub._quotes["SPX"] = QuoteState(ext_price=7400.0, market_session="post")
    asyncio.run(hub._do_broadcast_quote("SPX"))
    ws.send_json.assert_not_awaited()


def test_priced_row_still_broadcasts():
    hub, ws = _hub_with_client("AAPL")
    hub._quotes["AAPL"] = QuoteState(price=200.0, change_pct=1.5)
    asyncio.run(hub._do_broadcast_quote("AAPL"))
    frame = ws.send_json.await_args.args[0]
    assert (frame["type"], frame["symbol"]) == ("quote", "AAPL")
    assert (frame["price"], frame["change_pct"]) == (200.0, 1.5)
