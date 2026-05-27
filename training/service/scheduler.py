"""In-process self-scheduler for hands-off retrains.

Replaces what the k8s CronJob used to do: on a cron cadence
(GST_TRAINER_SCHEDULE), run train+publish. If a run is already active when a
tick fires, the tick is skipped and logged (no queue) — the decided behaviour.
With no cron expression set, `create_scheduler` returns None (inert).

`scheduled_tick` holds the policy and is tested directly; APScheduler only
supplies the cron firing.
"""

from __future__ import annotations

import functools
import logging
from collections.abc import Callable
from datetime import UTC, datetime

from .runs import RunManager

log = logging.getLogger("trainer.scheduler")

SCHEDULED_OPERATION = "train+publish"


async def scheduled_tick(
    runs: RunManager, *, now: Callable[[], datetime] = lambda: datetime.now(UTC)
) -> bool:
    """Start a scheduled train+publish unless a run is active. Returns whether it started."""
    if runs.active:
        log.warning("scheduled retrain skipped: a run is already active")
        return False
    version = now().strftime("%Y%m%d")
    runs.start(SCHEDULED_OPERATION, version)
    log.info("scheduled retrain started: %s VERSION=%s", SCHEDULED_OPERATION, version)
    return True


def create_scheduler(
    runs: RunManager,
    cron_expr: str | None,
    *,
    now: Callable[[], datetime] = lambda: datetime.now(UTC),
):
    """Build an AsyncIOScheduler that ticks on `cron_expr`, or None if unset."""
    if not cron_expr:
        return None

    from apscheduler.schedulers.asyncio import AsyncIOScheduler
    from apscheduler.triggers.cron import CronTrigger

    scheduler = AsyncIOScheduler(timezone="UTC")
    scheduler.add_job(
        functools.partial(scheduled_tick, runs, now=now),
        CronTrigger.from_crontab(cron_expr, timezone="UTC"),
        id="scheduled-retrain",
    )
    return scheduler
