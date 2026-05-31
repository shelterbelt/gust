"""Google sign-in, signed session cookie, and the allowlist guard.

Ports src/ui/auth.ts to Python. Flow: `/auth/login` redirects to Google;
`/auth/callback` exchanges the code, fetches userinfo, and — only if the email
is verified and allowlisted — stores it in a signed session cookie (Starlette
SessionMiddleware). `make_require_session` guards every `/api/*` route: 401
without a session, 403 if the session email isn't (still) allowlisted.

The OAuth client is injected (`OAuthClient`) so the flow unit-tests without
talking to Google; `build_google_oauth` is the real Authlib adapter. The
allowlist is fail-closed: an empty allowlist denies everyone, so the operator
must set GST_TRAINER_UI_ALLOWED_EMAILS — this guard fronts a shell-exec surface.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Protocol

from fastapi import FastAPI, HTTPException, Request
from starlette.middleware.sessions import SessionMiddleware
from starlette.responses import RedirectResponse, Response

from .config import ConfigError, Settings

Session = dict[str, str]


class NotAuthorized(Exception):
    """The signed-in identity is not verified or not on the allowlist."""


class OAuthClient(Protocol):
    """The slice of the OAuth client the auth routes need (injectable for tests)."""

    async def authorize_redirect(self, request: Request, redirect_uri: str) -> Response: ...

    async def fetch_userinfo(self, request: Request) -> dict: ...


def is_allowed(email: str, allowed_emails: tuple[str, ...]) -> bool:
    return email.lower() in allowed_emails


def authorize_userinfo(userinfo: dict, allowed_emails: tuple[str, ...]) -> str:
    """Return the lowercased email if verified + allowlisted, else raise NotAuthorized."""
    email = str(userinfo.get("email", ""))
    verified = userinfo.get("email_verified") is True
    if not email or not verified or not is_allowed(email, allowed_emails):
        raise NotAuthorized(email or "<no email>")
    return email.lower()


LOCAL_IDENTITY = "local@localhost"


def register_local_session(
    app: FastAPI, settings: Settings
) -> Callable[[Request], Awaitable[Session]]:
    """Wire a permissive, no-OAuth session for a loopback-only local HUD.

    Selected by GST_TRAINER_UI_AUTH=none. There is NO authentication: every
    request is treated as the local operator, so the returned guard admits
    everything and the HUD renders without a sign-in. The session cookie is kept
    only so the HUD's existing sign-in/out plumbing (`_session_email`, the
    Sign-out button) works unchanged.

    Because this fronts a shell-exec surface (it triggers `make train`/`publish`)
    with no auth, it must only ever be reachable on loopback / a trusted network.
    The local compose enforces that by publishing the port on 127.0.0.1; the
    container itself still binds 0.0.0.0 so Docker's port mapping can reach it.

    Middleware order mirrors Starlette's outermost-last rule: register the seeder
    first, then SessionMiddleware, so the session is installed before the seeder
    reads it.
    """

    @app.middleware("http")
    async def _seed_local_session(request: Request, call_next):
        if not request.session.get("email"):
            request.session["email"] = LOCAL_IDENTITY
        return await call_next(request)

    app.add_middleware(SessionMiddleware, secret_key=settings.session_secret, same_site="lax")

    @app.get("/auth/login")
    async def login() -> Response:
        return RedirectResponse("/")

    @app.post("/auth/logout")
    async def logout(request: Request) -> Response:
        request.session.clear()
        return Response(status_code=204)

    async def require_session(request: Request) -> Session:
        return {"email": request.session.get("email") or LOCAL_IDENTITY}

    return require_session


def make_require_session(settings: Settings) -> Callable[[Request], Awaitable[Session]]:
    async def require_session(request: Request) -> Session:
        email = request.session.get("email")
        if not email:
            raise HTTPException(status_code=401, detail="unauthenticated")
        if not is_allowed(email, settings.allowed_emails):
            raise HTTPException(status_code=403, detail="not authorized")
        return {"email": email}

    return require_session


def build_google_oauth(settings: Settings) -> OAuthClient:
    from authlib.integrations.starlette_client import OAuth

    oauth = OAuth()
    oauth.register(
        name="google",
        client_id=settings.oauth_client_id,
        client_secret=settings.oauth_client_secret,
        server_metadata_url="https://accounts.google.com/.well-known/openid-configuration",
        client_kwargs={"scope": "openid email profile"},
    )

    class _AuthlibClient:
        async def authorize_redirect(self, request: Request, redirect_uri: str) -> Response:
            return await oauth.google.authorize_redirect(request, redirect_uri)

        async def fetch_userinfo(self, request: Request) -> dict:
            token = await oauth.google.authorize_access_token(request)
            return token.get("userinfo") or {}

    return _AuthlibClient()


def register_auth(app: FastAPI, settings: Settings, *, oauth: OAuthClient | None = None) -> None:
    if not settings.public_url:
        raise ConfigError("GST_TRAINER_UI_PUBLIC_URL is required when auth is enabled")

    app.add_middleware(
        SessionMiddleware,
        secret_key=settings.session_secret,
        https_only=True,
        same_site="lax",
    )
    client = oauth or build_google_oauth(settings)
    redirect_uri = settings.public_url.rstrip("/") + "/auth/callback"

    @app.get("/auth/login")
    async def login(request: Request) -> Response:
        return await client.authorize_redirect(request, redirect_uri)

    @app.get("/auth/callback")
    async def callback(request: Request) -> Response:
        userinfo = await client.fetch_userinfo(request)
        try:
            email = authorize_userinfo(userinfo, settings.allowed_emails)
        except NotAuthorized:
            return Response(
                content='{"error":"not authorized"}', status_code=403, media_type="application/json"
            )
        request.session["email"] = email
        return RedirectResponse("/", status_code=302)

    @app.post("/auth/logout")
    async def logout(request: Request) -> dict[str, bool]:
        request.session.clear()
        return {"ok": True}
