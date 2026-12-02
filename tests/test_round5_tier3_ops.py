"""Round 5 Tier-3 tests: API docs auth gating and uvicorn log redaction."""

from __future__ import annotations

import io
import logging

import pytest
from fastapi.testclient import TestClient

from api.auth import path_requires_auth
from config.log_redaction import install_log_redaction


@pytest.fixture
def auth_token(monkeypatch: pytest.MonkeyPatch) -> str:
    token = "round5-secret-token"
    monkeypatch.setattr("api.auth.API_TOKEN", token)
    monkeypatch.setattr("api.auth.ADMIN_TOKEN", "")
    return token


@pytest.fixture
def authed_client(auth_token: str) -> TestClient:
    from api.main import app

    with TestClient(app, base_url="http://127.0.0.1") as client:
        yield client


def test_path_requires_auth_covers_docs_and_openapi() -> None:
    assert path_requires_auth("/health") is False
    for path in ("/docs", "/docs/", "/docs/oauth2-redirect", "/redoc", "/openapi.json"):
        assert path_requires_auth(path) is True, path


@pytest.mark.parametrize("path", ["/docs", "/redoc", "/openapi.json"])
def test_docs_and_openapi_require_token_when_configured(
    authed_client: TestClient, auth_token: str, path: str
) -> None:
    denied = authed_client.get(path)
    assert denied.status_code == 401
    assert denied.json()["detail"] == "Invalid or missing API token"

    allowed = authed_client.get(path, headers={"X-API-Token": auth_token})
    assert allowed.status_code == 200


def test_health_still_open_without_token(authed_client: TestClient) -> None:
    resp = authed_client.get("/health")
    assert resp.status_code == 200
    assert resp.json()["status"] == "ok"


def test_install_log_redaction_wraps_uvicorn_access_idempotently() -> None:
    class CustomAccessFormatter(logging.Formatter):
        def format(self, record: logging.LogRecord) -> str:
            return f"UVICORN-ACCESS | {record.getMessage()}"

    root = logging.getLogger()
    saved_root = [(h, h.formatter) for h in root.handlers]

    access_logger = logging.getLogger("uvicorn.access")
    error_logger = logging.getLogger("uvicorn.error")
    base_logger = logging.getLogger("uvicorn")
    saved_access = list(access_logger.handlers)
    saved_error = list(error_logger.handlers)
    saved_base = list(base_logger.handlers)

    buf_access = io.StringIO()
    access_handler = logging.StreamHandler(buf_access)
    access_handler.setFormatter(CustomAccessFormatter())

    buf_error = io.StringIO()
    error_handler = logging.StreamHandler(buf_error)
    error_handler.setFormatter(logging.Formatter("UVICORN-ERR | %(message)s"))

    buf_base = io.StringIO()
    base_handler = logging.StreamHandler(buf_base)
    base_handler.setFormatter(None)

    access_logger.addHandler(access_handler)
    error_logger.addHandler(error_handler)
    base_logger.addHandler(base_handler)

    try:
        install_log_redaction("%(levelname)s %(message)s")
        wrapped_once = access_handler.formatter
        # Second call must be strictly idempotent (no double-wrapping).
        install_log_redaction("%(levelname)s %(message)s")
        assert access_handler.formatter is wrapped_once

        rec = logging.LogRecord(
            "uvicorn.access",
            logging.INFO,
            __file__,
            1,
            '%s - "%s %s HTTP/%s" %d',
            ("127.0.0.1:54321", "GET", "/ws/market?token=SECRET123&foo=bar", "1.1", 101),
            None,
        )
        access_handler.emit(rec)
        out = buf_access.getvalue()
        assert out.startswith("UVICORN-ACCESS | "), out
        assert "SECRET123" not in out, out
        assert "token=REDACTED" in out, out
        assert "foo=bar" in out, out

        err_rec = logging.LogRecord(
            "uvicorn.error",
            logging.ERROR,
            __file__,
            1,
            "ws failure on %s",
            ("wss://host/ws/market?token=ERRSECRET",),
            None,
        )
        error_handler.emit(err_rec)
        err_out = buf_error.getvalue()
        assert err_out.startswith("UVICORN-ERR | "), err_out
        assert "ERRSECRET" not in err_out, err_out
        assert "token=REDACTED" in err_out, err_out

        base_rec = logging.LogRecord(
            "uvicorn",
            logging.INFO,
            __file__,
            1,
            "connected %s",
            ("http://127.0.0.1:8000/api/settings?api_key=BASESECRET",),
            None,
        )
        base_handler.emit(base_rec)
        base_out = buf_base.getvalue()
        assert "BASESECRET" not in base_out, base_out
        assert "api_key=REDACTED" in base_out, base_out
    finally:
        access_logger.handlers[:] = saved_access
        error_logger.handlers[:] = saved_error
        base_logger.handlers[:] = saved_base
        for h, fmt in saved_root:
            h.setFormatter(fmt)
