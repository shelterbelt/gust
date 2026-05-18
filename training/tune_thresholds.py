"""Pick a per-label F1-optimal threshold and disable labels below the
precision floor.

For each label the trainer fitted, sweeps the threshold grid
{0.05, 0.10, ..., 0.95}, picks the threshold maximizing F1 on the held-out
test set, and marks the label `enabled=False` if its precision at that
threshold falls below the floor (default 0.85). Writes a sidecar JSON the
exporter (T10) folds into the final model artifact.

CLI: `python -m training.tune_thresholds --version N`
"""

from __future__ import annotations

import argparse
import json
import logging
import pickle
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import TypedDict

import numpy as np
import scipy.sparse as sp
from sklearn.metrics import precision_recall_fscore_support
from sklearn.model_selection import train_test_split

logger = logging.getLogger(__name__)


THRESHOLDS = [round(0.05 * i, 2) for i in range(1, 20)]


class LabelThreshold(TypedDict):
    label: str
    threshold: float
    f1: float
    precision: float
    recall: float
    enabled: bool


@dataclass(frozen=True)
class TuneStats:
    total: int
    enabled: int
    disabled: int


def tune_label_threshold(
    proba: np.ndarray,
    y_true: np.ndarray,
    precision_floor: float,
) -> LabelThreshold:
    """Pick the F1-optimal threshold for one binary label."""
    best: LabelThreshold = {
        "label": "",
        "threshold": 0.5,
        "f1": 0.0,
        "precision": 0.0,
        "recall": 0.0,
        "enabled": False,
    }
    for t in THRESHOLDS:
        preds = (proba >= t).astype(int)
        p, r, f, _ = precision_recall_fscore_support(
            y_true, preds, average="binary", zero_division=0
        )
        if f > best["f1"]:
            best = {
                "label": "",
                "threshold": t,
                "f1": float(f),
                "precision": float(p),
                "recall": float(r),
                "enabled": False,
            }
    best["enabled"] = best["precision"] >= precision_floor
    return best


def tune(
    prepared_dir: Path,
    pickle_path: Path,
    out_path: Path,
    precision_floor: float = 0.85,
    test_size: float = 0.10,
    random_state: int = 42,
) -> TuneStats:
    features = sp.load_npz(prepared_dir / "features.npz")
    labels = sp.load_npz(prepared_dir / "labels.npz").toarray()

    with pickle_path.open("rb") as fh:
        payload = pickle.load(fh)
    tfidf = payload["tfidf"]
    classifier = payload["classifier"]
    label_list: list[str] = payload["label_list"]

    # Same split as training (matching seed) so we tune on the same test set.
    _, x_test, _, y_test = train_test_split(
        features, labels, test_size=test_size, random_state=random_state
    )
    x_test_tfidf = tfidf.transform(x_test)
    proba = classifier.predict_proba(x_test_tfidf)

    results: list[LabelThreshold] = []
    for col, label in enumerate(label_list):
        result = tune_label_threshold(proba[:, col], y_test[:, col], precision_floor)
        result["label"] = label
        results.append(result)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(
        json.dumps(
            {
                "precision_floor": precision_floor,
                "thresholds_searched": THRESHOLDS,
                "labels": results,
            },
            indent=2,
        )
    )

    enabled = sum(1 for r in results if r["enabled"])
    disabled = len(results) - enabled
    logger.info(
        "Tuned thresholds for %d labels (%d enabled, %d disabled at precision >= %.2f)",
        len(results),
        enabled,
        disabled,
        precision_floor,
    )
    for r in results:
        flag = "ENABLED " if r["enabled"] else "disabled"
        logger.info(
            "  %s %s: t=%.2f f1=%.3f p=%.3f r=%.3f",
            flag,
            r["label"],
            r["threshold"],
            r["f1"],
            r["precision"],
            r["recall"],
        )

    return TuneStats(total=len(results), enabled=enabled, disabled=disabled)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Pick per-label thresholds; disable below the precision floor."
    )
    parser.add_argument("--prepared", type=Path, default=Path("data/prepared"))
    parser.add_argument("--models", type=Path, default=Path("models"))
    parser.add_argument("--version", type=int, required=True)
    parser.add_argument("--precision-floor", type=float, default=0.85)
    parser.add_argument("--test-size", type=float, default=0.10)
    parser.add_argument("--random-state", type=int, default=42)
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
    )

    pickle_path = args.models / f"sklearn-v{args.version}.pkl"
    out_path = args.models / f"thresholds-v{args.version}.json"
    stats = tune(
        args.prepared,
        pickle_path,
        out_path,
        precision_floor=args.precision_floor,
        test_size=args.test_size,
        random_state=args.random_state,
    )
    print(
        f"Tuned v{args.version}: {stats.enabled}/{stats.total} labels enabled "
        f"(precision floor {args.precision_floor})"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
