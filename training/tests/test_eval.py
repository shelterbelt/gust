"""Tests for the eval-report CLI."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from training.eval import main


def _write_eval(models_dir: Path, version: int, per_label: list[dict]) -> None:
    eval_dir = models_dir / "eval"
    eval_dir.mkdir(parents=True, exist_ok=True)
    (eval_dir / f"v{version}.json").write_text(
        json.dumps({
            "version": version,
            "test_size": 0.10,
            "random_state": 42,
            "n_train": 90,
            "n_test": 10,
            "micro_f1": 0.812,
            "macro_f1": 0.654,
            "per_label": per_label,
        })
    )


def test_prints_micro_and_macro_f1(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    _write_eval(
        tmp_path,
        1,
        [{"label": "Label_X", "precision": 0.9, "recall": 0.8, "f1": 0.85, "support": 5}],
    )
    exit_code = main(["--models", str(tmp_path), "--version", "1"])
    assert exit_code == 0
    out = capsys.readouterr().out
    assert "micro-F1" in out
    assert "0.812" in out
    assert "macro-F1" in out
    assert "0.654" in out


def test_prints_top_and_bottom_labels_by_f1(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    per_label = [
        {"label": f"Label_{i}", "precision": 0.9, "recall": 0.9, "f1": i / 100, "support": 5}
        for i in range(20)
    ]
    _write_eval(tmp_path, 1, per_label)
    main(["--models", str(tmp_path), "--version", "1"])
    out = capsys.readouterr().out
    # Best label (F1=0.19, "Label_19") should appear; worst (F1=0.00,
    # "Label_0") should too.
    assert "Label_19" in out
    assert "Label_0 " in out  # trailing space disambiguates from Label_01 etc.
    assert "Top" in out
    assert "Bottom" in out


def test_errors_when_eval_file_missing(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    exit_code = main(["--models", str(tmp_path), "--version", "99"])
    assert exit_code == 1
    err = capsys.readouterr().err
    assert "not found" in err.lower()
