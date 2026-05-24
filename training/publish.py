"""Publish a trained model artifact to an S3 bucket.

Usage:
    python -m training.publish --version N [--models DIR] [--bucket NAME]

Uploads ``models/model-v{N}.json`` to ``s3://{bucket}/models/model-v{N}.json``
(versioned archive) and overwrites ``s3://{bucket}/models/current.json`` with
the same bytes. ``current.json`` is the object the runtime worker mirrors via
GST_MODEL_URI — overwriting it is what promotes the model.

If ``models/eval/v{N}.json`` exists (written by training/train.py), it is also
uploaded to ``s3://{bucket}/eval/latest.json`` so the ops UI can display the
promoted model's metrics. Absent eval file → skipped (publish still succeeds).

The bucket comes from --bucket or $GST_ARTIFACTS_BUCKET. Credentials come from
the default AWS credential chain — IRSA on EKS, or AWS_ACCESS_KEY_ID/SECRET env
vars; region from AWS_REGION.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path
from typing import Any

import boto3

CURRENT_OBJECT = "models/current.json"
EVAL_CURRENT_OBJECT = "eval/latest.json"


def publish(
    version: int,
    models_dir: Path | str,
    bucket_name: str,
    client: Any | None = None,
) -> str:
    """Upload model-v{version}.json as both the versioned object and current.json.

    Returns the s3:// URI of current.json. Raises FileNotFoundError if the
    local artifact is missing.
    """
    local = Path(models_dir) / f"model-v{version}.json"
    if not local.exists():
        raise FileNotFoundError(
            f"Model artifact not found: {local}. "
            f"Run `make export VERSION={version}` first."
        )

    client = client or boto3.client("s3")
    client.upload_file(str(local), bucket_name, f"models/model-v{version}.json")
    client.upload_file(str(local), bucket_name, CURRENT_OBJECT)

    # Surface metrics for the ops UI when train.py wrote them. Optional: an
    # absent eval file must not fail a publish.
    eval_local = Path(models_dir) / "eval" / f"v{version}.json"
    if eval_local.exists():
        client.upload_file(str(eval_local), bucket_name, EVAL_CURRENT_OBJECT)

    return f"s3://{bucket_name}/{CURRENT_OBJECT}"


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Publish a trained model artifact to S3."
    )
    parser.add_argument("--version", type=int, required=True)
    parser.add_argument("--models", type=Path, default=Path("models"))
    parser.add_argument(
        "--bucket",
        default=None,
        help="S3 bucket name (default: $GST_ARTIFACTS_BUCKET).",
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
