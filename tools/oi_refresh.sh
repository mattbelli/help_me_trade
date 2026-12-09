#!/usr/bin/env bash
#
# oi_refresh.sh — cron wrapper for the daily broker-backed standing-OI refresh
# (opra SPX/SPXW + opra_ndx NDX/NDXP), with NYSE holiday guard and per-source
# trading-day staleness dead-man.
#
# CRONTAB (mbelli):
#   0 17 * * 1-5 /home/mbelli/dev/help_me_trade/tools/oi_refresh.sh >> /home/mbelli/dev/help_me_trade/data/oi_refresh.log 2>&1
#
# 17:00 UTC is 13:00 EDT / 12:00 EST — safely after OCC's 06:30-08:44 ET
# pre-open publish in either DST regime.
#
# ENV:
#   HMT_ENV_FILE            path to .env (default: $ROOT/.env)
#   HMT_PYTHON              python executable (default: $ROOT/.venv/bin/python)
#   HMT_OI_DB               path to oi_walls.db (default: $ROOT/data/oi_walls.db)
#   CHECK_SOURCES           space-separated active sources (default: "opra opra_ndx")
#   MAX_STALE_TRADING_DAYS  escalate above this trading-day age (default: 5)
#   NTFY_TOPIC              optional override (else read safely from .env)
#   NTFY_URL                ntfy base URL (default: https://ntfy.sh)

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ENV_FILE="${HMT_ENV_FILE:-$ROOT/.env}"
PY="${HMT_PYTHON:-$ROOT/.venv/bin/python}"
OI_DB="${HMT_OI_DB:-$ROOT/data/oi_walls.db}"
CHECK_SOURCES="${CHECK_SOURCES:-opra opra_ndx}"
MAX_STALE_TRADING_DAYS="${MAX_STALE_TRADING_DAYS:-5}"

_read_env_var() {
  local file="$1" key="$2" line val
  [ -r "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in
      ""|\#*) continue ;;
      "export ${key}="*) val="${line#export ${key}=}" ;;
      "${key}="*) val="${line#${key}=}" ;;
      *) continue ;;
    esac
    case "$val" in
      \"*\") val="${val#\"}"; val="${val%\"}" ;;
      \'*\') val="${val#\'}"; val="${val%\'}" ;;
    esac
    printf '%s' "$val"
    return 0
  done < "$file"
}

if [ -z "${NTFY_TOPIC:-}" ]; then
  NTFY_TOPIC="$(_read_env_var "$ENV_FILE" "NTFY_TOPIC")"
fi
if [ -z "${NTFY_URL:-}" ]; then
  NTFY_URL="$(_read_env_var "$ENV_FILE" "NTFY_URL")"
fi
NTFY_URL="${NTFY_URL:-https://ntfy.sh}"

escalate() {
  echo "$(date -Is) oi_refresh: $1" >&2
  if [ -n "${NTFY_TOPIC:-}" ]; then
    curl -fsS -m 15 -H "Title: OI walls refresh" -H "Priority: high" -H "Tags: warning" \
      -d "$1" "${NTFY_URL%/}/${NTFY_TOPIC}" >/dev/null 2>&1 \
      || echo "$(date -Is) oi_refresh: ntfy POST failed" >&2
  else
    echo "$(date -Is) oi_refresh: WARN NTFY_TOPIC unset — skipping ntfy push" >&2
  fi
}

ET_DATE="$(TZ=America/New_York date +%Y-%m-%d)"
ET_DOW="$(TZ=America/New_York date +%u)"  # 1=Mon .. 7=Sun

if [ "$ET_DOW" -ge 6 ]; then
  echo "$(date -Is) oi_refresh: ET weekend ($ET_DATE) — skipping"
  exit 0
fi

if [ ! -x "$PY" ]; then
  escalate "Python interpreter missing at $PY on $ET_DATE"
  exit 1
fi

TD_STATUS="$("$PY" -c "from datetime import date; import sys; sys.path.insert(0, sys.argv[1]); from trading.market_calendar import is_trading_day; print('open' if is_trading_day(date.fromisoformat(sys.argv[2])) else 'closed')" "$ROOT" "$ET_DATE" 2>/dev/null || echo "error")"
if [ "$TD_STATUS" = "closed" ]; then
  echo "$(date -Is) oi_refresh: NYSE holiday ($ET_DATE) — skipping"
  exit 0
elif [ "$TD_STATUS" != "open" ]; then
  echo "$(date -Is) oi_refresh: WARN trading-day check returned '$TD_STATUS' for $ET_DATE — proceeding" >&2
fi

FETCH_RC=0
"$PY" "$ROOT/tools/oi_refresh.py" "$@" || FETCH_RC=$?

# Outcome check, per active source (indexed MAX(date) seek — avoids 8.3s GROUP BY
# scan and ignores retired CME 'sme').
CHECK_OUT=""
CHECK_RC=0
CHECK_OUT="$("$PY" - "$ROOT" "$OI_DB" "$ET_DATE" "$MAX_STALE_TRADING_DAYS" $CHECK_SOURCES <<'PY'
import sqlite3
import sys
from datetime import date
from pathlib import Path

root, db_str, et_date_str, max_td_str, *sources = sys.argv[1:]
sys.path.insert(0, root)
from signals.gamma_exposure import _oi_age_trading_days  # noqa: E402

db_path = Path(db_str)
if not db_path.exists():
    print(f"oi_walls.db missing at {db_path}")
    raise SystemExit(2)

today = date.fromisoformat(et_date_str)
max_td = int(max_td_str)
conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=15.0)
try:
    summary = []
    stale = []
    for src in sources:
        row = conn.execute("SELECT MAX(date) FROM oi_daily WHERE source=?", (src,)).fetchone()
        newest = row[0] if row and row[0] else None
        if not newest:
            stale.append(f"{src} has no rows")
            summary.append(f"{src}=MISSING")
            continue
        age_td = _oi_age_trading_days(newest, today)
        summary.append(f"{src}={newest}({age_td}td)")
        if age_td is None or age_td > max_td:
            stale.append(f"{src} newest {newest} is {age_td}td old")
finally:
    conn.close()

print(" ".join(summary))
if stale:
    print("STALE: " + "; ".join(stale))
    raise SystemExit(1)
PY
)" || CHECK_RC=$?

SUMMARY="$(printf '%s\n' "$CHECK_OUT" | head -n 1)"
if [ "$CHECK_RC" -ne 0 ]; then
  DETAIL="$(printf '%s\n' "$CHECK_OUT" | tail -n 1)"
  escalate "OI walls ${DETAIL} (limit ${MAX_STALE_TRADING_DAYS}td, fetch rc=${FETCH_RC}). See data/oi_refresh.log."
  exit 1
fi

if [ "$FETCH_RC" -ne 0 ]; then
  echo "$(date -Is) oi_refresh: fetch failed (rc=$FETCH_RC) but active sources fresh — $SUMMARY; not escalating" >&2
  exit 0
fi

echo "$(date -Is) oi_refresh: ok ($ET_DATE) — $SUMMARY"
