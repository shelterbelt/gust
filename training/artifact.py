"""Read/write helpers for the JSON model artifact.

The on-disk schema is documented in models/README.md. This module is the
Python side of the language contract; the TypeScript side lives in
src/model/load.ts. Both must accept the same files.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 1


@dataclass(frozen=True)
class ArtifactMetadata:
    training_corpus_size: int
    vocab_size: int
    label_count: int
    eval_micro_f1: float
    eval_macro_f1: float
    precision_floor: float
    featurization_version: int


@dataclass(frozen=True)
class LabelWeights:
    indices: list[int]
    values: list[float]


@dataclass(frozen=True)
class LabelEntry:
    id: str
    name: str
    enabled: bool
    threshold: float
    intercept: float
    weights: LabelWeights


@dataclass(frozen=True)
class Artifact:
    schema_version: int
    model_version: int
    created_at: str
    metadata: ArtifactMetadata
    vocab: dict[str, int]
    idf: list[float]
    labels: list[LabelEntry] = field(default_factory=list)


# ---- Read ----------------------------------------------------------------


def read_artifact(path: Path | str) -> Artifact:
    p = Path(path)
    raw = json.loads(p.read_text())
    if not isinstance(raw, dict):
        raise ValueError(f"Model artifact at {p}: root must be a JSON object.")

    schema_version = _expect_int(raw, "schemaVersion", p)
    if schema_version != SCHEMA_VERSION:
        raise ValueError(
            f"Model artifact at {p} has schemaVersion {schema_version}, "
            f"but this build supports schemaVersion {SCHEMA_VERSION}."
        )

    metadata = _parse_metadata(raw.get("metadata"), p)

    vocab_raw = raw.get("vocab")
    if not isinstance(vocab_raw, dict):
        raise ValueError(f"Model artifact at {p}: vocab must be an object.")
    vocab: dict[str, int] = {}
    for k, v in vocab_raw.items():
        if not isinstance(k, str) or not isinstance(v, int) or isinstance(v, bool):
            raise ValueError(f"Model artifact at {p}: vocab[{k!r}] must map str -> int.")
        vocab[k] = v
    if len(vocab) != metadata.vocab_size:
        raise ValueError(
            f"Model artifact at {p}: vocab has {len(vocab)} entries but "
            f"metadata.vocabSize is {metadata.vocab_size}."
        )

    idf_raw = raw.get("idf")
    if not isinstance(idf_raw, list) or not all(isinstance(x, (int, float)) for x in idf_raw):
        raise ValueError(f"Model artifact at {p}: idf must be an array of numbers.")
    idf = [float(x) for x in idf_raw]
    if len(idf) != metadata.vocab_size:
        raise ValueError(
            f"Model artifact at {p}: idf length {len(idf)} does not match "
            f"metadata.vocabSize {metadata.vocab_size}."
        )

    labels_raw = raw.get("labels")
    if not isinstance(labels_raw, list):
        raise ValueError(f"Model artifact at {p}: labels must be an array.")
    labels = [_parse_label(entry, i, p) for i, entry in enumerate(labels_raw)]

    return Artifact(
        schema_version=schema_version,
        model_version=_expect_int(raw, "modelVersion", p),
        created_at=_expect_str(raw, "createdAt", p),
        metadata=metadata,
        vocab=vocab,
        idf=idf,
        labels=labels,
    )


def _parse_metadata(raw: Any, p: Path) -> ArtifactMetadata:
    if not isinstance(raw, dict):
        raise ValueError(f"Model artifact at {p}: metadata must be an object.")
    return ArtifactMetadata(
        training_corpus_size=_expect_int(raw, "trainingCorpusSize", p, prefix="metadata."),
        vocab_size=_expect_int(raw, "vocabSize", p, prefix="metadata."),
        label_count=_expect_int(raw, "labelCount", p, prefix="metadata."),
        eval_micro_f1=_expect_float(raw, "evalMicroF1", p, prefix="metadata."),
        eval_macro_f1=_expect_float(raw, "evalMacroF1", p, prefix="metadata."),
        precision_floor=_expect_float(raw, "precisionFloor", p, prefix="metadata."),
        featurization_version=_expect_int(raw, "featurizationVersion", p, prefix="metadata."),
    )


def _parse_label(raw: Any, index: int, p: Path) -> LabelEntry:
    if not isinstance(raw, dict):
        raise ValueError(f"Model artifact at {p}: labels[{index}] must be an object.")
    weights_raw = raw.get("weights")
    if not isinstance(weights_raw, dict):
        raise ValueError(f"Model artifact at {p}: labels[{index}].weights must be an object.")
    indices_raw = weights_raw.get("indices")
    values_raw = weights_raw.get("values")
    if not isinstance(indices_raw, list) or not all(
        isinstance(x, int) and not isinstance(x, bool) for x in indices_raw
    ):
        raise ValueError(
            f"Model artifact at {p}: labels[{index}].weights.indices "
            "must be an array of ints."
        )
    if not isinstance(values_raw, list) or not all(
        isinstance(x, (int, float)) for x in values_raw
    ):
        raise ValueError(
            f"Model artifact at {p}: labels[{index}].weights.values "
            "must be an array of numbers."
        )
    if len(indices_raw) != len(values_raw):
        raise ValueError(
            f"Model artifact at {p}: labels[{index}].weights has "
            f"{len(indices_raw)} indices but {len(values_raw)} values."
        )
    return LabelEntry(
        id=_expect_str(raw, "id", p, prefix=f"labels[{index}]."),
        name=_expect_str(raw, "name", p, prefix=f"labels[{index}]."),
        enabled=_expect_bool(raw, "enabled", p, prefix=f"labels[{index}]."),
        threshold=_expect_float(raw, "threshold", p, prefix=f"labels[{index}]."),
        intercept=_expect_float(raw, "intercept", p, prefix=f"labels[{index}]."),
        weights=LabelWeights(
            indices=list(indices_raw),
            values=[float(x) for x in values_raw],
        ),
    )


# ---- Write ---------------------------------------------------------------


def write_artifact(path: Path | str, artifact: Artifact) -> None:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(_to_json(artifact), indent=2) + "\n")


def _to_json(artifact: Artifact) -> dict[str, Any]:
    return {
        "schemaVersion": artifact.schema_version,
        "modelVersion": artifact.model_version,
        "createdAt": artifact.created_at,
        "metadata": _metadata_to_json(artifact.metadata),
        "vocab": dict(artifact.vocab),
        "idf": list(artifact.idf),
        "labels": [_label_to_json(label) for label in artifact.labels],
    }


def _metadata_to_json(meta: ArtifactMetadata) -> dict[str, Any]:
    return {
        "trainingCorpusSize": meta.training_corpus_size,
        "vocabSize": meta.vocab_size,
        "labelCount": meta.label_count,
        "evalMicroF1": meta.eval_micro_f1,
        "evalMacroF1": meta.eval_macro_f1,
        "precisionFloor": meta.precision_floor,
        "featurizationVersion": meta.featurization_version,
    }


def _label_to_json(label: LabelEntry) -> dict[str, Any]:
    return {
        "id": label.id,
        "name": label.name,
        "enabled": label.enabled,
        "threshold": label.threshold,
        "intercept": label.intercept,
        "weights": {
            "indices": list(label.weights.indices),
            "values": list(label.weights.values),
        },
    }


# ---- Type-narrowing helpers ----------------------------------------------


def _expect_int(obj: dict[str, Any], key: str, p: Path, prefix: str = "") -> int:
    v = obj.get(key)
    if not isinstance(v, int) or isinstance(v, bool):
        raise ValueError(f"Model artifact at {p}: {prefix}{key} must be an integer.")
    return v


def _expect_float(obj: dict[str, Any], key: str, p: Path, prefix: str = "") -> float:
    v = obj.get(key)
    if not isinstance(v, (int, float)) or isinstance(v, bool):
        raise ValueError(f"Model artifact at {p}: {prefix}{key} must be a number.")
    return float(v)


def _expect_str(obj: dict[str, Any], key: str, p: Path, prefix: str = "") -> str:
    v = obj.get(key)
    if not isinstance(v, str):
        raise ValueError(f"Model artifact at {p}: {prefix}{key} must be a string.")
    return v


def _expect_bool(obj: dict[str, Any], key: str, p: Path, prefix: str = "") -> bool:
    v = obj.get(key)
    if not isinstance(v, bool):
        raise ValueError(f"Model artifact at {p}: {prefix}{key} must be a boolean.")
    return v


__all__ = [
    "SCHEMA_VERSION",
    "Artifact",
    "ArtifactMetadata",
    "LabelEntry",
    "LabelWeights",
    "read_artifact",
    "write_artifact",
]
