"""Tests for the run API routes.

Routes are exercised through TestClient against a real RunManager wired to an
injected fake spawn — so the full POST→status→log path runs without a real
subprocess. The client is used as a context manager so a single event loop
persists across requests (otherwise TestClient tears the loop down per request,
cancelling the in-flight run). The guard seam stays at its permissive default
here; 401/403 auth behaviour is T6's concern. The real `make` adapter has its
own smoke test.
"""

from __future__ import annotations

import asyncio
import time

from fastapi.testclient import TestClient

from training.service.app import allow_dev_session, create_app
from training.service.config import Settings
from training.service.runs import RunManager

SETTINGS = Settings.from_env({"GST_TRAINER_UI_SESSION_SECRET": "x" * 32})


def _instant_spawn(codes: dict[str, int] | int = 0):
    async def spawn(target: str, version: str, sink) -> int:
        sink(f"running make {target} VERSION={version}")
        return codes if isinstance(codes, int) else codes.get(target, 0)

    return spawn


async def _blocking_spawn(target: str, version: str, sink) -> int:
    await asyncio.Event().wait()  # never resolves → the run stays active
    return 0


def _client(runs: RunManager, read_eval=None) -> TestClient:
    # Route behaviour, not auth: inject the permissive guard seam.
    return TestClient(
        create_app(
            SETTINGS, runs=runs, require_session=allow_dev_session, read_eval=read_eval
        )
    )


def _wait_for_status(client: TestClient, run_id: str, target: str, tries: int = 100) -> dict:
    for _ in range(tries):
        body = client.get(f"/api/runs/{run_id}").json()
        if body["status"] == target:
            return body
        time.sleep(0.01)
    raise AssertionError(f"run {run_id} never reached {target!r}")


def test_post_run_triggers_and_completes() -> None:
    with _client(RunManager(_instant_spawn(0))) as client:
        res = client.post("/api/runs", json={"operation": "eval", "version": "1"})
        assert res.status_code == 201
        body = res.json()
        assert body["operation"] == "eval"
        assert body["status"] == "active"

        final = _wait_for_status(client, body["id"], "succeeded")
        assert final["finished_at"] is not None


def test_post_run_log_is_fetchable() -> None:
    with _client(RunManager(_instant_spawn(0))) as client:
        run_id = client.post(
            "/api/runs", json={"operation": "eval", "version": "7"}
        ).json()["id"]
        _wait_for_status(client, run_id, "succeeded")
        log = client.get(f"/api/runs/{run_id}/log").json()["log"]
        assert "make eval VERSION=7" in log


def test_failed_run_reports_failed() -> None:
    with _client(RunManager(_instant_spawn(1))) as client:
        run_id = client.post(
            "/api/runs", json={"operation": "fit", "version": "1"}
        ).json()["id"]
        final = _wait_for_status(client, run_id, "failed")
        assert final["status"] == "failed"


def test_second_run_while_active_returns_409() -> None:
    with _client(RunManager(_blocking_spawn)) as client:
        first = client.post("/api/runs", json={"operation": "train", "version": "1"})
        assert first.status_code == 201
        second = client.post("/api/runs", json={"operation": "eval", "version": "1"})
        assert second.status_code == 409


def test_invalid_version_returns_400_before_starting() -> None:
    with _client(RunManager(_instant_spawn(0))) as client:
        res = client.post(
            "/api/runs", json={"operation": "train", "version": "1; rm -rf /"}
        )
        assert res.status_code == 400
        assert client.get("/api/runs").json()["runs"] == []  # nothing started


def test_unknown_operation_returns_400() -> None:
    with _client(RunManager(_instant_spawn(0))) as client:
        res = client.post("/api/runs", json={"operation": "bogus", "version": "1"})
        assert res.status_code == 400


def test_list_runs_returns_most_recent_first() -> None:
    with _client(RunManager(_instant_spawn(0))) as client:
        first = client.post(
            "/api/runs", json={"operation": "eval", "version": "1"}
        ).json()["id"]
        _wait_for_status(client, first, "succeeded")
        second = client.post(
            "/api/runs", json={"operation": "eval", "version": "2"}
        ).json()["id"]
        _wait_for_status(client, second, "succeeded")
        ids = [r["id"] for r in client.get("/api/runs").json()["runs"]]
        assert ids[:2] == [second, first]


def test_get_unknown_run_returns_404() -> None:
    with _client(RunManager(_instant_spawn(0))) as client:
        assert client.get("/api/runs/nope").status_code == 404
        assert client.get("/api/runs/nope/log").status_code == 404


def test_eval_route_returns_metrics() -> None:
    metrics = {"version": 5, "micro_f1": 0.9, "macro_f1": 0.5}
    with _client(RunManager(_instant_spawn(0)), read_eval=lambda: metrics) as client:
        assert client.get("/api/eval").json()["eval"] == metrics


def test_eval_route_returns_null_when_no_eval() -> None:
    with _client(RunManager(_instant_spawn(0)), read_eval=lambda: None) as client:
        assert client.get("/api/eval").json()["eval"] is None
