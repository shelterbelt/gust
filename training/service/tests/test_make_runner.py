"""Smoke test for the real `make` subprocess adapter.

Runs `make help` (fast, side-effect-free) to prove the adapter actually spawns a
process, streams its output to the sink, and returns its exit code. Heavier
targets (train/publish) are never run in tests.
"""

from __future__ import annotations

import asyncio

from training.service.make_runner import create_make_spawn


def test_make_spawn_captures_output_and_exit_code() -> None:
    async def scenario() -> None:
        lines: list[str] = []
        spawn = create_make_spawn()
        code = await spawn("help", "1", lines.append)
        assert code == 0
        assert any("Targets:" in line for line in lines)

    asyncio.run(scenario())
