"""FastAPI app factory for the trainer service.

`create_app` takes an explicit Settings so it never reads the environment in
tests, and an optional RunManager so tests can inject a fake-spawn manager (the
default wires the real `make` subprocess adapter). Routes are guarded by an
injected `require_session` dependency — T1 ships a permissive dev default (the
seam), and T6 replaces it with the real Google-OAuth session guard. `/healthz`
is intentionally unguarded for platform probes.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import asdict

from fastapi import Depends, FastAPI, HTTPException
from pydantic import BaseModel

from .config import Settings
from .history import RunHistory
from .make_runner import create_make_spawn
from .operations import UnknownOperationError, validate_version
from .runs import Run, RunActiveError, RunManager

# A resolved session identity (just the email today); shape grows with auth (T6).
Session = dict[str, str]
Guard = Callable[..., Awaitable[Session] | Session]


async def allow_dev_session() -> Session:
    """Permissive guard seam — every request passes. Replaced by real auth in T6."""
    return {"email": "dev@localhost"}


class RunRequest(BaseModel):
    operation: str
    version: str


def _run_dict(run: Run) -> dict[str, object]:
    return asdict(run)


def create_app(
    settings: Settings | None = None,
    *,
    require_session: Guard = allow_dev_session,
    runs: RunManager | None = None,
) -> FastAPI:
    settings = settings or Settings.from_env()
    if runs is None:
        history = RunHistory(settings.data_dir) if settings.data_dir else None
        runs = RunManager(create_make_spawn(), history=history)

    app = FastAPI(title="gmail-smart-tagging trainer")
    app.state.settings = settings
    app.state.require_session = require_session
    app.state.runs = runs

    @app.get("/healthz")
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

    return app
