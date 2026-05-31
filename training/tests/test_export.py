"""Tests for the JSON artifact exporter."""

from __future__ import annotations

import base64
import json
import pickle
from pathlib import Path

import numpy as np
import scipy.sparse as sp
from sklearn.model_selection import train_test_split

from training.artifact import SCHEMA_VERSION, read_artifact
from training.export import export, predict_with_artifact
from training.prepare import FEATURIZATION_VERSION, prepare
from training.train import train
from training.tune_thresholds import tune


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


def _full_pipeline(tmp_path: Path, *, precision_floor: float = 0.85) -> Path:
    """Run prepare → train → tune; return prepared_dir for round-trip tests."""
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
    tune(
        prepared,
        models / "sklearn-v1.pkl",
        models / "thresholds-v1.json",
        precision_floor=precision_floor,
    )
    return prepared


class TestExportArtifact:
    def test_export_produces_valid_schema(self, tmp_path: Path) -> None:
        _full_pipeline(tmp_path)
        models = tmp_path / "models"
        out = models / "model-v1.json"
        export(
            pickle_path=models / "sklearn-v1.pkl",
            thresholds_path=models / "thresholds-v1.json",
            eval_path=models / "eval" / "v1.json",
            out_path=out,
            model_version=1,
        )

        # read_artifact (T2) does full schema validation.
        artifact = read_artifact(out)
        assert artifact.schema_version == SCHEMA_VERSION
        assert artifact.model_version == 1
        assert artifact.metadata.featurization_version == FEATURIZATION_VERSION
        assert artifact.metadata.label_count == len(artifact.labels) == 2
        assert artifact.metadata.vocab_size == len(artifact.vocab)
        assert artifact.metadata.precision_floor == 0.85

    def test_thresholds_and_enabled_flag_are_preserved(self, tmp_path: Path) -> None:
        _full_pipeline(tmp_path)
        models = tmp_path / "models"
        out = models / "model-v1.json"
        export(
            pickle_path=models / "sklearn-v1.pkl",
            thresholds_path=models / "thresholds-v1.json",
            eval_path=models / "eval" / "v1.json",
            out_path=out,
            model_version=1,
        )

        thresholds = json.loads(
            (models / "thresholds-v1.json").read_text()
        )["labels"]
        by_label_tuned = {entry["label"]: entry for entry in thresholds}

        artifact = read_artifact(out)
        for label in artifact.labels:
            tuned = by_label_tuned[label.id]
            assert label.threshold == tuned["threshold"]
            assert label.enabled == tuned["enabled"]

    def test_weights_are_sparse_with_no_zero_values(self, tmp_path: Path) -> None:
        _full_pipeline(tmp_path)
        models = tmp_path / "models"
        out = models / "model-v1.json"
        export(
            pickle_path=models / "sklearn-v1.pkl",
            thresholds_path=models / "thresholds-v1.json",
            eval_path=models / "eval" / "v1.json",
            out_path=out,
            model_version=1,
        )
        artifact = read_artifact(out)
        for label in artifact.labels:
            # L1-induced zeros must be dropped at export time.
            assert all(v != 0.0 for v in label.weights.values)
            # Indices must match values 1:1.
            assert len(label.weights.indices) == len(label.weights.values)

    def test_artifact_size_is_small_for_fixture_corpus(self, tmp_path: Path) -> None:
        _full_pipeline(tmp_path)
        models = tmp_path / "models"
        out = models / "model-v1.json"
        export(
            pickle_path=models / "sklearn-v1.pkl",
            thresholds_path=models / "thresholds-v1.json",
            eval_path=models / "eval" / "v1.json",
            out_path=out,
            model_version=1,
        )
        size = out.stat().st_size
        assert size < 100_000, f"Fixture artifact larger than 100KB: {size} bytes"


class TestRoundTrip:
    """Predictions from the JSON-loaded artifact must match sklearn within 1e-6."""

    def test_artifact_predict_matches_sklearn_on_test_set(self, tmp_path: Path) -> None:
        prepared = _full_pipeline(tmp_path)
        models = tmp_path / "models"
        out = models / "model-v1.json"
        export(
            pickle_path=models / "sklearn-v1.pkl",
            thresholds_path=models / "thresholds-v1.json",
            eval_path=models / "eval" / "v1.json",
            out_path=out,
            model_version=1,
        )

        with (models / "sklearn-v1.pkl").open("rb") as fh:
            payload = pickle.load(fh)
        features = sp.load_npz(prepared / "features.npz")
        labels = sp.load_npz(prepared / "labels.npz").toarray()
        _, x_test, _, _ = train_test_split(
            features, labels, test_size=0.10, random_state=42
        )
        sklearn_proba = payload["classifier"].predict_proba(
            payload["tfidf"].transform(x_test)
        )

        artifact = read_artifact(out)
        x_dense = x_test.toarray()
        our_proba = np.vstack(
            [predict_with_artifact(artifact, row) for row in x_dense]
        )

        np.testing.assert_allclose(our_proba, sklearn_proba, atol=1e-6, rtol=0)
