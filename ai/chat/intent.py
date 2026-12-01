"""Detect user intent for chat tool auto-enable and prompt supplements."""

from __future__ import annotations

import re

_ORDER_INTENT = re.compile(
    r"\b(buy|sell|purchase|short)\b[\s\S]{0,80}\b(shares?|stock|stocks|position|call|put|contract|contracts)\b",
    re.IGNORECASE,
)
_ORDER_INTENT_TICKER = re.compile(
    r"\b(buy|sell|purchase|short)\b[\s\S]{0,40}\b[A-Za-z]{1,5}\b",
    re.IGNORECASE,
)
_ORDER_INTENT_EXPLICIT = re.compile(
    r"\b(propose|place|submit)\s+(an?\s+)?(paper\s+)?order\b",
    re.IGNORECASE,
)
_ORDER_FOR_SHARES = re.compile(
    r"\b(?:place\s+(?:an?\s+)?order|order)\s+for\s+\d+\s+[A-Za-z]{1,5}\s+shares?\b",
    re.IGNORECASE,
)
_OPT_NOUN = r"(?:calls?|puts?|contracts?|options?|\d+(?:\.\d+)?\s*[cp])"
_ORDER_OPTION_ACTION = re.compile(
    rf"\b(?:buy|sell|purchase|short|roll|trim|propose|place|submit)\b[\s\S]{{0,80}}\b{_OPT_NOUN}\b",
    re.IGNORECASE,
)
_ORDER_OPTION_OPEN_CLOSE = re.compile(
    r"\b(?:(?:buy|sell)\s+to\s+(?:open|close)"
    rf"|close\s+(?:out\s+)?(?:my|the|all|\d+)\b[\s\S]{{0,60}}\b(?:positions?|{_OPT_NOUN})"
    rf"|open\s+(?:a|an|\d+)\b[\s\S]{{0,60}}\b{_OPT_NOUN})\b",
    re.IGNORECASE,
)


def looks_like_order_intent(user_text: str) -> bool:
    text = (user_text or "").strip()
    if not text:
        return False
    return bool(
        _ORDER_INTENT.search(text)
        or _ORDER_INTENT_TICKER.search(text)
        or _ORDER_INTENT_EXPLICIT.search(text)
        or _ORDER_FOR_SHARES.search(text)
        or _ORDER_OPTION_ACTION.search(text)
        or _ORDER_OPTION_OPEN_CLOSE.search(text)
    )


def order_intent_prompt_block(user_text: str) -> str:
    if not looks_like_order_intent(user_text):
        return ""
    return (
        "\n\nORDER REQUEST (this turn):\n"
        "- Call propose_order immediately with symbol, side, qty, and order_type "
        "(market or limit only).\n"
        "- For options: propose a LIMIT order with limit_price = per-share premium; "
        "specify option_underlying, option_expiration (YYYY-MM-DD), option_strike, "
        "option_right (C|P). Long-only: buy-to-open a long call/put, or sell-to-close "
        "a held long; never sell-to-open or naked. Recognize \"sell to close\", "
        "\"close my position/calls/puts\".\n"
        "- For option bid/ask or pricing context, call get_option_quote first — never web_search "
        "for quotes. If no live quote is returned, tell the user to pick a limit from their "
        "broker's option chain.\n"
        "- Do NOT narrate the tool or write fake calls like "
        "[Calling propose_order...] or \"Let me propose the order now\".\n"
        "- The approval card is the UI — minimal text before the tool call.\n"
        "- market-on-open / MOO / at-open are not supported; use order_type=market "
        "and mention the MOO limitation in one sentence only after the tool runs.\n"
    )
