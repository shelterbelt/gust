"""Run-history persistence on the Suga volume.

Layout under the history root:
  history.jsonl   — one JSON object per retained run (the Run snapshot fields),
                    chronological by started_at
  logs/<id>.log   — the full captured output of that run

`save` upserts a run, writes its full log, and prunes to the last `keep` runs
(deleting orphaned log files). `load` returns the retained runs with their logs
so a restarted service can seed its in-memory store. RunManager depends on this
structurally (see HistorySink) — no import back into runs, no circular import.
"""

from __future__ import annotations

import json
from dataclasses import asdict
from pathlib import Path

from .runs import Run

DEFAULT_KEEP = 20


class RunHistory:
    def __init__(self, root: Path | str, *, keep: int = DEFAULT_KEEP) -> None:
        self.root = Path(root)
        self.keep = keep
        self.logs_dir = self.root / "logs"
        self.index_path = self.root / "history.jsonl"

    def save(self, run: Run, log: str) -> None:
        self.logs_dir.mkdir(parents=True, exist_ok=True)

        entries = [e for e in self._read_index() if e["id"] != run.id]
        entries.append(asdict(run))
        entries.sort(key=lambda e: e["started_at"])

        kept = entries[-self.keep :]
        kept_ids = {e["id"] for e in kept}

        self._write_log(run.id, log)
        self._write_index(kept)
        for entry in entries[: len(entries) - len(kept)]:
            if entry["id"] not in kept_ids:
                self._log_path(entry["id"]).unlink(missing_ok=True)

    def load(self) -> list[tuple[Run, str]]:
        return [(Run(**e), self._read_log(e["id"])) for e in self._read_index()]

    def _read_index(self) -> list[dict]:
        if not self.index_path.exists():
            return []
        lines = self.index_path.read_text(encoding="utf-8").splitlines()
        return [json.loads(line) for line in lines if line.strip()]

    def _write_index(self, entries: list[dict]) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        body = "".join(json.dumps(e) + "\n" for e in entries)
        self.index_path.write_text(body, encoding="utf-8")

    def _log_path(self, run_id: str) -> Path:
        return self.logs_dir / f"{run_id}.log"

    def _write_log(self, run_id: str, log: str) -> None:
        self._log_path(run_id).write_text(log, encoding="utf-8")

    def _read_log(self, run_id: str) -> str:
        path = self._log_path(run_id)
        return path.read_text(encoding="utf-8") if path.exists() else ""
