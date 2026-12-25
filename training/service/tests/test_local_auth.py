"""Tests for the no-OAuth local session (GST_TRAINER_UI_AUTH=none).

This is the loopback-only mode: no sign-in, every request is the local operator.
The guard must therefore admit unauthenticated requests and the HUD must render
without bouncing to a login. (Network containment is handled by the compose
override's 127.0.0.1 port binding, not by anything testable here.)
"""

from __future__ import annotations

from fastapi.testclient import TestClient

from training.service.app import create_app
from training.service.config import Settings
from training.service.runs import RunManager

NONE_SETTINGS = Settings.from_env({"GST_TRAINER_UI_AUTH": "none"})


async def _noop_spawn(target: str, version: str, sink) -> int:
    return 0


def _client() -> TestClient:
    return TestClient(create_app(NONE_SETTINGS, runs=RunManager(_noop_spawn)))


def test_api_is_open_without_signin() -> None:
    # In oauth mode this same call is 401; in none mode it must succeed.
    assert _client().get("/api/runs").status_code == 200


def test_hud_renders_without_login_redirect() -> None:
    res = _client().get("/", follow_redirects=False)
    assert res.status_code == 200
    assert "text/html" in res.headers["content-type"]


def test_hud_hides_identity_and_signout_when_auth_disabled() -> None:
    # No real user in none mode, so the header omits the email + Sign out button.
    body = _client().get("/").text
    assert "Sign out" not in body
    assert "local@localhost" not in body


def test_login_stub_redirects_home() -> None:
    res = _client().get("/auth/login", follow_redirects=False)
    assert res.status_code in (302, 307)
    assert res.headers["location"] == "/"


def test_logout_stub_succeeds() -> None:
    assert _client().post("/auth/logout").status_code == 204


def test_healthz_stays_unguarded() -> None:
    assert _client().get("/healthz").status_code == 503
