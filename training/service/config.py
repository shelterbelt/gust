"""Environment configuration for the trainer service.

`Settings.from_env` takes an explicit mapping (defaulting to os.environ) so the
app factory and tests can construct settings without touching global state. The
cookie-signing secret is the one required var — it has no safe default — while
everything else defaults to None / empty and is validated only when present.
Auth and publish env (OAuth client, AWS creds, bucket) are parsed here but
consumed by later layers (auth, the publish subprocess).
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass

DEFAULT_PORT = 8080
MIN_SESSION_SECRET_LEN = 32


class ConfigError(ValueError):
    """Raised when the service's environment configuration is missing or invalid."""


@dataclass(frozen=True)
class Settings:
    """Validated trainer-service configuration."""

    session_secret: str
    port: int = DEFAULT_PORT
    public_url: str | None = None
    oauth_client_id: str | None = None
    oauth_client_secret: str | None = None
    allowed_emails: tuple[str, ...] = ()
    artifacts_bucket: str | None = None
    schedule: str | None = None
    data_dir: str | None = None

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> Settings:
        import os

        env = os.environ if env is None else env

        secret = env.get("GST_TRAINER_UI_SESSION_SECRET", "")
        if not secret:
            raise ConfigError("GST_TRAINER_UI_SESSION_SECRET is required")
        if len(secret) < MIN_SESSION_SECRET_LEN:
            raise ConfigError(
                "GST_TRAINER_UI_SESSION_SECRET must be at least "
                f"{MIN_SESSION_SECRET_LEN} characters"
            )

        return cls(
            session_secret=secret,
            port=_parse_port(env.get("GST_TRAINER_PORT")),
            public_url=_clean(env.get("GST_TRAINER_UI_PUBLIC_URL")),
            oauth_client_id=_clean(env.get("GST_TRAINER_UI_OAUTH_CLIENT_ID")),
            oauth_client_secret=_clean(env.get("GST_TRAINER_UI_OAUTH_CLIENT_SECRET")),
            allowed_emails=_parse_emails(env.get("GST_TRAINER_UI_ALLOWED_EMAILS")),
            artifacts_bucket=_clean(env.get("GST_ARTIFACTS_BUCKET")),
            schedule=_clean(env.get("GST_TRAINER_SCHEDULE")),
            data_dir=_clean(env.get("GST_TRAINER_DATA_DIR")),
        )


def _clean(raw: str | None) -> str | None:
    """Treat empty/whitespace-only env values as unset."""
    if raw is None:
        return None
    stripped = raw.strip()
    return stripped or None


def _parse_emails(raw: str | None) -> tuple[str, ...]:
    if not raw:
        return ()
    return tuple(part.strip().lower() for part in raw.split(",") if part.strip())


def _parse_port(raw: str | None) -> int:
    if raw is None or raw.strip() == "":
        return DEFAULT_PORT
    try:
        port = int(raw)
    except ValueError as err:
        raise ConfigError(f"GST_TRAINER_PORT must be an integer, got {raw!r}") from err
    if not 1 <= port <= 65535:
        raise ConfigError(f"GST_TRAINER_PORT out of range (1-65535): {port}")
    return port
