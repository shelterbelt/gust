"""Publish a trained model artifact to a GCS bucket.

Usage:
    python -m training.publish --version N [--models DIR] [--bucket NAME]

Uploads ``models/model-v{N}.json`` to ``gs://{bucket}/models/model-v{N}.json``
(versioned archive) and overwrites ``gs://{bucket}/models/current.json`` with
the same bytes. ``current.json`` is the object the runtime worker mirrors via
GST_MODEL_URI — overwriting it is what promotes the model. There are no
symlinks in object storage, so current.json is a copy, not a pointer.

If ``models/eval/v{N}.json`` exists (written by training/train.py), it is also
uploaded to ``gs://{bucket}/eval/latest.json`` so the ops UI can display the
promoted model's metrics. Absent eval file → skipped (publish still succeeds).

The bucket comes from --bucket or $GST_ARTIFACTS_BUCKET. Credentials come from
Application Default Credentials (Workload Identity in GKE).
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

from google.cloud import storage

CURRENT_OBJECT = "models/current.json"
EVAL_CURRENT_OBJECT = "eval/latest.json"


def publish(
    version: int,
    models_dir: Path | str,
    bucket_name: str,
    client: storage.Client | None = None,
) -> str:
    """Upload model-v{version}.json as both the versioned object and current.json.

    Returns the gs:// URI of current.json. Raises FileNotFoundError if the
    local artifact is missing.
    """
    local = Path(models_dir) / f"model-v{version}.json"
    if not local.exists():
        raise FileNotFoundError(
            f"Model artifact not found: {local}. "
            f"Run `make export VERSION={version}` first."
        )

    client = client or storage.Client()
    bucket = client.bucket(bucket_name)
    bucket.blob(f"models/model-v{version}.json").upload_from_filename(str(local))
    bucket.blob(CURRENT_OBJECT).upload_from_filename(str(local))

    # Surface metrics for the ops UI when train.py wrote them. Optional: an
    # absent eval file must not fail a publish.
    eval_local = Path(models_dir) / "eval" / f"v{version}.json"
    if eval_local.exists():
        bucket.blob(EVAL_CURRENT_OBJECT).upload_from_filename(str(eval_local))

    return f"gs://{bucket_name}/{CURRENT_OBJECT}"


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Publish a trained model artifact to GCS."
    )
    parser.add_argument("--version", type=int, required=True)
    parser.add_argument("--models", type=Path, default=Path("models"))
    parser.add_argument(
        "--bucket",
        default=None,
        help="GCS bucket name (default: $GST_ARTIFACTS_BUCKET).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    bucket_name = args.bucket or os.environ.get("GST_ARTIFACTS_BUCKET")
    if not bucket_name:
        print(
            "No bucket configured: pass --bucket or set GST_ARTIFACTS_BUCKET.",
            file=sys.stderr,
        )
        return 1

    try:
        uri = publish(args.version, args.models, bucket_name)
    except FileNotFoundError as exc:
        print(str(exc), file=sys.stderr)
        return 1

    print(f"Published model v{args.version} -> {uri}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
