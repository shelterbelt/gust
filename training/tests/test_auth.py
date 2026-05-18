"""Tests for the OAuth CLI entrypoint.

The happy path opens a browser and cannot be unit-tested; that flow is
exercised manually as part of T21's setup-doc verification. Here we cover
only the missing-client-secrets failure mode.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from training.auth import main


def test_main_errors_when_client_secrets_missing(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    missing = tmp_path / "no-such-file.json"
    exit_code = main(
        ["--client-secrets", str(missing), "--token-out", str(tmp_path / "out.json")]
    )

    assert exit_code == 1
    err = capsys.readouterr().err
    assert "Client secrets file not found" in err
    assert str(missing) in err
