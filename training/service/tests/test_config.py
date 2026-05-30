"""Tests for the trainer service's environment configuration.

`Settings.from_env` takes an explicit env mapping (no global os.environ
monkeypatching) so each case is a self-contained dict. Required vs. optional
and the validation rules live here as the spec of what the service will accept.
"""

from __future__ import annotations

import pytest

from training.service.config import (
    AUTH_NONE,
    AUTH_OAUTH,
    DEFAULT_PORT,
    MIN_SESSION_SECRET_LEN,
    ConfigError,
    Settings,
)

# The minimum env that yields a valid Settings: only the cookie-signing secret
# has no safe default, so it is the one required var.
VALID = {"GST_TRAINER_UI_SESSION_SECRET": "x" * 32}


class TestSettingsFromEnv:
    def test_requires_session_secret(self) -> None:
        with pytest.raises(ConfigError, match="SESSION_SECRET"):
            Settings.from_env({})

    def test_rejects_session_secret_shorter_than_32(self) -> None:
        with pytest.raises(ConfigError, match="at least 32"):
            Settings.from_env({"GST_TRAINER_UI_SESSION_SECRET": "tooshort"})

    def test_defaults_port_when_unset(self) -> None:
        assert Settings.from_env(VALID).port == DEFAULT_PORT

    def test_parses_port(self) -> None:
        assert Settings.from_env({**VALID, "GST_TRAINER_PORT": "9000"}).port == 9000

    def test_rejects_non_integer_port(self) -> None:
        with pytest.raises(ConfigError, match="integer"):
            Settings.from_env({**VALID, "GST_TRAINER_PORT": "abc"})

    def test_rejects_out_of_range_port(self) -> None:
        with pytest.raises(ConfigError, match="range"):
            Settings.from_env({**VALID, "GST_TRAINER_PORT": "70000"})

    def test_parses_allowed_emails_csv_trimmed_and_lowercased(self) -> None:
        settings = Settings.from_env(
            {**VALID, "GST_TRAINER_UI_ALLOWED_EMAILS": " Alice@x.com , BOB@y.com "}
        )
        assert settings.allowed_emails == ("alice@x.com", "bob@y.com")

    def test_allowed_emails_empty_when_unset(self) -> None:
        assert Settings.from_env(VALID).allowed_emails == ()

    def test_optional_fields_default_to_none(self) -> None:
        settings = Settings.from_env(VALID)
        assert settings.public_url is None
        assert settings.oauth_client_id is None
        assert settings.oauth_client_secret is None
        assert settings.artifacts_bucket is None
        assert settings.schedule is None
        assert settings.data_dir is None

    def test_parses_data_dir(self) -> None:
        settings = Settings.from_env({**VALID, "GST_TRAINER_DATA_DIR": "/app/runs"})
        assert settings.data_dir == "/app/runs"

    def test_carries_optional_fields_through(self) -> None:
        settings = Settings.from_env(
            {
                **VALID,
                "GST_TRAINER_UI_PUBLIC_URL": "https://trainer.example.com",
                "GST_ARTIFACTS_BUCKET": "gst-artifacts",
                "GST_TRAINER_SCHEDULE": "0 3 * * 0",
            }
        )
        assert settings.public_url == "https://trainer.example.com"
        assert settings.artifacts_bucket == "gst-artifacts"
        assert settings.schedule == "0 3 * * 0"


class TestAuthMode:
    def test_defaults_to_oauth(self) -> None:
        assert Settings.from_env(VALID).auth_mode == AUTH_OAUTH

    def test_parses_none_case_insensitively(self) -> None:
        assert Settings.from_env({"GST_TRAINER_UI_AUTH": "NONE"}).auth_mode == AUTH_NONE

    def test_rejects_unknown_mode(self) -> None:
        with pytest.raises(ConfigError, match="GST_TRAINER_UI_AUTH"):
            Settings.from_env({"GST_TRAINER_UI_AUTH": "basic"})

    def test_none_mode_does_not_require_session_secret(self) -> None:
        # The one var that's mandatory in oauth mode becomes optional here.
        settings = Settings.from_env({"GST_TRAINER_UI_AUTH": "none"})
        assert settings.auth_mode == AUTH_NONE

    def test_none_mode_generates_an_ephemeral_secret_when_absent(self) -> None:
        settings = Settings.from_env({"GST_TRAINER_UI_AUTH": "none"})
        assert len(settings.session_secret) >= MIN_SESSION_SECRET_LEN

    def test_none_mode_keeps_an_explicit_secret(self) -> None:
        settings = Settings.from_env(
            {"GST_TRAINER_UI_AUTH": "none", "GST_TRAINER_UI_SESSION_SECRET": "z" * 40}
        )
        assert settings.session_secret == "z" * 40

    def test_none_mode_does_not_enforce_secret_length(self) -> None:
        # A short explicit secret is fine when auth guards nothing.
        settings = Settings.from_env(
            {"GST_TRAINER_UI_AUTH": "none", "GST_TRAINER_UI_SESSION_SECRET": "short"}
        )
        assert settings.session_secret == "short"
