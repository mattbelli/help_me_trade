"""Full-history backfill of the macro regime substrate (data/macro.db).

Keyless fredgraph.csv for FRED series; official Schwab market-data API for the
7 Cboe vol/correlation/skew indices (`CBOE_SERIES`). Rerunnable — upserts.

    .venv/bin/python tools/macro_backfill.py                 # full FRED backfill
    .venv/bin/python tools/macro_backfill.py --cboe          # Schwab vol-curve daily snapshot (cron)
    .venv/bin/python tools/macro_backfill.py --cboe-backfill # Schwab daily-close history backfill

`--cboe` and `--cboe-backfill` exit NONZERO if any of the 7 series wrote 0 rows,
so `tools/macro_cboe_cron.sh` alerts via ntfy on failure. Without that a series
can freeze silently while a forward-only series' `pctile: null` looks normal.
"""

from __future__ import annotations

import logging
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from db.macro import coverage  # noqa: E402
from signals.macro_substrate import (  # noqa: E402
    CBOE_SERIES,
    MACRO_SERIES,
    backfill_cboe_curve,
    backfill_macro_substrate,
    refresh_cboe_curve,
)

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
logger = logging.getLogger("macro_backfill")


def _all_cboe_written(rows: dict[str, int]) -> bool:
    return all(rows.get(k, 0) > 0 for k in CBOE_SERIES)


def main() -> int:
    if "--cboe-backfill" in sys.argv:
        rows = backfill_cboe_curve()
        logger.info("cboe backfill: %s", ", ".join(f"{k}={v}" for k, v in rows.items()))
        return 0 if _all_cboe_written(rows) else 1
    if "--cboe" in sys.argv:
        # Close-time snapshot of the Cboe vol curve (cron). The FRED half has no
        # business running here — its series publish on their own schedule.
        rows = refresh_cboe_curve()
        logger.info("cboe curve: %s", ", ".join(f"{k}={v}" for k, v in rows.items()))
        return 0 if _all_cboe_written(rows) else 1
    written = backfill_macro_substrate()
    failed = sorted(s for s, n in written.items() if n == 0)
    for row in coverage():
        logger.info(
            "%-14s %6d rows  %s -> %s", row["series"], row["rows"], row["first"], row["last"]
        )
    logger.info(
        "done=%d failed=%d total_rows=%d",
        len(MACRO_SERIES) - len(failed),
        len(failed),
        sum(written.values()),
    )
    if failed:
        logger.error("FAILED series: %s", ", ".join(failed))
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
