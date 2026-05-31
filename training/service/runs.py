"""RunManager — runs one training operation at a time, tracking status + logs.

A training run is a sequence of `make` targets (from the operation allowlist)
executed in order; it stops on the first nonzero exit. The actual subprocess is
injected as an async `spawn(target, version, sink) -> exit_code` so the core
unit-tests without a real process (the real adapter lands in T4).

Only one run may be active at a time — `start()` raises `RunActiveError`
otherwise. `start()` is synchronous: it sets the active flag and schedules the
work as a background task *before* returning, so a concurrent caller reliably
sees the run as active (the API returns immediately and the HUD polls status).
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Protocol

from .operations import resolve

logger = logging.getLogger("trainer.runs")

ACTIVE = "active"
SUCCEEDED = "succeeded"
FAILED = "failed"
CANCELLED = "cancelled"

OutputSink = Callable[[str], None]
Spawn = Callable[[str, str, OutputSink], Awaitable[int]]


class RunActiveError(RuntimeError):
    """Raised when a run is requested while one is already active (→ HTTP 409)."""


@dataclass(frozen=True)
class Run:
    """Immutable snapshot of a run's status (logs fetched separately via `log`)."""

    id: str
    operation: str
    version: str
    status: str
    started_at: str
    finished_at: str | None


@dataclass
class _RunState:
    id: str
    operation: str
    version: str
    status: str
    started_at: str
    finished_at: str | None = None
    lines: list[str] = field(default_factory=list)

    def snapshot(self) -> Run:
        return Run(
            id=self.id,
            operation=self.operation,
            version=self.version,
            status=self.status,
            started_at=self.started_at,
            finished_at=self.finished_at,
        )


def _utcnow() -> datetime:
    return datetime.now(UTC)


class HistorySink(Protocol):
    """The slice of RunHistory that RunManager needs (structural — no import back)."""

    keep: int

    def save(self, run: Run, log: str) -> None: ...

    def load(self) -> list[tuple[Run, str]]: ...


class RunManager:
    def __init__(
        self,
        spawn: Spawn,
        *,
        now: Callable[[], datetime] = _utcnow,
        history: HistorySink | None = None,
    ) -> None:
        self._spawn = spawn
        self._now = now
        self._history = history
        self._keep = history.keep if history is not None else None
        self._runs: dict[str, _RunState] = {}
        self._order: list[str] = []  # insertion order, oldest first
        self._active_id: str | None = None
        self._seq = 0
        self._task: asyncio.Task[None] | None = None
        if history is not None:
            self._seed_from(history)

    def _seed_from(self, history: HistorySink) -> None:
        # History is best-effort: a backend that can't be read (corrupt local
        # file, S3 outage, a missing read grant) must not stop the service from
        # booting. Start empty and log loudly instead of crashing.
        try:
            records = history.load()
        except Exception:
            logger.warning(
                "could not load run history; starting with an empty history",
                exc_info=True,
            )
            return
        for run, log in records:
            # A persisted run with status=ACTIVE + a finished_at is impossible
            # by construction (a true active run has finished_at=None). It can
            # only come from a process termination that ran the _execute finally
            # block before _execute reached state.status = SUCCEEDED. Heal it.
            status = run.status
            if status == ACTIVE and run.finished_at is not None:
                status = CANCELLED
            self._runs[run.id] = _RunState(
                id=run.id,
                operation=run.operation,
                version=run.version,
                status=status,
                started_at=run.started_at,
                finished_at=run.finished_at,
                lines=log.split("\n") if log else [],
            )
            self._order.append(run.id)
        self._seq = len(self._order)

    @property
    def active(self) -> bool:
        return self._active_id is not None

    def start(self, operation: str, version: str) -> Run:
        """Begin a run. Raises RunActiveError if one is active, or
        UnknownOperationError for an operation not in the allowlist."""
        if self._active_id is not None:
            raise RunActiveError("a training run is already active")
        targets = resolve(operation)  # raises UnknownOperationError before we mutate state

        run_id = self._next_id(operation)
        state = _RunState(
            id=run_id,
            operation=operation,
            version=version,
            status=ACTIVE,
            started_at=self._now().isoformat(),
        )
        self._runs[run_id] = state
        self._order.append(run_id)
        self._active_id = run_id
        self._task = asyncio.create_task(self._execute(state, targets, version))
        return state.snapshot()

    async def wait(self) -> None:
        """Await the in-flight run, if any (used by the scheduler and tests)."""
        if self._task is not None:
            await self._task

    def get(self, run_id: str) -> Run | None:
        state = self._runs.get(run_id)
        return state.snapshot() if state else None

    def list(self, limit: int = 10) -> list[Run]:
        ids = list(reversed(self._order))[:limit]
        return [self._runs[i].snapshot() for i in ids]

    def log(self, run_id: str) -> str | None:
        state = self._runs.get(run_id)
        return "\n".join(state.lines) if state else None

    def _next_id(self, operation: str) -> str:
        self._seq += 1
        stamp = self._now().strftime("%Y%m%dt%H%M%S")
        return f"{stamp}-{self._seq:04d}-{operation.replace('+', '-')}"

    async def _execute(self, state: _RunState, targets: tuple[str, ...], version: str) -> None:
        sink: OutputSink = state.lines.append
        try:
            for target in targets:
                code = await self._spawn(target, version, sink)
                if code != 0:
                    state.status = FAILED
                    return
            state.status = SUCCEEDED
        except asyncio.CancelledError:
            # CancelledError inherits BaseException, not Exception, so it bypasses
            # the next clause. Mark the run cancelled before the finally clause
            # persists state, then let the cancellation propagate.
            state.lines.append("run cancelled (process was terminated)")
            state.status = CANCELLED
            raise
        except Exception as err:  # a spawn that throws is a failed run, not a crash
            state.lines.append(f"run error: {err}")
            state.status = FAILED
        finally:
            state.finished_at = self._now().isoformat()
            self._active_id = None
            if self._history is not None:
                # Persisting is best-effort too: a save failure must not turn a
                # finished run into an unhandled task exception (and, via the
                # scheduler's wait(), a crashed scheduled retrain). The run stays
                # in memory; only its durable record is lost.
                try:
                    self._history.save(state.snapshot(), "\n".join(state.lines))
                    self._prune()
                except Exception:
                    logger.warning("could not persist run %s to history", state.id, exc_info=True)

    def _prune(self) -> None:
        if self._keep is None:
            return
        while len(self._order) > self._keep:
            evicted = self._order.pop(0)
            self._runs.pop(evicted, None)
