"""Tests for the HUD page (the server-rendered control console).

Uses the real-auth path with an injected fake OAuth client: an unauthenticated
visitor is redirected to sign in, and a signed-in operator gets a page wired with
the operation controls + the run-status script. Live browser behaviour (clicking
through a real run) is a manual check with real Google credentials.
"""

from __future__ import annotations

from fastapi.testclient import TestClient
from starlette.responses import RedirectResponse

from training.service.app import create_app
from training.service.config import Settings
from training.service.operations import OPERATIONS
from training.service.runs import RunManager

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
    async def authorize_redirect(self, request, redirect_uri: str):
        return RedirectResponse("https://accounts.google.test/o/oauth2")

    async def fetch_userinfo(self, request) -> dict:
        return {"email": "operator@example.com", "email_verified": True}


async def _noop_spawn(target: str, version: str, sink) -> int:
    return 0


def _client() -> TestClient:
    app = create_app(SETTINGS, runs=RunManager(_noop_spawn), oauth=FakeOAuth())
    return TestClient(app, base_url="https://testserver")


def test_hud_redirects_to_login_when_unauthenticated() -> None:
    client = _client()
    res = client.get("/", follow_redirects=False)
    assert res.status_code in (302, 307)
    assert res.headers["location"].endswith("/auth/login")


def test_hud_renders_for_authenticated_operator() -> None:
    client = _client()
    client.get("/auth/callback", follow_redirects=False)  # establishes the session
    res = client.get("/")
    assert res.status_code == 200
    body = res.text
    # every allowlisted operation is offered as a control
    for operation in OPERATIONS:
        assert operation in body
    # the version input and the polling script are present
    assert "version" in body.lower()
    assert "/static/hud.js" in body
    # in oauth mode the identity + sign-out control are shown
    assert "Sign out" in body
    assert "operator@example.com" in body
