#!/usr/bin/env bash
# Close-time cron wrapper for the daily SPX gamma-exposure snapshot
# (`tools/gex_refresh.py`). Skips weekends and NYSE holidays cleanly, forwards
# arguments such as `--at-et-hour 16` for DST-safe scheduling, and posts an
# ntfy alert on failure without sourcing `.env` or hardcoding topics.
#
# CRONTAB (mbelli):
#   25 20,21 * * 1-5 /home/mbelli/dev/help_me_trade/tools/gex_refresh_cron.sh --at-et-hour 16 >> /home/mbelli/dev/help_me_trade/data/research/gex_refresh.log 2>&1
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
    echo "$(date -Is) gex_refresh_cron: WARN NTFY_TOPIC unset — skipping ntfy push (${title})" >&2
    return 0
  fi
  curl -fsS -m 15 -H "Title: ${title}" -H "Priority: high" -H "Tags: warning" \
    -d "${body}" "${NTFY_URL%/}/${NTFY_TOPIC}" >/dev/null 2>&1 || true
}

ET_DATE="$(TZ=America/New_York date +%Y-%m-%d)"
ET_DOW="$(TZ=America/New_York date +%u)"  # 1=Mon .. 7=Sun

if [ "$ET_DOW" -ge 6 ]; then
  echo "$(date -Is) gex_refresh_cron: ET weekend ($ET_DATE) — skipping"
  exit 0
fi

if [ ! -x "$PY" ]; then
  msg="Python interpreter missing at $PY on $ET_DATE"
  echo "$(date -Is) gex_refresh_cron: $msg" >&2
  notify_ntfy "SPX gamma snapshot FAILED" "$msg"
  exit 1
fi

TD_STATUS="$("$PY" -c "from datetime import date; import sys; sys.path.insert(0, sys.argv[1]); from trading.market_calendar import is_trading_day; print('open' if is_trading_day(date.fromisoformat(sys.argv[2])) else 'closed')" "$ROOT" "$ET_DATE" 2>/dev/null || echo "error")"
if [ "$TD_STATUS" = "closed" ]; then
  echo "$(date -Is) gex_refresh_cron: NYSE holiday ($ET_DATE) — skipping"
  exit 0
elif [ "$TD_STATUS" != "open" ]; then
  echo "$(date -Is) gex_refresh_cron: WARN trading-day check returned '$TD_STATUS' for $ET_DATE — proceeding" >&2
fi

ERR_FILE="$(mktemp)"
trap 'rm -f "$ERR_FILE"' EXIT

RC=0
"$PY" "$ROOT/tools/gex_refresh.py" "$@" 2>"$ERR_FILE" || RC=$?
if [ -s "$ERR_FILE" ]; then
  cat "$ERR_FILE" >&2
fi
if [ "$RC" -ne 0 ]; then
  DETAIL="$(tail -n 1 "$ERR_FILE" | tr -d '\r')"
  msg="tools/gex_refresh.py failed for ${ET_DATE} (exit ${RC})${DETAIL:+: ${DETAIL}}"
  echo "$(date -Is) gex_refresh_cron: $msg" >&2
  notify_ntfy "SPX gamma snapshot FAILED" "$msg"
  exit "$RC"
fi
