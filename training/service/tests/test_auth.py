"""Tests for the Google-OAuth session guard.

The OAuth client is injected (FakeOAuth) so the full sign-in → session → guard
path runs without contacting Google. The TestClient uses an https base URL so
the Secure session cookie is stored and replayed across requests. The pure
admit/deny decision (authorize_userinfo) is tested directly.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from starlette.responses import RedirectResponse

from training.service.app import create_app
from training.service.auth import NotAuthorized, authorize_userinfo, is_allowed
from training.service.config import Settings
from training.service.runs import RunManager

ALLOWED = ("operator@example.com",)

SETTINGS = Settings.from_env(
    {
        "GST_TRAINER_UI_SESSION_SECRET": "s" * 40,
        "GST_TRAINER_UI_PUBLIC_URL": "https://trainer.example.com",
        "GST_TRAINER_UI_OAUTH_CLIENT_ID": "client-id",
        "GST_TRAINER_UI_OAUTH_CLIENT_SECRET": "client-secret",
        "GST_TRAINER_UI_ALLOWED_EMAILS": "operator@example.com",
    }
)


class FakeOAuth:
    """Stand-in for the Authlib Google client — returns canned userinfo."""

    def __init__(self, userinfo: dict) -> None:
        self.userinfo = userinfo

    async def authorize_redirect(self, request, redirect_uri: str):
        return RedirectResponse(f"https://accounts.google.test/o/oauth2?redirect={redirect_uri}")

    async def fetch_userinfo(self, request) -> dict:
        return self.userinfo


def _client(userinfo: dict) -> TestClient:
    app = create_app(SETTINGS, runs=RunManager(_noop_spawn), oauth=FakeOAuth(userinfo))
    return TestClient(app, base_url="https://testserver")


async def _noop_spawn(target: str, version: str, sink) -> int:
    return 0


# ---- pure admit/deny -------------------------------------------------------


class TestAuthorizeUserinfo:
    def test_admits_verified_allowlisted_email_lowercased(self) -> None:
        email = authorize_userinfo(
            {"email": "Operator@Example.com", "email_verified": True}, ALLOWED
        )
        assert email == "operator@example.com"

    def test_rejects_unverified_email(self) -> None:
        with pytest.raises(NotAuthorized):
            authorize_userinfo({"email": "operator@example.com", "email_verified": False}, ALLOWED)

    def test_rejects_non_allowlisted_email(self) -> None:
        with pytest.raises(NotAuthorized):
            authorize_userinfo({"email": "intruder@example.com", "email_verified": True}, ALLOWED)

    def test_empty_allowlist_denies_everyone(self) -> None:
        with pytest.raises(NotAuthorized):
            authorize_userinfo({"email": "operator@example.com", "email_verified": True}, ())

    def test_is_allowed_is_case_insensitive(self) -> None:
        assert is_allowed("OPERATOR@example.com", ALLOWED)
        assert not is_allowed("nope@example.com", ALLOWED)


# ---- guard + session flow --------------------------------------------------


def test_api_requires_session_401_when_unauthenticated() -> None:
    client = _client({"email": "operator@example.com", "email_verified": True})
    assert client.get("/api/runs").status_code == 401


def test_login_redirects_to_google() -> None:
    client = _client({"email": "operator@example.com", "email_verified": True})
    res = client.get("/auth/login", follow_redirects=False)
    assert res.status_code in (302, 307)
    assert "accounts.google.test" in res.headers["location"]


def test_allowlisted_signin_then_api_ok() -> None:
    client = _client({"email": "operator@example.com", "email_verified": True})
    cb = client.get("/auth/callback", follow_redirects=False)
    assert cb.status_code in (302, 307)  # redirected home with a session cookie
    assert client.get("/api/runs").status_code == 200


def test_non_allowlisted_signin_403_and_api_still_401() -> None:
    client = _client({"email": "intruder@example.com", "email_verified": True})
    assert client.get("/auth/callback", follow_redirects=False).status_code == 403
    assert client.get("/api/runs").status_code == 401


def test_logout_clears_session() -> None:
    client = _client({"email": "operator@example.com", "email_verified": True})
    client.get("/auth/callback", follow_redirects=False)
    assert client.get("/api/runs").status_code == 200
    client.post("/auth/logout")
    assert client.get("/api/runs").status_code == 401


def test_healthz_stays_unguarded() -> None:
    client = _client({"email": "operator@example.com", "email_verified": True})
    assert client.get("/healthz").status_code == 503
