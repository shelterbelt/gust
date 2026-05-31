"""Tests for run-history persistence.

RunHistory writes a JSONL index + one full log file per run to the volume, caps
the set at the last N runs, and reloads them so a restarted service still shows
recent runs. The RunManager-level tests prove a completed run survives a
simulated restart (a fresh manager pointed at the same directory).
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from pathlib import Path

from training.service.history import RunHistory
from training.service.runs import Run, RunManager


def _run(run_id: str, started_at: str, status: str = "succeeded") -> Run:
    return Run(
        id=run_id,
        operation="eval",
        version="1",
        status=status,
        started_at=started_at,
        finished_at=started_at,
    )


def test_save_then_load_roundtrip(tmp_path: Path) -> None:
    history = RunHistory(tmp_path)
    run = _run("r1", "2026-05-26T12:00:00+00:00", status="failed")
    history.save(run, "line one\nline two")

    loaded = history.load()
    assert len(loaded) == 1
    got_run, got_log = loaded[0]
    assert got_run == run
    assert got_log == "line one\nline two"


def test_load_empty_dir_returns_empty(tmp_path: Path) -> None:
    assert RunHistory(tmp_path / "nope").load() == []


def test_retention_keeps_last_n_and_deletes_pruned_logs(tmp_path: Path) -> None:
    history = RunHistory(tmp_path, keep=5)
    for i in range(8):
        history.save(_run(f"r{i}", f"2026-05-26T12:00:0{i}+00:00"), f"log {i}")

    loaded = history.load()
    assert [r.id for r, _ in loaded] == ["r3", "r4", "r5", "r6", "r7"]
    # pruned runs' log files are gone; kept ones remain
    assert not (tmp_path / "logs" / "r0.log").exists()
    assert (tmp_path / "logs" / "r7.log").exists()


def test_runmanager_seeds_recent_runs_from_history(tmp_path: Path) -> None:
    history = RunHistory(tmp_path)
    history.save(_run("old-1", "2026-05-26T11:00:00+00:00"), "old log")

    async def instant(target: str, version: str, sink) -> int:
        return 0

    mgr = RunManager(instant, history=history)
    assert [r.id for r in mgr.list()] == ["old-1"]
    assert mgr.log("old-1") == "old log"


def test_completed_run_survives_restart(tmp_path: Path) -> None:
    history = RunHistory(tmp_path)

    async def instant(target: str, version: str, sink) -> int:
        sink(f"ran {target}")
        return 0

    async def scenario() -> None:
        mgr = RunManager(instant, now=lambda: datetime(2026, 5, 26, tzinfo=UTC), history=history)
        run = mgr.start("eval", "9")
        await mgr.wait()
        return run.id

    run_id = asyncio.run(scenario())

    # "Restart": a fresh manager + fresh history pointed at the same directory.
    reloaded = RunManager(instant, history=RunHistory(tmp_path))
    persisted = reloaded.get(run_id)
    assert persisted is not None
    assert persisted.status == "succeeded"
    assert "ran eval" in reloaded.log(run_id)
