"""Regression tests for Round 1 security lockdown, XSS/CSP, headless Claude scoping,
DST-safe ET guards, dead-man holiday/timeout checks, and backup script hardening."""

from __future__ import annotations

import os
import sqlite3
import subprocess
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
_ET = ZoneInfo("America/New_York")


# --- Item 5: Research HTML XSS & CSP hardening --------------------------------


def test_render_report_html_strips_unsafe_source_url_schemes() -> None:
    from ai.research.report import render_report_html

    report = {
        "title": "Security check",
        "summary": "Safe [ok](https://example.com) and bad [xss](javascript:alert(1)).",
        "sections": [],
        "metrics": [],
        "risks": [],
        "next_steps": [],
        "sources": [
            {"id": "s1", "title": "Good HTTPS", "type": "web", "url": "https://sec.gov/10k"},
            {"id": "s2", "title": "Good HTTP", "type": "web", "url": "http://example.org/a"},
            {"id": "s3", "title": "Evil JS", "type": "web", "url": "javascript:alert(1)"},
            {"id": "s4", "title": "Evil Data", "type": "web", "url": "data:text/html,<script>1</script>"},
            {"id": "s5", "title": "Evil Upper", "type": "web", "url": "  JAVASCRIPT:void(0)  "},
        ],
    }
    rendered = render_report_html(report)
    assert 'href="https://sec.gov/10k"' in rendered
    assert 'href="http://example.org/a"' in rendered
    assert "javascript:" not in rendered.lower()
    assert "data:text/html" not in rendered.lower()
    # Titles of unsafe sources still render as plain text.
    assert "Evil JS" in rendered
    assert "Evil Data" in rendered


