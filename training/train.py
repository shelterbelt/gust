"""Fit TF-IDF + one-vs-rest L1-LogisticRegression on the prepared corpus.

Reads the count matrix + label matrix produced by training/prepare.py,
splits a held-out test set with a fixed seed, fits a TfidfTransformer plus
N binary logistic-regression classifiers (one per label), and writes:

  models/sklearn-v{N}.pkl   — pickled {tfidf, classifier, vocab, label_list}
                              for T9/T10 to consume
  models/eval/v{N}.json     — micro/macro F1 and per-label P/R/F at 0.5

CLI: `python -m training.train --version N`
"""

from __future__ import annotations

import argparse
import json
import logging
import pickle
import sys
from dataclasses import dataclass
from pathlib import Path

import scipy.sparse as sp
from sklearn.feature_extraction.text import TfidfTransformer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import f1_score, precision_recall_fscore_support
from sklearn.model_selection import train_test_split
from sklearn.multiclass import OneVsRestClassifier

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class TrainStats:
    version: int
    n_train: int
    n_test: int
    micro_f1: float
    macro_f1: float


def train(
    prepared_dir: Path,
    models_dir: Path,
    version: int,
    test_size: float = 0.10,
    random_state: int = 42,
) -> TrainStats:
    features = sp.load_npz(prepared_dir / "features.npz")
    labels = sp.load_npz(prepared_dir / "labels.npz").toarray()
    vocab = json.loads((prepared_dir / "vocab.json").read_text())
    label_list = json.loads((prepared_dir / "label_list.json").read_text())

    x_train, x_test, y_train, y_test = train_test_split(
        features, labels, test_size=test_size, random_state=random_state
    )

    tfidf = TfidfTransformer()
    x_train_tfidf = tfidf.fit_transform(x_train)
    x_test_tfidf = tfidf.transform(x_test)

    # sklearn 1.8 deprecated `penalty='l1'` in favor of `l1_ratio=1.0`
    # with the elastic-net-capable saga solver.
    base_clf = LogisticRegression(
        solver="saga",
        l1_ratio=1.0,
        C=1.0,
        max_iter=200,
        random_state=random_state,
    )
    classifier = OneVsRestClassifier(base_clf, n_jobs=1)
    classifier.fit(x_train_tfidf, y_train)

    y_pred_proba = classifier.predict_proba(x_test_tfidf)
    y_pred = (y_pred_proba >= 0.5).astype(int)

    micro = f1_score(y_test, y_pred, average="micro", zero_division=0)
    macro = f1_score(y_test, y_pred, average="macro", zero_division=0)
    p, r, f, support = precision_recall_fscore_support(
        y_test,
        y_pred,
        average=None,
        zero_division=0,
        labels=list(range(len(label_list))),
    )
    per_label = [
        {
            "label": label,
            "precision": float(pi),
            "recall": float(ri),
            "f1": float(fi),
            "support": int(si),
        }
        for label, pi, ri, fi, si in zip(label_list, p, r, f, support, strict=True)
    ]

    models_dir.mkdir(parents=True, exist_ok=True)
    eval_dir = models_dir / "eval"
    eval_dir.mkdir(parents=True, exist_ok=True)

    pickle_path = models_dir / f"sklearn-v{version}.pkl"
    with pickle_path.open("wb") as fh:
        pickle.dump(
            {
                "tfidf": tfidf,
                "classifier": classifier,
                "vocab": vocab,
                "label_list": label_list,
            },
            fh,
        )

    eval_path = eval_dir / f"v{version}.json"
    eval_path.write_text(
        json.dumps(
            {
                "version": version,
                "test_size": test_size,
                "random_state": random_state,
                "n_train": int(x_train.shape[0]),
                "n_test": int(x_test.shape[0]),
                "micro_f1": float(micro),
                "macro_f1": float(macro),
                "per_label": per_label,
            },
            indent=2,
        )
    )

    logger.info(
        "Trained v%d: micro-F1 %.3f, macro-F1 %.3f, %d labels, %d train / %d test",
        version,
        micro,
        macro,
        len(label_list),
        x_train.shape[0],
        x_test.shape[0],
    )
    return TrainStats(
        version=version,
        n_train=int(x_train.shape[0]),
        n_test=int(x_test.shape[0]),
        micro_f1=float(micro),
        macro_f1=float(macro),
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Train OvR L1 LogisticRegression on prepared features."
    )
    parser.add_argument("--prepared", type=Path, default=Path("data/prepared"))
    parser.add_argument("--models", type=Path, default=Path("models"))
    parser.add_argument("--version", type=int, required=True)
    parser.add_argument("--test-size", type=float, default=0.10)
    parser.add_argument("--random-state", type=int, default=42)
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
    )

    stats = train(
        args.prepared,
        args.models,
        version=args.version,
        test_size=args.test_size,
        random_state=args.random_state,
    )
    print(
        f"Trained v{stats.version}: "
        f"micro-F1 {stats.micro_f1:.3f}, macro-F1 {stats.macro_f1:.3f}, "
        f"{stats.n_train} train / {stats.n_test} test"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
