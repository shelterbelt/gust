"""Print a readable report of a trained model's evaluation metrics.

Reads models/eval/v{N}.json (written by training/train.py) and prints
micro/macro F1 plus the top-10 best and bottom-10 worst labels by F1.

CLI: `python -m training.eval --version N`
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def _format_row(entry: dict) -> str:
    return (
        f"  {entry['label']:30s} "
        f"F1={entry['f1']:.3f} "
        f"P={entry['precision']:.3f} "
        f"R={entry['recall']:.3f} "
        f"n={entry['support']}"
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Print a model's eval report.")
    parser.add_argument("--models", type=Path, default=Path("models"))
    parser.add_argument("--version", type=int, required=True)
    args = parser.parse_args(argv)

    eval_path = args.models / "eval" / f"v{args.version}.json"
    if not eval_path.exists():
        print(f"Eval file not found: {eval_path}", file=sys.stderr)
        return 1

    data = json.loads(eval_path.read_text())
    print(f"Model v{data['version']}")
    print(f"  micro-F1:   {data['micro_f1']:.3f}")
    print(f"  macro-F1:   {data['macro_f1']:.3f}")
    print(f"  train/test: {data['n_train']}/{data['n_test']}")

    per_label = sorted(data.get("per_label", []), key=lambda x: x["f1"], reverse=True)
    if not per_label:
        return 0

    n = min(10, len(per_label))
    print(f"\nTop {n} labels by F1:")
    for entry in per_label[:n]:
        print(_format_row(entry))
    print(f"\nBottom {n} labels by F1:")
    for entry in per_label[-n:]:
        print(_format_row(entry))
    return 0


if __name__ == "__main__":
    sys.exit(main())
