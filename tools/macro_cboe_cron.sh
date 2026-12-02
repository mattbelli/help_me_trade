#!/usr/bin/env bash
# Close-time cron wrapper for the Schwab-backed Cboe vol-curve snapshot
# (`tools/macro_backfill.py --cboe`). Skips weekends and NYSE holidays cleanly,
# and posts an ntfy alert on failure without sourcing `.env` or hardcoding topics.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ENV_FILE="${HMT_ENV_FILE:-$ROOT/.env}"
PY="${HMT_PYTHON:-$ROOT/.venv/bin/python}"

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

notify_ntfy() {
  local title="$1" body="$2"
  if [ -z "${NTFY_TOPIC:-}" ]; then
    echo "$(date -Is) macro_cboe_cron: WARN NTFY_TOPIC unset — skipping ntfy push (${title})" >&2
    return 0
  fi
  curl -fsS -m 15 -H "Title: ${title}" -H "Priority: high" -H "Tags: warning" \
    -d "${body}" "${NTFY_URL%/}/${NTFY_TOPIC}" >/dev/null 2>&1 || true
}

ET_DATE="$(TZ=America/New_York date +%Y-%m-%d)"
ET_DOW="$(TZ=America/New_York date +%u)"  # 1=Mon .. 7=Sun

if [ "$ET_DOW" -ge 6 ]; then
  echo "$(date -Is) macro_cboe_cron: ET weekend ($ET_DATE) — skipping"
  exit 0
fi

if [ ! -x "$PY" ]; then
  msg="Python interpreter missing at $PY on $ET_DATE"
  echo "$(date -Is) macro_cboe_cron: $msg" >&2
  notify_ntfy "macro vol-curve refresh FAILED" "$msg"
  exit 1
fi

TD_STATUS="$("$PY" -c "from datetime import date; import sys; sys.path.insert(0, sys.argv[1]); from trading.market_calendar import is_trading_day; print('open' if is_trading_day(date.fromisoformat(sys.argv[2])) else 'closed')" "$ROOT" "$ET_DATE" 2>/dev/null || echo "error")"
if [ "$TD_STATUS" = "closed" ]; then
  echo "$(date -Is) macro_cboe_cron: NYSE holiday ($ET_DATE) — skipping"
  exit 0
elif [ "$TD_STATUS" != "open" ]; then
  echo "$(date -Is) macro_cboe_cron: WARN trading-day check returned '$TD_STATUS' for $ET_DATE — proceeding" >&2
fi

RC=0
"$PY" "$ROOT/tools/macro_backfill.py" --cboe || RC=$?
if [ "$RC" -ne 0 ]; then
  msg="Schwab vol-curve snapshot (--cboe) failed for ${ET_DATE} (exit ${RC})."
  echo "$(date -Is) macro_cboe_cron: $msg" >&2
  notify_ntfy "macro vol-curve refresh FAILED" "$msg"
  exit "$RC"
fi

echo "$(date -Is) macro_cboe_cron: ok ($ET_DATE)"
