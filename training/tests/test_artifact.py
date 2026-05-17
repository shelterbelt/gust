"""Tests for the model-artifact read/write contract."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from training.artifact import (
    SCHEMA_VERSION,
    Artifact,
    ArtifactMetadata,
    LabelEntry,
    LabelWeights,
    read_artifact,
    write_artifact,
)

EXAMPLE_PATH = Path("models/example.json")


def _minimal_artifact() -> Artifact:
    return Artifact(
        schema_version=SCHEMA_VERSION,
        model_version=7,
        created_at="2026-05-17T00:00:00Z",
        metadata=ArtifactMetadata(
            training_corpus_size=42,
            vocab_size=2,
            label_count=1,
            eval_micro_f1=0.5,
            eval_macro_f1=0.4,
            precision_floor=0.85,
            featurization_version=1,
        ),
        vocab={"alpha": 0, "beta": 1},
        idf=[1.5, 2.5],
        labels=[
            LabelEntry(
                id="Label_X",
                name="X",
                enabled=True,
                threshold=0.5,
                intercept=-0.25,
                weights=LabelWeights(indices=[0, 1], values=[0.1, -0.2]),
            )
        ],
    )


class TestReadExample:
    def test_reads_committed_example(self) -> None:
        artifact = read_artifact(EXAMPLE_PATH)

        assert artifact.schema_version == 1
        assert artifact.model_version == 1
        assert artifact.metadata.vocab_size == 50
        assert artifact.metadata.label_count == 5
        assert len(artifact.vocab) == 50
        assert len(artifact.idf) == 50
        assert len(artifact.labels) == 5

    def test_label_fields_round_trip(self) -> None:
        artifact = read_artifact(EXAMPLE_PATH)
        newsletter = next(label for label in artifact.labels if label.id == "Label_NEWSLETTER")

        assert newsletter.name == "Newsletter"
        assert newsletter.enabled is True
        assert newsletter.threshold == pytest.approx(0.42)
        assert newsletter.intercept == pytest.approx(-1.82)
        assert newsletter.weights.indices[0] == 0
        assert newsletter.weights.values[0] == pytest.approx(1.45)
        assert len(newsletter.weights.indices) == len(newsletter.weights.values)

    def test_disabled_label_flag_preserved(self) -> None:
        artifact = read_artifact(EXAMPLE_PATH)
        work = next(label for label in artifact.labels if label.id == "Label_WORK")
        assert work.enabled is False


class TestRoundTrip:
    def test_write_then_read_is_identical(self, tmp_path: Path) -> None:
        original = _minimal_artifact()
        path = tmp_path / "model.json"

        write_artifact(path, original)
        round_tripped = read_artifact(path)

        assert round_tripped == original

    def test_writer_uses_documented_json_shape(self, tmp_path: Path) -> None:
        artifact = _minimal_artifact()
        path = tmp_path / "model.json"

        write_artifact(path, artifact)
        raw = json.loads(path.read_text())

        assert raw["schemaVersion"] == SCHEMA_VERSION
        assert raw["modelVersion"] == 7
        assert raw["metadata"]["trainingCorpusSize"] == 42
        assert raw["metadata"]["featurizationVersion"] == 1
        assert raw["vocab"] == {"alpha": 0, "beta": 1}
        assert raw["idf"] == [1.5, 2.5]
        assert raw["labels"][0]["id"] == "Label_X"
        assert raw["labels"][0]["weights"] == {"indices": [0, 1], "values": [0.1, -0.2]}


class TestValidation:
    def test_rejects_unsupported_schema_version(self, tmp_path: Path) -> None:
        path = tmp_path / "bad.json"
        path.write_text(json.dumps({"schemaVersion": 999, "modelVersion": 1}))
        with pytest.raises(ValueError, match="schemaVersion"):
            read_artifact(path)

    def test_rejects_mismatched_idf_length(self, tmp_path: Path) -> None:
        bad = {
            "schemaVersion": 1,
            "modelVersion": 1,
            "createdAt": "2026-05-17T00:00:00Z",
            "metadata": {
                "trainingCorpusSize": 1,
                "vocabSize": 2,
                "labelCount": 0,
                "evalMicroF1": 0,
                "evalMacroF1": 0,
                "precisionFloor": 0.85,
                "featurizationVersion": 1,
            },
            "vocab": {"a": 0, "b": 1},
            "idf": [1.0],
            "labels": [],
        }
        path = tmp_path / "bad.json"
        path.write_text(json.dumps(bad))
        with pytest.raises(ValueError, match="idf"):
            read_artifact(path)

    def test_rejects_mismatched_weights_lengths(self, tmp_path: Path) -> None:
        bad = {
            "schemaVersion": 1,
            "modelVersion": 1,
            "createdAt": "2026-05-17T00:00:00Z",
            "metadata": {
                "trainingCorpusSize": 1,
                "vocabSize": 1,
                "labelCount": 1,
                "evalMicroF1": 0,
                "evalMacroF1": 0,
                "precisionFloor": 0.85,
                "featurizationVersion": 1,
            },
            "vocab": {"a": 0},
            "idf": [1.0],
            "labels": [
                {
                    "id": "Label_X",
                    "name": "X",
                    "enabled": True,
                    "threshold": 0.5,
                    "intercept": 0,
                    "weights": {"indices": [0, 1], "values": [0.1]},
                }
            ],
        }
        path = tmp_path / "bad.json"
        path.write_text(json.dumps(bad))
        with pytest.raises(ValueError, match="weights"):
            read_artifact(path)
