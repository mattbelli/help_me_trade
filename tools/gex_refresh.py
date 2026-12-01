#!/usr/bin/env python3
"""Snapshot index dealer exposure into the history store. One row per run.

Cron this AFTER the close: Alpaca option quotes are RTH-only and freeze at 16:00
ET, so a post-close run prices the board on the session's closing quotes against
the open interest published that morning — which is the prior session's
positioning, exactly the standard construction and labelled as such in the row.

    .venv/bin/python tools/gex_refresh.py

Exits non-zero when no board could be priced, so a cron wrapper's failure
notification fires instead of the history silently flat-lining.
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from db.gamma_exposure import record  # noqa: E402
from signals.gamma_exposure import (  # noqa: E402
    build_board,
    last_unavailable_reason,
    summarize,
)

_ET = ZoneInfo("America/New_York")


def et_clock_allows(
    now_et: datetime,
    *,
    at_et_hour: int | None = None,
    min_et_hour: int | None = None,
    min_et_minute: int = 0,
) -> bool:
    """Return True if ``now_et`` passes optional DST-safe ET clock guards."""
    if at_et_hour is not None and now_et.hour != at_et_hour:
        return False
    if min_et_hour is not None and (now_et.hour, now_et.minute) < (
        min_et_hour,
        min_et_minute,
    ):
        return False
    return True


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument(
        "--at-et-hour",
        type=int,
        default=None,
        help="only run when current America/New_York hour equals this (0-23); exits 0 otherwise",
    )
    ap.add_argument(
        "--min-et-hour",
        type=int,
        default=None,
        help="only run at or after this ET hour (0-23, paired with --min-et-minute); exits 0 earlier",
    )
    ap.add_argument(
        "--min-et-minute",
        type=int,
        default=0,
        help="ET minute threshold paired with --min-et-hour (0-59)",
    )
    args = ap.parse_args(argv)

    if args.at_et_hour is not None and not (0 <= args.at_et_hour <= 23):
        ap.error("--at-et-hour must be between 0 and 23")
    if args.min_et_hour is not None and not (0 <= args.min_et_hour <= 23):
        ap.error("--min-et-hour must be between 0 and 23")
    if not (0 <= args.min_et_minute <= 59):
        ap.error("--min-et-minute must be between 0 and 59")

    now_et = datetime.now(_ET)
    if not et_clock_allows(
        now_et,
        at_et_hour=args.at_et_hour,
        min_et_hour=args.min_et_hour,
        min_et_minute=args.min_et_minute,
    ):
        return 0

    board = build_board(now_et=now_et)
    if board is None:
        reason = last_unavailable_reason("SPX")
        if reason:
            print(f"no priced board: {json.dumps(reason)}", file=sys.stderr)
        else:
            print("no priced board (OI store or index chain unavailable)", file=sys.stderr)
        return 1
    summary = summarize(board)
    as_of = record(summary)
    if as_of is None:
        print("board priced but not storable (no quote timestamp)", file=sys.stderr)
        return 1
    print(json.dumps({
        "stored": as_of,
        "spot": summary["spot"],
        "net_b": summary["net_gamma_usd_per_1pct_b"],
        "net_vanna_b": summary["net_vanna_usd_per_volpt_b"],
        "net_charm_b": summary["net_charm_usd_per_day_b"],
        "flip": summary.get("gamma_flip_spot"),
        "oi_as_of": summary["oi_as_of"],
        "contracts": summary["coverage"]["contracts_priced"],
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
