"""Server-side ledger for chat tool-approval requests (single-consume).

The web chat loop pauses on an approval tool (propose_order / create_rule) and
emits an Approve/Reject card. The resume turn arrives from the CLIENT — the
approval verdict and the tool input ride the re-POSTed message array — so
without a server-side record, a tampered client could replay an approval, mutate
the input after the card was shown, or forge an approval that was never issued.

This ledger closes that: every ApprovalRequest the loop emits is recorded here
(approval_id -> tool_call_id, tool_name, sha256 of the canonical input), and a
resume may execute only by atomically CLAIMING its row — same tool, same input
hash, never consumed before. DB-backed (not in-memory) so a server restart
between card and tap still validates. Replays and double-taps lose the
conditional-UPDATE race and get the denial path.
"""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from db.base import DEFAULT_DB_PATH
from db.base import connect as _connect
from db.base import now_iso as _now

# claim_approval outcomes
CLAIMED = "claimed"
UNKNOWN = "unknown"
MISMATCH = "mismatch"
CONSUMED = "consumed"
EXPIRED = "expired"

DEFAULT_APPROVAL_TTL_SECONDS = 900


def _parse_utc(ts: str | None) -> datetime | None:
    if not ts or not isinstance(ts, str):
        return None
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt


def canonical_input_hash(tool_input: dict[str, Any]) -> str:
    """sha256 of the canonical JSON form — MUST be used on both emit and resume."""
    canonical = json.dumps(
        tool_input, sort_keys=True, separators=(",", ":"), default=str
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def init_chat_approvals(db_path: Path | None = None) -> None:
    target = DEFAULT_DB_PATH if db_path is None else db_path
    with _connect(target) as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS chat_approvals (
                approval_id TEXT PRIMARY KEY,
                tool_call_id TEXT NOT NULL,
                tool_name TEXT NOT NULL,
                input_hash TEXT NOT NULL,
                created_at TEXT NOT NULL,
                consumed_at TEXT,
                status TEXT NOT NULL DEFAULT 'pending'
            );
            """
        )
        cols = {
            row["name"]
            for row in conn.execute("PRAGMA table_info(chat_approvals)").fetchall()
        }
        if "status" not in cols:
            conn.execute(
                "ALTER TABLE chat_approvals ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'"
            )
        conn.commit()


def record_approval_request(
    approval_id: str,
    *,
    tool_call_id: str,
    tool_name: str,
    tool_input: dict[str, Any],
    db_path: Path | None = None,
) -> None:
    """Persist an issued approval card so the resume can be validated later."""
    target = DEFAULT_DB_PATH if db_path is None else db_path
    init_chat_approvals(target)
    with _connect(target) as conn:
        conn.execute(
            """
            INSERT INTO chat_approvals (
                approval_id, tool_call_id, tool_name, input_hash, created_at, status
            ) VALUES (?, ?, ?, ?, ?, 'pending')
            """,
            (
                approval_id,
                tool_call_id,
                tool_name,
                canonical_input_hash(tool_input),
                _now(),
            ),
        )
        conn.commit()


def claim_approval(
    approval_id: str,
    *,
    tool_call_id: str,
    tool_name: str,
    tool_input: dict[str, Any],
    ttl_seconds: int = DEFAULT_APPROVAL_TTL_SECONDS,
    db_path: Path | None = None,
) -> str:
    """Atomically consume the approval row iff it matches, is unconsumed, and is within TTL.

    Returns CLAIMED exactly once per approval (the conditional UPDATE's WHERE
    binds identity + tool + input-hash + unconsumed + pending status, so only
    one claimer wins — replays, double-taps, and concurrent tabs lose the race).
    Otherwise returns the reason: UNKNOWN (never issued), MISMATCH (tool or
    input differs from what the card showed), EXPIRED (older than ttl_seconds),
    or CONSUMED (already decided once).
    """
    target = DEFAULT_DB_PATH if db_path is None else db_path
    init_chat_approvals(target)
    input_hash = canonical_input_hash(tool_input)
    now_str = _now()
    now_dt = _parse_utc(now_str) or datetime.now(UTC)
    with _connect(target) as conn:
        row = conn.execute(
            "SELECT tool_call_id, tool_name, input_hash, created_at, consumed_at, status"
            " FROM chat_approvals WHERE approval_id = ?",
            (approval_id,),
        ).fetchone()
        if row is None:
            return UNKNOWN
        if (
            row["tool_call_id"] != tool_call_id
            or row["tool_name"] != tool_name
            or row["input_hash"] != input_hash
        ):
            return MISMATCH
        if row["status"] == EXPIRED:
            return EXPIRED
        if row["consumed_at"] is not None:
            return CONSUMED

        created_dt = _parse_utc(row["created_at"])
        if created_dt is None or (now_dt - created_dt).total_seconds() > ttl_seconds:
            cur = conn.execute(
                """
                UPDATE chat_approvals SET consumed_at = ?, status = ?
                WHERE approval_id = ? AND consumed_at IS NULL AND status = 'pending'
                """,
                (now_str, EXPIRED, approval_id),
            )
            conn.commit()
            if cur.rowcount == 1:
                return EXPIRED
            again = conn.execute(
                "SELECT status FROM chat_approvals WHERE approval_id = ?",
                (approval_id,),
            ).fetchone()
            return EXPIRED if again and again["status"] == EXPIRED else CONSUMED

        cur = conn.execute(
            """
            UPDATE chat_approvals SET consumed_at = ?, status = ?
            WHERE approval_id = ? AND tool_call_id = ? AND tool_name = ?
              AND input_hash = ? AND consumed_at IS NULL AND status = 'pending'
            """,
            (now_str, CLAIMED, approval_id, tool_call_id, tool_name, input_hash),
        )
        conn.commit()
        if cur.rowcount == 1:
            return CLAIMED
        again = conn.execute(
            "SELECT status FROM chat_approvals WHERE approval_id = ?",
            (approval_id,),
        ).fetchone()
        if again and again["status"] == EXPIRED:
            return EXPIRED
        return CONSUMED
