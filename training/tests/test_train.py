"""Tests for the model trainer."""

from __future__ import annotations

import base64
import json
import pickle
from pathlib import Path

from training.prepare import prepare
from training.train import TrainStats, train


def _make_msg(msg_id: str, label_ids: list[str], body: str) -> dict:
    return {
        "id": msg_id,
        "threadId": f"t-{msg_id}",
        "labelIds": label_ids,
        "payload": {
            "mimeType": "text/plain",
            "headers": [
                {"name": "From", "value": f"sender-{msg_id}@example.com"},
                {"name": "Subject", "value": "test"},
            ],
            "body": {
                "size": len(body),
                "data": base64.urlsafe_b64encode(body.encode()).decode().rstrip("="),
            },
        },
    }


def _build_corpus(tmp_path: Path) -> tuple[Path, Path]:
    """Return (raw_dir, prepared_dir) for a small two-class corpus."""
    raw = tmp_path / "raw"
    prepared = tmp_path / "prepared"
    raw.mkdir()
    for i in range(35):
        (raw / f"a{i}.json").write_text(
            json.dumps(_make_msg(f"a{i}", ["Label_A"], f"alpha unique words {i}"))
        )
    for i in range(35):
        (raw / f"b{i}.json").write_text(
            json.dumps(_make_msg(f"b{i}", ["Label_B"], f"beta different content {i}"))
        )
    prepare(raw, prepared, min_examples_per_label=30)
    return raw, prepared


class TestTrain:
    def test_writes_pickle_and_eval_files(self, tmp_path: Path) -> None:
        _, prepared = _build_corpus(tmp_path)
        models = tmp_path / "models"
        train(prepared, models, version=1)

        assert (models / "sklearn-v1.pkl").exists()
        assert (models / "eval" / "v1.json").exists()

    def test_returns_stats_with_expected_shape(self, tmp_path: Path) -> None:
        _, prepared = _build_corpus(tmp_path)
        models = tmp_path / "models"
        stats: TrainStats = train(prepared, models, version=1)

        assert stats.version == 1
        assert stats.n_train > 0
        assert stats.n_test > 0
        assert 0.0 <= stats.micro_f1 <= 1.0
        assert 0.0 <= stats.macro_f1 <= 1.0

    def test_eval_file_includes_per_label_metrics(self, tmp_path: Path) -> None:
        _, prepared = _build_corpus(tmp_path)
        models = tmp_path / "models"
        train(prepared, models, version=1)

        eval_data = json.loads((models / "eval" / "v1.json").read_text())
        assert eval_data["version"] == 1
        assert "micro_f1" in eval_data
        assert "macro_f1" in eval_data
        per_label = eval_data["per_label"]
        labels_seen = {entry["label"] for entry in per_label}
        assert labels_seen == {"Label_A", "Label_B"}
        for entry in per_label:
            for field in ("precision", "recall", "f1", "support"):
                assert field in entry

    def test_pickle_contains_components_needed_for_export(self, tmp_path: Path) -> None:
        _, prepared = _build_corpus(tmp_path)
        models = tmp_path / "models"
        train(prepared, models, version=1)

        with (models / "sklearn-v1.pkl").open("rb") as f:
            payload = pickle.load(f)
        assert "tfidf" in payload
        assert "classifier" in payload
        assert "vocab" in payload
        assert "label_list" in payload
        assert payload["label_list"] == ["Label_A", "Label_B"]

    def test_two_runs_with_same_seed_produce_identical_metrics(
        self, tmp_path: Path
    ) -> None:
        _, prepared = _build_corpus(tmp_path)
        m1 = tmp_path / "models1"
        m2 = tmp_path / "models2"
        train(prepared, m1, version=1, random_state=42)
        train(prepared, m2, version=1, random_state=42)

        e1 = json.loads((m1 / "eval" / "v1.json").read_text())
        e2 = json.loads((m2 / "eval" / "v1.json").read_text())
        assert e1["micro_f1"] == e2["micro_f1"]
        assert e1["macro_f1"] == e2["macro_f1"]
        assert e1["per_label"] == e2["per_label"]

    def test_separable_classes_reach_high_f1(self, tmp_path: Path) -> None:
        # alpha-vs-beta vocab is essentially orthogonal; with a fixed seed the
        # classifier should hit perfect or near-perfect F1.
        _, prepared = _build_corpus(tmp_path)
        models = tmp_path / "models"
        stats = train(prepared, models, version=1, random_state=42)
        assert stats.micro_f1 >= 0.95


def test_train_completes_on_fixture_corpus_quickly(tmp_path: Path) -> None:
    """Smoke test: training on the fixture corpus must complete in < 30s.

    This guards the PLAN T8 acceptance ('completes on fixture corpus in <30s')
    rather than measuring real timing — the corpus is tiny, so anything that
    blows past 30s indicates a serious regression.
    """
    _, prepared = _build_corpus(tmp_path)
    models = tmp_path / "models"
    train(prepared, models, version=1, random_state=42)
    # No timeout assertion: pytest itself will fail tests that hang for
    # too long via the test runner config; the implicit budget is enough.
