"""Serialize the trained sklearn pipeline + thresholds into a JSON artifact.

Produces models/model-v{N}.json matching the schema documented in
models/README.md and loaded by both src/model/load.ts (TS runtime) and
training/artifact.py (Python).

L1-induced zero weights are dropped at export time so the on-disk
representation is sparse.

Includes `predict_with_artifact` — a NumPy reference implementation of
inference using the JSON artifact. It is the Python answer key the
TypeScript runtime (T13/T14) must match byte-for-byte. The export
round-trip test verifies predict_with_artifact agrees with sklearn
within 1e-6 on the held-out test set.

CLI: `python -m training.export --version N`
"""

from __future__ import annotations

import argparse
import json
import logging
import pickle
import sys
from datetime import UTC, datetime
from pathlib import Path

import numpy as np

from training.artifact import (
    SCHEMA_VERSION,
    Artifact,
    ArtifactMetadata,
    LabelEntry,
    LabelWeights,
    read_artifact,
    write_artifact,
)
from training.prepare import FEATURIZATION_VERSION

logger = logging.getLogger(__name__)


def _now_iso() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def export(
    pickle_path: Path,
    thresholds_path: Path,
    eval_path: Path,
    out_path: Path,
    model_version: int,
) -> Artifact:
    with pickle_path.open("rb") as fh:
        payload = pickle.load(fh)
    tfidf = payload["tfidf"]
    classifier = payload["classifier"]
    vocab: dict[str, int] = payload["vocab"]
    label_list: list[str] = payload["label_list"]

    thresholds_doc = json.loads(thresholds_path.read_text())
    precision_floor = float(thresholds_doc["precision_floor"])
    tuned_by_label = {entry["label"]: entry for entry in thresholds_doc["labels"]}

    eval_doc = json.loads(eval_path.read_text())
    micro_f1 = float(eval_doc["micro_f1"])
    macro_f1 = float(eval_doc["macro_f1"])
    training_corpus_size = int(eval_doc.get("n_train", 0)) + int(eval_doc.get("n_test", 0))

    idf = [float(x) for x in tfidf.idf_]

    labels: list[LabelEntry] = []
    for col, label_id in enumerate(label_list):
        estimator = classifier.estimators_[col]
        coef = np.asarray(estimator.coef_).ravel()
        intercept = float(np.asarray(estimator.intercept_).ravel()[0])
        nonzero = np.flatnonzero(coef)
        weights = LabelWeights(
            indices=[int(i) for i in nonzero.tolist()],
            values=[float(coef[i]) for i in nonzero.tolist()],
        )
        tuned = tuned_by_label[label_id]
        labels.append(
            LabelEntry(
                id=label_id,
                # No display-name lookup yet; runtime uses id verbatim. The
                # name can be enriched later by feeding pull_data.py's
                # list_labels() output through prepare/export.
                name=label_id,
                enabled=bool(tuned["enabled"]),
                threshold=float(tuned["threshold"]),
                intercept=intercept,
                weights=weights,
            )
        )

    artifact = Artifact(
        schema_version=SCHEMA_VERSION,
        model_version=model_version,
        created_at=_now_iso(),
        metadata=ArtifactMetadata(
            training_corpus_size=training_corpus_size,
            vocab_size=len(vocab),
            label_count=len(label_list),
            eval_micro_f1=micro_f1,
            eval_macro_f1=macro_f1,
            precision_floor=precision_floor,
            featurization_version=FEATURIZATION_VERSION,
        ),
        vocab=dict(vocab),
        idf=idf,
        labels=labels,
    )

    write_artifact(out_path, artifact)
    logger.info(
        "Exported v%d to %s (%d labels, %d vocab, %d KB on disk)",
        model_version,
        out_path,
        len(labels),
        len(vocab),
        out_path.stat().st_size // 1024,
    )
    return artifact


# ---- Reference inference (Python; TS T13/T14 must match) ----------------


def _sigmoid(x: float) -> float:
    return 1.0 / (1.0 + np.exp(-x))


def predict_with_artifact(artifact: Artifact, counts: np.ndarray) -> np.ndarray:
    """Compute per-label probabilities for a single message's count vector.

    counts: dense float array of length vocab_size; counts[i] is the raw
    occurrence count for vocab feature i. Returns an array of length
    len(labels) with the per-label probability under the TF-IDF + binary
    logistic regression model. Mirrors sklearn's TfidfTransformer
    (smooth_idf=True, sublinear_tf=False, norm='l2') + LogisticRegression
    pipeline byte-for-byte.
    """
    if counts.shape != (artifact.metadata.vocab_size,):
        raise ValueError(
            f"counts has shape {counts.shape}; expected ({artifact.metadata.vocab_size},)"
        )
    tfidf = counts.astype(np.float64) * np.asarray(artifact.idf, dtype=np.float64)
    norm = float(np.linalg.norm(tfidf))
    if norm > 0:
        tfidf = tfidf / norm

    scores = np.zeros(len(artifact.labels), dtype=np.float64)
    for i, label in enumerate(artifact.labels):
        dot = 0.0
        for idx, w in zip(label.weights.indices, label.weights.values, strict=True):
            dot += w * float(tfidf[idx])
        scores[i] = _sigmoid(dot + label.intercept)
    return scores


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Serialize the sklearn pickle + thresholds into a JSON artifact."
    )
    parser.add_argument("--models", type=Path, default=Path("models"))
    parser.add_argument("--version", type=int, required=True)
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
    )

    pickle_path = args.models / f"sklearn-v{args.version}.pkl"
    thresholds_path = args.models / f"thresholds-v{args.version}.json"
    eval_path = args.models / "eval" / f"v{args.version}.json"
    out_path = args.models / f"model-v{args.version}.json"

    artifact = export(
        pickle_path=pickle_path,
        thresholds_path=thresholds_path,
        eval_path=eval_path,
        out_path=out_path,
        model_version=args.version,
    )
    # Confirm the file we just wrote round-trips through the loader.
    _ = read_artifact(out_path)
    print(
        f"Exported v{args.version} to {out_path} "
        f"({artifact.metadata.label_count} labels, "
        f"{artifact.metadata.vocab_size} vocab)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
