#!/usr/bin/env bash
# Nightly LLM book analyst session (fable|panel) — book-analyst-charter.
# Runs a headless Claude Code session on the pre-registered prompt
# (research/book_prompts/<book>.md); the session's last act is
# tools/book_session_submit.py which registers lanes + delivers the report.
# The panel session may spawn EXACTLY its four named Opus seats (Agent tool);
# the fable session runs solo. The "fable" book runs on Opus 5.5 from 2026-09-28 (founder:
# as capable, not the scarce Fable pool); the book name, account and prompt are unchanged.
set -euo pipefail

usage() {
  echo "usage: book_session.sh [--at-et-hour HH] fable|panel" >&2
  exit 2
}

BOOK=""
AT_HOUR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --at-et-hour)
      [ $# -ge 2 ] || usage
      AT_HOUR="$2"
      shift 2
      ;;
    --at-et-hour=*)
      AT_HOUR="${1#*=}"
      shift
      ;;
    -*)
      usage
      ;;
    *)
      if [ -n "$BOOK" ]; then
        usage
      fi
      BOOK="$1"
      shift
      ;;
  esac
done

case "$BOOK" in
  fable|panel) ;;
  *) usage ;;
esac

if [ -n "$AT_HOUR" ]; then
  if ! [[ "$AT_HOUR" =~ ^[0-9]{1,2}$ ]] || [ "$((10#$AT_HOUR))" -gt 23 ]; then
    echo "book_session.sh: invalid --at-et-hour '$AT_HOUR' (expected 0-23)" >&2
    exit 2
  fi
  now_hour="$(TZ=America/New_York date +%H)"
  if [ "$((10#$now_hour))" -ne "$((10#$AT_HOUR))" ]; then
    exit 0  # the other DST slot of this cron pair
  fi
fi

cd "$(dirname "$0")/.."
export PATH="/home/mbelli/.local/bin:$PATH"
mkdir -p data/book_sessions/work

TOOLS=(
  "Bash(uv run python tools/book_context_pack.py:*)"
  "Bash(uv run python tools/book_session_submit.py:*)"
  "Bash(uv run python tools/perception_query.py:*)"
  "Bash(bash tools/fc.sh:*)"
  "Read(data/book_sessions/**)"
  "Read(References/**)"
  "Write(data/book_sessions/work/*)"
  "WebSearch"
  "WebFetch"
)
if [ "$BOOK" = "panel" ]; then
  TOOLS+=("Agent")
fi

exec claude --model claude-opus-5-5 -p "$(cat "research/book_prompts/${BOOK}.md")" \
  --allowedTools "${TOOLS[@]}"
