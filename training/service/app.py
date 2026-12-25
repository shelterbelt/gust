"""FastAPI app factory for the trainer service.

`create_app` takes an explicit Settings so it never reads the environment in
tests, and an optional RunManager so tests can inject a fake-spawn manager (the
default wires the real `make` subprocess adapter). Routes are guarded by an
injected `require_session` dependency — T1 ships a permissive dev default (the
seam), and T6 replaces it with the real Google-OAuth session guard. `/healthz`
is intentionally unguarded for platform probes.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from dataclasses import asdict
from datetime import UTC, datetime
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel

from .auth import OAuthClient, make_require_session, register_auth, register_local_session
from .config import AUTH_NONE, Settings
from .eval_read import make_eval_reader
from .history import RunHistory
from .make_runner import create_make_spawn
from .operations import OPERATION_GROUPS, UnknownOperationError, validate_version
from .runs import HistorySink, Run, RunActiveError, RunManager
from .s3_history import S3HistorySink
from .scheduler import create_scheduler

_HERE = Path(__file__).resolve().parent
_STATIC_DIR = _HERE / "static"
_TEMPLATES = Jinja2Templates(directory=str(_HERE / "templates"))


def _static_url(path: str) -> str:
    """Return /static/{path}?v={mtime} so a redeploy busts the browser cache.

    The mtime is set by `COPY` when the Docker image is built, so each fresh
    image yields a new query string without any manual bump.
    """
    try:
        mtime = int((_STATIC_DIR / path).stat().st_mtime)
    except OSError:
        mtime = 0
    return f"/static/{path}?v={mtime}"


_TEMPLATES.env.globals["static_url"] = _static_url

# A resolved session identity (just the email today).
Session = dict[str, str]
Guard = Callable[..., Awaitable[Session] | Session]


async def allow_dev_session() -> Session:
    """Permissive guard — bypasses auth. Only for tests that aren't exercising auth;
    production code leaves `require_session` unset so real Google-OAuth is wired."""
    return {"email": "dev@localhost"}


class RunRequest(BaseModel):
    operation: str
    version: str


def _run_dict(run: Run) -> dict[str, object]:
    return asdict(run)


def _select_history(settings: Settings) -> HistorySink | None:
    """Pick where run history is persisted. The S3 sink wins when an artifacts
    bucket is configured — it both survives restarts and lets the worker UI read
    the same records. Falls back to the local volume (GST_TRAINER_DATA_DIR), then
    to no persistence at all (in-memory only)."""
    if settings.artifacts_bucket:
        return S3HistorySink(settings.artifacts_bucket)
    if settings.data_dir:
        return RunHistory(settings.data_dir)
    return None


def create_app(
    settings: Settings | None = None,
    *,
    require_session: Guard | None = None,
    runs: RunManager | None = None,
    oauth: OAuthClient | None = None,
    read_eval: Callable[[], dict | None] | None = None,
) -> FastAPI:
    settings = settings or Settings.from_env()
    if runs is None:
        runs = RunManager(create_make_spawn(), history=_select_history(settings))
    read_eval = read_eval or make_eval_reader()

    app = FastAPI(title="gmail-smart-tagging trainer")

    # Secure by default: with no guard supplied, wire real Google-OAuth auth and
    # guard /api with the session. GST_TRAINER_UI_AUTH=none swaps in a permissive
    # loopback-only session instead (no sign-in). Tests that aren't exercising
    # auth pass an explicit `require_session` (e.g. allow_dev_session) to skip
    # both paths.
    if require_session is None:
        if settings.auth_mode == AUTH_NONE:
            require_session = register_local_session(app, settings)
            logging.getLogger("trainer.service").warning(
                "GST_TRAINER_UI_AUTH=none: authentication is DISABLED. Every "
                "request is treated as the local operator and can trigger "
                "training/publish. Expose this only on loopback or a trusted "
                "network (the local compose binds the port to 127.0.0.1)."
            )
        else:
            register_auth(app, settings, oauth=oauth)
            require_session = make_require_session(settings)

    app.state.settings = settings
    app.state.require_session = require_session
    app.state.runs = runs

    @app.get("/healthz", status_code=503)
    async def healthz() -> dict[str, str]:
        return {"status": "ok"}

    @app.post("/api/runs", status_code=201, dependencies=[Depends(require_session)])
    async def create_run(body: RunRequest) -> dict[str, object]:
        try:
            version = validate_version(body.version)
        except ValueError as err:
            raise HTTPException(status_code=400, detail=str(err)) from err
        try:
            run = runs.start(body.operation, version)
        except UnknownOperationError as err:
            raise HTTPException(
                status_code=400, detail=f"unknown operation: {body.operation}"
            ) from err
        except RunActiveError as err:
            raise HTTPException(status_code=409, detail=str(err)) from err
        return _run_dict(run)

    @app.get("/api/runs", dependencies=[Depends(require_session)])
    async def list_runs(limit: int = 10) -> dict[str, object]:
        return {"runs": [_run_dict(r) for r in runs.list(limit)]}

    @app.get("/api/runs/{run_id}", dependencies=[Depends(require_session)])
    async def get_run(run_id: str) -> dict[str, object]:
        run = runs.get(run_id)
        if run is None:
            raise HTTPException(status_code=404, detail="run not found")
        return _run_dict(run)

    @app.get("/api/runs/{run_id}/log", dependencies=[Depends(require_session)])
    async def get_run_log(run_id: str) -> dict[str, object]:
        log = runs.log(run_id)
        if log is None:
            raise HTTPException(status_code=404, detail="run not found")
        return {"log": log}

    @app.get("/api/eval", dependencies=[Depends(require_session)])
    async def get_eval() -> dict[str, object | None]:
        return {"eval": read_eval()}

    # Self-scheduler (hands-off retrains). Inert unless GST_TRAINER_SCHEDULE is set.
    scheduler = create_scheduler(runs, settings.schedule)
    app.state.scheduler = scheduler
    if scheduler is not None:

        @app.on_event("startup")
        async def _start_scheduler() -> None:
            scheduler.start()

        @app.on_event("shutdown")
        async def _stop_scheduler() -> None:
            scheduler.shutdown(wait=False)

    app.mount("/static", StaticFiles(directory=str(_HERE / "static")), name="static")

    @app.get("/", response_class=HTMLResponse)
    async def hud(request: Request) -> HTMLResponse:
        email = _session_email(request)
        if not email:
            return RedirectResponse("/auth/login")
        return _TEMPLATES.TemplateResponse(
            request,
            "index.html",
            {
                "email": email,
                "auth_enabled": settings.auth_mode != AUTH_NONE,
                "operation_groups": OPERATION_GROUPS,
                "default_version": datetime.now(UTC).strftime("%Y%m%d"),
            },
        )

    return app


def _session_email(request: Request) -> str | None:
    """Read the signed-in email, tolerating a missing SessionMiddleware (dev seam)."""
    try:
        return request.session.get("email")
    except (AssertionError, KeyError):
        return None
