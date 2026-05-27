"""Tests for the self-scheduler.

The cron firing itself isn't tested (timing); the tick action is, since that's
where the policy lives: fire train+publish when idle, skip+log when a run is
already active. Construction is gated on a cron expression being set.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime

from training.service.runs import RunManager
from training.service.scheduler import create_scheduler, scheduled_tick

FIXED_NOW = datetime(2026, 5, 26, 3, 0, 0, tzinfo=UTC)


async def _instant_spawn(target: str, version: str, sink) -> int:
    return 0


async def _blocking_spawn(target: str, version: str, sink) -> int:
    await asyncio.Event().wait()
    return 0


def test_tick_starts_train_publish_when_idle() -> None:
    async def scenario() -> None:
        mgr = RunManager(_instant_spawn, now=lambda: FIXED_NOW)
        started = await scheduled_tick(mgr, now=lambda: FIXED_NOW)
        assert started is True
        run = mgr.list()[0]
        assert run.operation == "train+publish"
        assert run.version == "20260526"
        await mgr.wait()

    asyncio.run(scenario())


def test_tick_skips_when_a_run_is_active() -> None:
    async def scenario() -> None:
        mgr = RunManager(_blocking_spawn, now=lambda: FIXED_NOW)
        mgr.start("train", "1")  # occupies the manager
        started = await scheduled_tick(mgr, now=lambda: FIXED_NOW)
        assert started is False
        assert len(mgr.list()) == 1  # no second run queued

    asyncio.run(scenario())


def test_no_scheduler_without_cron_expression() -> None:
    mgr = RunManager(_instant_spawn)
    assert create_scheduler(mgr, None) is None
    assert create_scheduler(mgr, "") is None


def test_scheduler_built_with_cron_expression() -> None:
    mgr = RunManager(_instant_spawn)
    scheduler = create_scheduler(mgr, "0 3 * * 0")
    assert scheduler is not None
    assert len(scheduler.get_jobs()) == 1
