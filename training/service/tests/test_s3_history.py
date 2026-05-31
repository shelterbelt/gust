"""Tests for S3HistorySink — the bucket-backed run-history sink.

A tiny in-memory fake stands in for the boto3 S3 client (put_object /
get_object, raising the real botocore ClientError shape on a missing key) so the
save/load round-trip, the JSONL layout, and prune-to-keep are exercised without
touching AWS. The sink must satisfy the same HistorySink contract RunManager
seeds from (see runs.py).
"""

from __future__ import annotations

import json

from botocore.exceptions import ClientError

from training.service.runs import Run
from training.service.s3_history import S3HistorySink


class FakeS3:
    """In-memory S3: a dict of key -> bytes, with boto3-shaped methods."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}

    def put_object(self, *, Bucket: str, Key: str, Body: bytes) -> None:
        self.objects[Key] = Body

    def get_object(self, *, Bucket: str, Key: str) -> dict:
        if Key not in self.objects:
            raise ClientError({"Error": {"Code": "NoSuchKey", "Message": "missing"}}, "GetObject")
        return {"Body": _Body(self.objects[Key])}


class _Body:
    def __init__(self, data: bytes) -> None:
        self._data = data

    def read(self) -> bytes:
        return self._data


def _run(run_id: str, status: str = "succeeded", started: str = "2026-05-30T00:00:00") -> Run:
    return Run(
        id=run_id,
        operation="train",
        version="20260530",
        status=status,
        started_at=started,
        finished_at="2026-05-30T00:05:00",
    )


def _sink(client: FakeS3, **kw) -> S3HistorySink:
    return S3HistorySink("gst-artifacts", client=client, **kw)


def test_load_is_empty_before_any_save() -> None:
    assert _sink(FakeS3()).load() == []


def test_save_then_load_round_trips_run_and_log() -> None:
    s3 = FakeS3()
    sink = _sink(s3)
    sink.save(_run("r1"), "line one\nline two")

    loaded = sink.load()
    assert len(loaded) == 1
    run, log = loaded[0]
    assert run == _run("r1")
    assert log == "line one\nline two"


def test_objects_land_under_the_runs_prefix() -> None:
    s3 = FakeS3()
    _sink(s3).save(_run("r1"), "log")
    assert "runs/history.jsonl" in s3.objects
    assert "runs/logs/r1.log" in s3.objects


def test_index_is_jsonl_of_run_snapshots() -> None:
    s3 = FakeS3()
    _sink(s3).save(_run("r1"), "log")
    lines = s3.objects["runs/history.jsonl"].decode().splitlines()
    assert json.loads(lines[0])["id"] == "r1"


def test_save_upserts_rather_than_duplicating() -> None:
    s3 = FakeS3()
    sink = _sink(s3)
    sink.save(_run("r1", status="active"), "partial")
    sink.save(_run("r1", status="succeeded"), "done")

    loaded = sink.load()
    assert len(loaded) == 1
    assert loaded[0][0].status == "succeeded"
    assert loaded[0][1] == "done"


def test_prunes_index_to_keep_newest() -> None:
    s3 = FakeS3()
    sink = _sink(s3, keep=2)
    for i in range(4):
        sink.save(_run(f"r{i}", started=f"2026-05-30T00:0{i}:00"), f"log{i}")

    ids = [run.id for run, _ in sink.load()]
    assert ids == ["r2", "r3"]  # oldest two dropped from the index
