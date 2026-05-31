"""Tests for RunManager — the single-active-run orchestrator.

The subprocess is injected as an async `spawn(target, version, sink) -> int`, so
these tests drive the full lifecycle (active → succeeded/failed, log capture,
chain-stops-on-failure, the active-run lock) without launching a real process.
Async scenarios run via asyncio.run to avoid a pytest-asyncio dependency.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime

import pytest

from training.service.operations import UnknownOperationError
from training.service.runs import RunActiveError, RunManager

FIXED_NOW = datetime(2026, 5, 26, 12, 0, 0, tzinfo=UTC)


def make_spawn(
    codes: dict[str, int] | int = 0,
    outputs: dict[str, list[str]] | None = None,
    gate: asyncio.Event | None = None,
):
    """A fake spawn recording (target, version) calls and returning canned exit codes."""
    calls: list[tuple[str, str]] = []

    async def spawn(target: str, version: str, sink) -> int:
        calls.append((target, version))
        if gate is not None:
            await gate.wait()
        for line in (outputs or {}).get(target, []):
            sink(line)
        return codes if isinstance(codes, int) else codes.get(target, 0)

    spawn.calls = calls  # type: ignore[attr-defined]
    return spawn


def test_start_marks_active_then_succeeds() -> None:
    async def scenario() -> None:
        spawn = make_spawn(0)
        mgr = RunManager(spawn, now=lambda: FIXED_NOW)
        run = mgr.start("eval", "1")
        assert run.status == "active"
        assert mgr.active is True
        await mgr.wait()
        assert mgr.get(run.id).status == "succeeded"
        assert mgr.active is False
        assert spawn.calls == [("eval", "1")]

    asyncio.run(scenario())


def test_second_start_while_active_raises() -> None:
    async def scenario() -> None:
        gate = asyncio.Event()
        mgr = RunManager(make_spawn(0, gate=gate), now=lambda: FIXED_NOW)
        mgr.start("train", "1")  # blocks in spawn on the gate → stays active
        with pytest.raises(RunActiveError):
            mgr.start("eval", "1")
        gate.set()
        await mgr.wait()

    asyncio.run(scenario())


def test_nonzero_exit_marks_failed() -> None:
    async def scenario() -> None:
        mgr = RunManager(make_spawn(1), now=lambda: FIXED_NOW)
        run = mgr.start("fit", "1")
        await mgr.wait()
        assert mgr.get(run.id).status == "failed"

    asyncio.run(scenario())


def test_chain_stops_on_first_failure() -> None:
    async def scenario() -> None:
        spawn = make_spawn({"train": 1, "publish": 0})
        mgr = RunManager(spawn, now=lambda: FIXED_NOW)
        run = mgr.start("train+publish", "1")
        await mgr.wait()
        assert mgr.get(run.id).status == "failed"
        # publish must not run after train fails
        assert spawn.calls == [("train", "1")]

    asyncio.run(scenario())


def test_captures_log_output() -> None:
    async def scenario() -> None:
        spawn = make_spawn(0, outputs={"eval": ["micro F1: 0.9", "done"]})
        mgr = RunManager(spawn, now=lambda: FIXED_NOW)
        run = mgr.start("eval", "1")
        await mgr.wait()
        log = mgr.log(run.id)
        assert "micro F1: 0.9" in log
        assert "done" in log

    asyncio.run(scenario())


def test_unknown_operation_raises() -> None:
    mgr = RunManager(make_spawn(0), now=lambda: FIXED_NOW)
    with pytest.raises(UnknownOperationError):
        mgr.start("bogus", "1")


def test_list_returns_runs_most_recent_first() -> None:
    async def scenario() -> None:
        mgr = RunManager(make_spawn(0), now=lambda: FIXED_NOW)
        first = mgr.start("eval", "1")
        await mgr.wait()
        second = mgr.start("eval", "2")
        await mgr.wait()
        runs = mgr.list()
        assert [r.id for r in runs] == [second.id, first.id]

    asyncio.run(scenario())


def test_get_and_log_unknown_run_return_none() -> None:
    mgr = RunManager(make_spawn(0), now=lambda: FIXED_NOW)
    assert mgr.get("nope") is None
    assert mgr.log("nope") is None


# ---- history is best-effort ------------------------------------------------


class _RaisingHistory:
    """A HistorySink whose load/save raise, standing in for an S3/perms failure."""

    keep = 20

    def __init__(self, *, on_load: bool = False, on_save: bool = False) -> None:
        self._on_load = on_load
        self._on_save = on_save
        self.saved: list[tuple[str, str]] = []

    def load(self):
        if self._on_load:
            raise RuntimeError("boom: cannot read history")
        return []

    def save(self, run, log) -> None:
        if self._on_save:
            raise RuntimeError("boom: cannot write history")
        self.saved.append((run.id, log))


def test_seed_survives_a_failing_history_load() -> None:
    # A history backend that can't be read must not stop construction.
    mgr = RunManager(make_spawn(0), now=lambda: FIXED_NOW, history=_RaisingHistory(on_load=True))
    assert mgr.list() == []


def test_run_completes_when_history_save_fails() -> None:
    async def scenario() -> None:
        history = _RaisingHistory(on_save=True)
        mgr = RunManager(make_spawn(0), now=lambda: FIXED_NOW, history=history)
        run = mgr.start("eval", "1")
        await mgr.wait()  # must not raise even though save() throws
        assert mgr.get(run.id).status == "succeeded"
        assert mgr.active is False

    asyncio.run(scenario())
