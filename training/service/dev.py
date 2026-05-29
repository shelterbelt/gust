"""Local development entrypoint for the trainer HUD.

Bypasses Google OAuth and supplies a dummy session secret so you can
iterate on the HUD/CSS without configuring the full prod env. Installs
SessionMiddleware + a small middleware that pretends "dev@localhost" is
signed in, plus stub /auth/login and /auth/logout routes so the HUD's
sign-out flow doesn't 404.

Runs uvicorn with --reload watching `training/service` so edits to
templates, static files, and Python all live-reload on refresh.

Run with `make trainer-dev` or directly:

    .venv/bin/python -m training.service.dev

Visit http://127.0.0.1:8080. For real OAuth / production behavior,
use `make trainer-serve` (which calls `python -m training.service`).
"""

from __future__ import annotations

from fastapi import Request
from fastapi.responses import RedirectResponse, Response
from starlette.middleware.sessions import SessionMiddleware

from .app import allow_dev_session, create_app
from .config import MIN_SESSION_SECRET_LEN, Settings

_DEV_SECRET = "dev-secret-not-for-production-use".ljust(MIN_SESSION_SECRET_LEN, "x")
_DEV_EMAIL = "dev@localhost"

app = create_app(
    Settings(session_secret=_DEV_SECRET),
    require_session=allow_dev_session,
)


# Order matters: Starlette's add_middleware does insert(0, …), so the
# LAST-added middleware ends up OUTERMOST. We need SessionMiddleware to run
# first (it installs scope["session"]), then the seeder (which uses
# request.session). So register the seeder first, then SessionMiddleware.
@app.middleware("http")
async def _seed_dev_session(request: Request, call_next):
    if not request.session.get("email"):
        request.session["email"] = _DEV_EMAIL
    return await call_next(request)


app.add_middleware(SessionMiddleware, secret_key=_DEV_SECRET)


# Stubs so the HUD's redirect to /auth/login and the Sign-out button's
# POST /auth/logout + window.location = "/auth/login" flow don't 404.
@app.get("/auth/login")
async def _dev_login() -> RedirectResponse:
    return RedirectResponse("/")


@app.post("/auth/logout")
async def _dev_logout(request: Request) -> Response:
    request.session.clear()
    return Response(status_code=204)


def main() -> None:
    import logging

    import uvicorn

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    uvicorn.run(
        "training.service.dev:app",
        host="127.0.0.1",
        port=8080,
        reload=True,
        reload_dirs=["training/service"],
    )


if __name__ == "__main__":
    main()
