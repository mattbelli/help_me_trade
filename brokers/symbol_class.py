"""Single source of truth for per-asset-class symbol routing.

Both the REST hybrid provider (`brokers.hybrid_market_data`) and the live-stream
hybrid hub (`brokers.hybrid_market_stream`) classify every symbol through the SAME
`classify_symbol` so routing can never diverge between the two seams.

Routing target today (Alpaca Algo Trader Plus SIP + Schwab futures):
  future  -> Schwab   (Alpaca has no futures)
  index   -> Schwab   ($SPX, $NDX, $VIX — cash indices; Alpaca has none)
  crypto  -> Alpaca   (SIP crypto; stream is an extension point — see hybrid_market_stream)
  option  -> Alpaca   (OPRA; extension point — not wired this round)
  equity  -> Alpaca   (SIP consolidated tape; ETFs are indistinguishable, same feed)

Cash indices have TWO spellings in play: the vendor's ``$SPX`` and the bare
``SPX`` the watchlist/board store. Both classify as ``index``; ``vendor_symbol``
translates to the vendor spelling at the request boundary.
"""

from __future__ import annotations

import re

SymbolClass = str  # "future" | "index" | "crypto" | "option" | "equity"

# OSI/OCC option contract: 1-6 char root, 6-digit YYMMDD, C/P, 8-digit strike
# (strike * 1000, zero-padded). e.g. AAPL240119C00190000, SPY251219P00450000.
_OPTION_RE = re.compile(r"^[A-Z]{1,6}\d{6}[CP]\d{8}$")


# Classes only Schwab carries — the one routing predicate every seam shares.
SCHWAB_CLASSES = frozenset({"future", "index"})

# Cash indices that Alpaca cannot serve (its /v2/stocks/<sym>/bars endpoint 400s
# "invalid symbol: $SPX") and that Schwab spells with a leading "$". The bare
# spelling is what the watchlist, board and chart store — typing "SPX" is the
# natural thing to do, and it used to classify as an equity, route to Alpaca, get
# no bars and silently drop out of the watchlist quote payload (2026-10-23).
INDEX_ALIASES: dict[str, str] = {
    "SPX": "$SPX",
    "NDX": "$NDX",
    "VIX": "$VIX",
    "RUT": "$RUT",
    "XSP": "$XSP",
    "DJX": "$DJX",
    "BXN": "$BXN",
    "OEX": "$OEX",
}


def vendor_symbol(sym: str) -> str:
    """The spelling the data vendor needs for *sym*.

    Bare cash-index names get Schwab's ``$`` prefix; everything else (futures,
    equities, crypto pairs, OSI options) passes through untouched.
    """
    s = str(sym).strip().upper()
    return INDEX_ALIASES.get(s, s)


def classify_symbol(sym: str) -> SymbolClass:
    """Classify *sym* into one of future / index / crypto / option / equity.

    Order matters (first match wins):
      1. future — leading slash (/ESU25, /CL). Checked FIRST so a slash-prefixed
         future never falls into the crypto "contains a slash" rule.
      2. index — a "$" cash-index name ($SPX) or a bare name in INDEX_ALIASES
         (SPX, NDX, VIX …) — Alpaca carries neither.
      3. crypto — an internal slash (BTC/USD, ETH/USD) but no leading slash.
      4. option — a full OSI/OCC contract symbol.
      5. equity — everything else (incl. ETFs; Alpaca doesn't distinguish).
    """
    s = str(sym).strip().upper()
    if s.startswith("/"):
        return "future"
    if s.startswith("$") or s in INDEX_ALIASES:
        return "index"
    if "/" in s:
        return "crypto"
    if _OPTION_RE.match(s):
        return "option"
    return "equity"


def rest_provider_for(sym: str) -> str:
    """Return the REST market-data provider name ('schwab' | 'alpaca') for *sym*.

    Futures and cash indices are Schwab-routed; every other class (equity,
    crypto, option) sources REST bars/quotes from Alpaca SIP.
    """
    return "schwab" if classify_symbol(sym) in SCHWAB_CLASSES else "alpaca"
