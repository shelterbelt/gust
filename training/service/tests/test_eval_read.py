"""Tests for the local eval-artifact reader.

The trainer writes models/eval/v{N}.json; the HUD panel shows the latest one.
The reader picks the highest version present and returns None when there are
none (no model trained yet).
"""

from __future__ import annotations

import json
from pathlib import Path

from training.service.eval_read import make_eval_reader


def _write_eval(models: Path, version: int, micro: float) -> None:
    eval_dir = models / "eval"
    eval_dir.mkdir(parents=True, exist_ok=True)
    (eval_dir / f"v{version}.json").write_text(
        json.dumps({"version": version, "micro_f1": micro, "macro_f1": 0.5,
                    "n_train": 100, "n_test": 20, "per_label": []})
    )


def test_returns_none_when_no_eval(tmp_path: Path) -> None:
    assert make_eval_reader(tmp_path / "models")() is None


def test_returns_latest_version(tmp_path: Path) -> None:
    models = tmp_path / "models"
    _write_eval(models, 1, 0.70)
    _write_eval(models, 12, 0.91)  # highest version wins (numeric, not lexical)
    _write_eval(models, 2, 0.80)

    data = make_eval_reader(models)()
    assert data["version"] == 12
    assert data["micro_f1"] == 0.91
