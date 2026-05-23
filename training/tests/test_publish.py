"""Tests for the model-artifact publisher.

Mocks google.cloud.storage so no network calls happen; verifies that the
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


def _client_recording_blobs() -> tuple[MagicMock, dict[str, MagicMock]]:
    client = MagicMock()
    blobs: dict[str, MagicMock] = {}

    def make_blob(name: str) -> MagicMock:
        blob = MagicMock()
        blobs[name] = blob
        return blob

    client.bucket.return_value.blob.side_effect = make_blob
    return client, blobs


class TestPublish:
    def test_uploads_versioned_and_current(self, tmp_path: Path) -> None:
        models = _write_model(tmp_path, 3)
        client, blobs = _client_recording_blobs()

        uri = publish(version=3, models_dir=models, bucket_name="gst-artifacts", client=client)

        client.bucket.assert_called_once_with("gst-artifacts")
        assert set(blobs) == {"models/model-v3.json", "models/current.json"}
        local = str(models / "model-v3.json")
        blobs["models/model-v3.json"].upload_from_filename.assert_called_once_with(local)
        blobs["models/current.json"].upload_from_filename.assert_called_once_with(local)
        assert uri == "gs://gst-artifacts/models/current.json"

    def test_uploads_eval_when_present(self, tmp_path: Path) -> None:
        models = _write_model(tmp_path, 3)
        eval_dir = models / "eval"
        eval_dir.mkdir()
        (eval_dir / "v3.json").write_text('{"micro_f1": 0.8, "macro_f1": 0.7}')
        client, blobs = _client_recording_blobs()

        publish(version=3, models_dir=models, bucket_name="b", client=client)

        assert "eval/latest.json" in blobs
        blobs["eval/latest.json"].upload_from_filename.assert_called_once_with(
            str(eval_dir / "v3.json")
        )

    def test_skips_eval_when_absent(self, tmp_path: Path) -> None:
        models = _write_model(tmp_path, 3)  # no eval/ dir
        client, blobs = _client_recording_blobs()

        publish(version=3, models_dir=models, bucket_name="b", client=client)

        assert "eval/latest.json" not in blobs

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
        fake_client, _ = _client_recording_blobs()

        with patch.object(publish_mod.storage, "Client", return_value=fake_client):
            rc = main(["--version", "1", "--models", str(models)])

        assert rc == 0
        fake_client.bucket.assert_called_once_with("env-bucket")

    def test_main_errors_without_bucket(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        models = _write_model(tmp_path, 1)
        monkeypatch.delenv("GST_ARTIFACTS_BUCKET", raising=False)
        rc = main(["--version", "1", "--models", str(models)])
        assert rc == 1
