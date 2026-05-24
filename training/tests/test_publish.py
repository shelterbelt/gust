"""Tests for the model-artifact publisher.

Mocks the boto3 S3 client so no network calls happen; verifies that the
trainer uploads the versioned artifact AND overwrites current.json (the
object the runtime worker mirrors), and that the bucket comes from
--bucket / $GST_ARTIFACTS_BUCKET.
"""

from __future__ import annotations

from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from training import publish as publish_mod
from training.publish import main, publish


def _write_model(tmp_path: Path, version: int) -> Path:
    models = tmp_path / "models"
    models.mkdir()
    (models / f"model-v{version}.json").write_text('{"schemaVersion": 1}')
    return models


def _uploads(client: MagicMock) -> dict[str, str]:
    """Map S3 key -> local filename from upload_file(Filename, Bucket, Key) calls."""
    return {call.args[2]: call.args[0] for call in client.upload_file.call_args_list}


def _buckets(client: MagicMock) -> set[str]:
    return {call.args[1] for call in client.upload_file.call_args_list}


class TestPublish:
    def test_uploads_versioned_and_current(self, tmp_path: Path) -> None:
        models = _write_model(tmp_path, 3)
        client = MagicMock()

        uri = publish(version=3, models_dir=models, bucket_name="gst-artifacts", client=client)

        uploads = _uploads(client)
        assert set(uploads) == {"models/model-v3.json", "models/current.json"}
        local = str(models / "model-v3.json")
        assert uploads["models/model-v3.json"] == local
        assert uploads["models/current.json"] == local
        assert _buckets(client) == {"gst-artifacts"}
        assert uri == "s3://gst-artifacts/models/current.json"

    def test_uploads_eval_when_present(self, tmp_path: Path) -> None:
        models = _write_model(tmp_path, 3)
        eval_dir = models / "eval"
        eval_dir.mkdir()
        (eval_dir / "v3.json").write_text('{"micro_f1": 0.8, "macro_f1": 0.7}')
        client = MagicMock()

        publish(version=3, models_dir=models, bucket_name="b", client=client)

        uploads = _uploads(client)
        assert "eval/latest.json" in uploads
        assert uploads["eval/latest.json"] == str(eval_dir / "v3.json")

    def test_skips_eval_when_absent(self, tmp_path: Path) -> None:
        models = _write_model(tmp_path, 3)  # no eval/ dir
        client = MagicMock()

        publish(version=3, models_dir=models, bucket_name="b", client=client)

        assert "eval/latest.json" not in _uploads(client)

    def test_errors_when_model_missing(self, tmp_path: Path) -> None:
        models = tmp_path / "models"
        models.mkdir()
        with pytest.raises(FileNotFoundError, match="model-v5.json"):
            publish(version=5, models_dir=models, bucket_name="b", client=MagicMock())

    def test_main_reads_bucket_from_env(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        models = _write_model(tmp_path, 1)
        monkeypatch.setenv("GST_ARTIFACTS_BUCKET", "env-bucket")
        fake_client = MagicMock()

        with patch.object(publish_mod.boto3, "client", return_value=fake_client):
            rc = main(["--version", "1", "--models", str(models)])

        assert rc == 0
        assert _buckets(fake_client) == {"env-bucket"}

    def test_main_errors_without_bucket(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        models = _write_model(tmp_path, 1)
        monkeypatch.delenv("GST_ARTIFACTS_BUCKET", raising=False)
        rc = main(["--version", "1", "--models", str(models)])
        assert rc == 1