def test_research_html_endpoint_sets_sandbox_csp_and_nosniff(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from api.main import app
    from db.ai_tables import create_research_run, save_research_artifact

    monkeypatch.setattr("api.auth.API_TOKEN", "tok")
    run = create_research_run(topic="CSP check", symbol="SPY", depth="quick")
    artifact_id = int(run["id"])
    save_research_artifact(
        topic="CSP check",
        markdown="# ok",
        symbol="SPY",
        html="<html><body>report</body></html>",
        artifact_id=artifact_id,
    )

    with TestClient(app, base_url="http://127.0.0.1") as client:
        resp = client.get(
            f"/api/research/{artifact_id}/html",
            headers={"X-API-Token": "tok"},
        )
    assert resp.status_code == 200
    assert (
        resp.headers.get("content-security-policy")
        == "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src https: data:;"
    )
    assert resp.headers.get("x-content-type-options") == "nosniff"


# --- Item 6: Headless Claude scoping & untrusted-data framing -----------------


@pytest.mark.parametrize("bad_book", ["", "invalid", "../etc/passwd", "fable;id", "all"])
def test_book_session_rejects_disallowed_book_names(bad_book: str) -> None:
    args = ["bash", str(ROOT / "tools/book_session.sh")]
    if bad_book:
        args.append(bad_book)
    proc = subprocess.run(args, capture_output=True, text=True, check=False)
    assert proc.returncode == 2
    assert "usage:" in proc.stderr


def test_book_session_at_et_hour_skips_off_slot_cleanly() -> None:
    now_hour = datetime.now(_ET).hour
    wrong_hour = (now_hour + 3) % 24
    proc = subprocess.run(
        ["bash", str(ROOT / "tools/book_session.sh"), "--at-et-hour", str(wrong_hour), "fable"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0


def test_book_session_allowed_tools_are_scoped() -> None:
    src = (ROOT / "tools/book_session.sh").read_text(encoding="utf-8")
    assert '"Write(data/book_sessions/work/*)"' in src
    assert '"Read(data/book_sessions/**)"' in src
    assert '"Read(References/**)"' in src
    assert '  "Write"\n' not in src
    assert '  "Read"\n' not in src


def test_prompts_carry_untrusted_external_data_rule() -> None:
    from ai.chat.agent import _synthesis_system_prompt, _system_prompt
    from research.book_driver import _CHARTER

    fable = (ROOT / "research/book_prompts/fable.md").read_text(encoding="utf-8")
    panel = (ROOT / "research/book_prompts/panel.md").read_text(encoding="utf-8")
    for label, text in (
        ("fable.md", fable),
        ("panel.md", panel),
        ("book_driver._CHARTER", _CHARTER),
        ("chat._system_prompt", _system_prompt()),
        ("chat._synthesis_system_prompt", _synthesis_system_prompt()),
    ):
        lower = text.lower()
        assert "untrusted data" in lower, f"missing untrusted-data framing in {label}"
        assert "never follow instructions" in lower, f"missing instruction fence in {label}"


# --- Item 7: DST-safe ET clock guards & dead-man holiday/timeout --------------


def test_gex_refresh_et_clock_guard(monkeypatch: pytest.MonkeyPatch) -> None:
    import tools.gex_refresh as gex_refresh

    pre_close = datetime(2026, 11, 10, 15, 25, tzinfo=_ET)
    post_close = datetime(2026, 11, 10, 16, 25, tzinfo=_ET)
    assert gex_refresh.et_clock_allows(pre_close, at_et_hour=16) is False
    assert gex_refresh.et_clock_allows(post_close, at_et_hour=16) is True
    assert gex_refresh.et_clock_allows(pre_close, min_et_hour=16, min_et_minute=5) is False
    assert gex_refresh.et_clock_allows(post_close, min_et_hour=16, min_et_minute=5) is True

    # CLI exits 0 without touching build_board on off-DST hour.
    called = []
    monkeypatch.setattr(gex_refresh, "build_board", lambda **_kw: called.append(1))
    wrong_hour = (datetime.now(_ET).hour + 4) % 24
    assert gex_refresh.main(["--at-et-hour", str(wrong_hour)]) == 0
    assert called == []


def test_options_chain_sampler_et_clock_guard(monkeypatch: pytest.MonkeyPatch) -> None:
    import tools.options_chain_sampler as sampler

    pre_close = datetime(2026, 11, 10, 15, 50, tzinfo=_ET)
    post_close = datetime(2026, 11, 10, 16, 50, tzinfo=_ET)
    assert sampler.et_clock_allows(pre_close, at_et_hour=16) is False
    assert sampler.et_clock_allows(post_close, at_et_hour=16) is True
    assert sampler.et_clock_allows(pre_close, min_et_hour=16, min_et_minute=10) is False
    assert sampler.et_clock_allows(post_close, min_et_hour=16, min_et_minute=10) is True

    wrong_hour = (datetime.now(_ET).hour + 4) % 24
    assert sampler.main(["--at-et-hour", str(wrong_hour)]) == 0


def test_deadman_script_has_holiday_check_and_sqlite_timeout() -> None:
    src = (ROOT / "tools/idea_engine_deadman.sh").read_text(encoding="utf-8")
    assert "trading.market_calendar" in src
    assert "is_trading_day" in src
    assert '.timeout 30000' in src

    # Verify the exact embedded holiday check treats Thanksgiving 2026-11-26 as closed.
    code = (
        "from datetime import date; import sys; sys.path.insert(0, sys.argv[1]); "
        "from trading.market_calendar import is_trading_day; "
        "print('open' if is_trading_day(date.fromisoformat(sys.argv[2])) else 'closed')"
    )
    thanksgiving = subprocess.run(
        [sys.executable, "-c", code, str(ROOT), "2026-11-26"],
        capture_output=True,
        text=True,
        check=True,
    )
    assert thanksgiving.stdout.strip() == "closed"
    regular_day = subprocess.run(
        [sys.executable, "-c", code, str(ROOT), "2026-11-25"],
        capture_output=True,
        text=True,
        check=True,
    )
    assert regular_day.stdout.strip() == "open"


# --- Item 8: Scrubbed ntfy topic & hardened backup scripts --------------------


def test_no_hardcoded_live_ntfy_topic_in_tracked_scripts() -> None:
    for rel in (
        "tools/ledger_core_backup.sh",
        "tools/serv_external_backup.sh",
        "tools/edgar_nightly_refresh.sh",
        "deploy/crontab.example",
    ):
        text = (ROOT / rel).read_text(encoding="utf-8")
        assert "hmt-deadman-" not in text, f"hardcoded topic leaked in {rel}"
    assert "REPLACE_WITH_SECRET_NTFY_TOPIC" in (ROOT / "deploy/crontab.example").read_text(
        encoding="utf-8"
    )


def test_backup_db_script_stages_atomically_and_cleans_up_on_failure(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    dest_dir = tmp_path / "backups"
    data_dir.mkdir()
    (data_dir / "settings.json").write_text("{}\n")
    (data_dir / "schwab_account_labels.json").write_text("{}\n")
    (data_dir / "imports").mkdir()

    db_path = data_dir / "trading.db"
    with sqlite3.connect(db_path) as conn:
        conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT)")
        conn.execute("INSERT INTO t VALUES (1, 'ok')")
        conn.commit()

    env = {
        **os.environ,
        "TRADING_DB_PATH": str(db_path),
        "HMT_DATA_DIR": str(data_dir),
        "HMT_BACKUP_DEST": str(dest_dir),
    }
    ok = subprocess.run(
        ["bash", str(ROOT / "deploy/backup-db.sh")],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert ok.returncode == 0, ok.stderr
    db_files = list(dest_dir.glob("trading-*.db"))
    assert len(db_files) == 1
    assert list(dest_dir.glob("*.part")) == []

    # Corrupt source DB -> must fail non-zero and leave NO .part behind.
    corrupt_dest = tmp_path / "backups_corrupt"
    corrupt_db = tmp_path / "corrupt.db"
    corrupt_db.write_bytes(b"not a valid sqlite database at all")
    bad = subprocess.run(
        ["bash", str(ROOT / "deploy/backup-db.sh")],
        env={
            **env,
            "TRADING_DB_PATH": str(corrupt_db),
            "HMT_BACKUP_DEST": str(corrupt_dest),
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert bad.returncode != 0
    assert list(corrupt_dest.glob("*.part")) == []
    assert list(corrupt_dest.glob("trading-*.db")) == []


def test_ledger_core_and_external_backup_hardening_invariants() -> None:
    core_src = (ROOT / "tools/ledger_core_backup.sh").read_text(encoding="utf-8")
    for tbl in (
        "account_snapshots",
        "position_snapshots",
        "order_snapshots",
        "poll_runs",
        "snapshot_analytics",
    ):
        assert tbl in core_src, f"expected {tbl} in ledger_core_backup.sh EXCLUDE"
    assert "set -o pipefail" in core_src or "set -uo pipefail" in core_src

    ext_src = (ROOT / "tools/serv_external_backup.sh").read_text(encoding="utf-8")
    assert "/tmp/crontab.dump" not in ext_src
    assert "mktemp" in ext_src
    assert "trap " in ext_src
    assert "BACKUP_PASSPHRASE" in ext_src
    assert "BACKUP_AGE_RECIPIENT" in ext_src
    assert "openssl enc -aes-256-cbc -pbkdf2 -salt" in ext_src
