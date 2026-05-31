"""Run-history persistence to the S3 artifacts bucket.

The S3 counterpart of history.py's RunHistory: same HistorySink contract
(keep / save / load), same on-the-wire format, but the records live in the
shared artifacts bucket instead of a local volume. This is what lets the worker
UI surface trainer run logs read-only — the trainer publishes here, the worker
reads the same objects (see src/ui/training/runs.ts).

Layout under the bucket (prefix defaults to "runs"):
  runs/history.jsonl     — one JSON object per retained run (Run snapshot fields)
  runs/logs/<id>.log     — the full captured output of that run

`save` upserts a run, writes its log, rewrites the index pruned to the last
`keep` runs, and `load` returns the retained runs with their logs (so a
restarted trainer reseeds its in-memory store, and the worker lists them).

Pruning rewrites the index (a single overwritten object, so it stays bounded)
but does NOT delete superseded log objects — that would require s3:DeleteObject,
widening the trainer's grant. Orphaned `runs/logs/*` are unreferenced and cheap;
expire them with an S3 lifecycle rule if you want the bucket tidy. Credentials
come from the default AWS chain (AWS_ACCESS_KEY_ID/SECRET, AWS_REGION), same as
training/publish.py.
"""

from __future__ import annotations

import json
from dataclasses import asdict
from typing import Any

from botocore.exceptions import ClientError

from .history import DEFAULT_KEEP
from .runs import Run

INDEX_OBJECT = "history.jsonl"
LOGS_PREFIX = "logs"


class S3HistorySink:
    def __init__(
        self,
        bucket: str,
        *,
        prefix: str = "runs",
        keep: int = DEFAULT_KEEP,
        client: Any | None = None,
    ) -> None:
        import boto3

        self.bucket = bucket
        self.prefix = prefix.strip("/")
        self.keep = keep
        self._client = client or boto3.client("s3")

    def save(self, run: Run, log: str) -> None:
        entries = [e for e in self._read_index() if e["id"] != run.id]
        entries.append(asdict(run))
        entries.sort(key=lambda e: e["started_at"])
        kept = entries[-self.keep :]

        self._put(self._log_key(run.id), log)
        body = "".join(json.dumps(e) + "\n" for e in kept)
        self._put(self._index_key(), body)

    def load(self) -> list[tuple[Run, str]]:
        return [(Run(**e), self._read_log(e["id"])) for e in self._read_index()]

    # ---- key layout --------------------------------------------------------

    def _index_key(self) -> str:
        return f"{self.prefix}/{INDEX_OBJECT}"

    def _log_key(self, run_id: str) -> str:
        return f"{self.prefix}/{LOGS_PREFIX}/{run_id}.log"

    # ---- S3 access ---------------------------------------------------------

    def _read_index(self) -> list[dict]:
        body = self._get(self._index_key())
        if body is None:
            return []
        return [json.loads(line) for line in body.splitlines() if line.strip()]

    def _read_log(self, run_id: str) -> str:
        return self._get(self._log_key(run_id)) or ""

    def _put(self, key: str, body: str) -> None:
        self._client.put_object(Bucket=self.bucket, Key=key, Body=body.encode("utf-8"))

    def _get(self, key: str) -> str | None:
        """Object body as text, or None when the object doesn't exist yet."""
        try:
            resp = self._client.get_object(Bucket=self.bucket, Key=key)
        except ClientError as err:
            if err.response.get("Error", {}).get("Code") in ("NoSuchKey", "404"):
                return None
            raise
        return resp["Body"].read().decode("utf-8")
