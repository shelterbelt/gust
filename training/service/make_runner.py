"""The real subprocess adapter: run a `make` target and stream its output.

This is the production `Spawn` implementation injected into RunManager. It runs
`make <target> VERSION=<version>` from the repo root (where the Makefile +
training package live), merging stderr into stdout and forwarding each line to
the sink, and returns the process exit code. The target is always one of the
allowlisted names and VERSION is pre-validated, so nothing untrusted reaches the
argument list (and we never use a shell).
"""

from __future__ import annotations

import asyncio
from pathlib import Path

from .runs import OutputSink, Spawn

# training/service/make_runner.py → parents[2] is the repo root (Makefile lives here).
REPO_ROOT = Path(__file__).resolve().parents[2]


def create_make_spawn(cwd: Path | None = None, make_bin: str = "make") -> Spawn:
    root = str(cwd or REPO_ROOT)

    async def spawn(target: str, version: str, sink: OutputSink) -> int:
        proc = await asyncio.create_subprocess_exec(
            make_bin,
            target,
            f"VERSION={version}",
            cwd=root,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )
        assert proc.stdout is not None
        async for raw in proc.stdout:
            sink(raw.decode("utf-8", "replace").rstrip("\n"))
        return await proc.wait()

    return spawn
