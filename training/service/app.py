"""FastAPI app factory for the trainer service.

`create_app` takes an explicit Settings so it never reads the environment in
tests; the `__main__` entrypoint builds settings from os.environ and runs
uvicorn. Routes are guarded by an injected `require_session` dependency — T1
ships a permissive dev default (the seam), and T6 replaces it with the real
Google-OAuth session guard. `/healthz` is intentionally unguarded for platform
probes.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable

from fastapi import FastAPI

from .config import Settings

# A resolved session identity (just the email today); shape grows with auth (T6).
Session = dict[str, str]
Guard = Callable[..., Awaitable[Session] | Session]


async def allow_dev_session() -> Session:
    """Permissive guard seam — every request passes. Replaced by real auth in T6."""
    return {"email": "dev@localhost"}


def create_app(
    settings: Settings | None = None,
    *,
    require_session: Guard = allow_dev_session,
) -> FastAPI:
    settings = settings or Settings.from_env()

    app = FastAPI(title="gmail-smart-tagging trainer")
    app.state.settings = settings
    app.state.require_session = require_session

    @app.get("/healthz")
    async def healthz() -> dict[str, str]:
        return {"status": "ok"}

    return app
