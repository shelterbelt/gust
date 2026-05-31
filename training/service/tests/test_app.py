"""Tests for the trainer service app factory.

T1 proves the skeleton boots and serves an unauthenticated health check; the
factory takes an explicit Settings so it never reads the process environment in
tests. Route + auth behaviour arrive in later tasks.
"""

from __future__ import annotations

from fastapi.testclient import TestClient

from training.service.app import allow_dev_session, create_app
from training.service.config import Settings

SETTINGS = Settings.from_env({"GST_TRAINER_UI_SESSION_SECRET": "x" * 32})


def _app():
    # These tests cover the skeleton, not auth, so inject the permissive seam.
    return create_app(SETTINGS, require_session=allow_dev_session)


def test_healthz_is_ok() -> None:
    client = TestClient(_app())
    res = client.get("/healthz")
    assert res.status_code == 200
    assert res.json()["status"] == "ok"


def test_healthz_needs_no_auth() -> None:
    # The health check must stay reachable without a session (platform probes).
    client = TestClient(_app())
    assert client.get("/healthz").status_code == 200
