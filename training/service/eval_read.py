"""Read the latest local eval artifact for the HUD's metrics panel.

The pipeline writes models/eval/v{N}.json (micro/macro F1, train/test counts,
per-label rows). The HUD shows the most recent one — the highest version number
present — or nothing if no model has been trained yet. `make_eval_reader`
returns a no-arg callable so it can be injected into the app like the worker's
readEval seam.
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable
from pathlib import Path

from .make_runner import REPO_ROOT

_VERSION_RE = re.compile(r"^v(\d+)\.json$")


def make_eval_reader(models_dir: Path | str | None = None) -> Callable[[], dict | None]:
    root = Path(models_dir) if models_dir is not None else REPO_ROOT / "models"

    def read_latest_eval() -> dict | None:
        eval_dir = root / "eval"
        if not eval_dir.is_dir():
            return None
        best: tuple[int, Path] | None = None
        for path in eval_dir.glob("v*.json"):
            match = _VERSION_RE.match(path.name)
            if match is None:
                continue
            version = int(match.group(1))
            if best is None or version > best[0]:
                best = (version, path)
        if best is None:
            return None
        return json.loads(best[1].read_text(encoding="utf-8"))

    return read_latest_eval
