"""Tests for the per-label threshold tuner."""

from __future__ import annotations

import base64
import json
from pathlib import Path

import numpy as np

from training.prepare import prepare
from training.train import train
from training.tune_thresholds import THRESHOLDS, tune, tune_label_threshold

# ---- Unit-level tune_label_threshold -------------------------------------


class TestTuneLabelThreshold:
    def test_perfectly_separable_yields_f1_one_and_enabled(self) -> None:
        proba = np.array([0.9, 0.7, 0.6, 0.4, 0.3, 0.1])
        y_true = np.array([1, 1, 1, 0, 0, 0])
        result = tune_label_threshold(proba, y_true, precision_floor=0.85)
        assert result["f1"] == 1.0
        assert result["precision"] == 1.0
        assert result["enabled"] is True
        assert 0.40 < result["threshold"] <= 0.60

    def test_disables_when_best_precision_below_floor(self) -> None:
        # Cannot achieve precision >= 0.7 at any threshold: at every
        # cutoff that catches a true positive, at least one of the
        # high-scoring negatives is also above.
        proba = np.array([0.9, 0.9, 0.9, 0.85, 0.85])
        y_true = np.array([1, 0, 0, 1, 0])
        result = tune_label_threshold(proba, y_true, precision_floor=0.7)
        assert result["enabled"] is False
        assert result["precision"] < 0.7

    def test_returns_default_for_label_with_no_positives(self) -> None:
        proba = np.array([0.1, 0.2, 0.3])
        y_true = np.array([0, 0, 0])
        result = tune_label_threshold(proba, y_true, precision_floor=0.85)
        assert result["f1"] == 0.0
        assert result["enabled"] is False

    def test_searches_documented_threshold_grid(self) -> None:
        # Threshold grid is 0.05 .. 0.95 step 0.05 (19 values).
        assert THRESHOLDS == [round(0.05 * i, 2) for i in range(1, 20)]


# ---- Integration with train pickle ---------------------------------------


def _make_msg(msg_id: str, label_ids: list[str], body: str) -> dict:
    return {
        "id": msg_id,
        "threadId": f"t-{msg_id}",
        "labelIds": label_ids,
        "payload": {
            "mimeType": "text/plain",
            "headers": [
                {"name": "From", "value": f"sender-{msg_id}@example.com"},
                {"name": "Subject", "value": "subject"},
            ],
            "body": {
                "size": len(body),
                "data": base64.urlsafe_b64encode(body.encode()).decode().rstrip("="),
            },
        },
    }


def _train_corpus(tmp_path: Path) -> tuple[Path, Path]:
    raw = tmp_path / "raw"
    prepared = tmp_path / "prepared"
    models = tmp_path / "models"
    raw.mkdir()
    for i in range(35):
        (raw / f"a{i}.json").write_text(
            json.dumps(_make_msg(f"a{i}", ["Label_A"], f"alpha keyword {i}"))
        )
    for i in range(35):
        (raw / f"b{i}.json").write_text(
            json.dumps(_make_msg(f"b{i}", ["Label_B"], f"beta different {i}"))
        )
    prepare(raw, prepared, min_examples_per_label=30)
    train(prepared, models, version=1, random_state=42)
    return prepared, models


class TestTuneEndToEnd:
    def test_writes_thresholds_sidecar_with_expected_shape(self, tmp_path: Path) -> None:
        prepared, models = _train_corpus(tmp_path)
        out = models / "thresholds-v1.json"
        stats = tune(prepared, models / "sklearn-v1.pkl", out, precision_floor=0.85)

        assert out.exists()
        data = json.loads(out.read_text())
        assert data["precision_floor"] == 0.85
        assert data["thresholds_searched"] == THRESHOLDS
        labels = data["labels"]
        assert {entry["label"] for entry in labels} == {"Label_A", "Label_B"}
        for entry in labels:
            for k in ("threshold", "f1", "precision", "recall", "enabled"):
                assert k in entry
        assert stats.total == 2

    def test_well_separated_labels_are_enabled(self, tmp_path: Path) -> None:
        prepared, models = _train_corpus(tmp_path)
        out = models / "thresholds-v1.json"
        tune(prepared, models / "sklearn-v1.pkl", out, precision_floor=0.85)

        data = json.loads(out.read_text())
        for entry in data["labels"]:
            assert entry["enabled"] is True, f"Expected {entry['label']} enabled"

    def test_high_precision_floor_disables_labels(self, tmp_path: Path) -> None:
        prepared, models = _train_corpus(tmp_path)
        out = models / "thresholds-v1.json"
        # Set a floor higher than any classifier can deliver on this tiny
        # corpus.
        tune(prepared, models / "sklearn-v1.pkl", out, precision_floor=1.01)

        data = json.loads(out.read_text())
        for entry in data["labels"]:
            assert entry["enabled"] is False
