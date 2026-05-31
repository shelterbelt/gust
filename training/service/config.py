"""Environment configuration for the trainer service.

`Settings.from_env` takes an explicit mapping (defaulting to os.environ) so the
app factory and tests can construct settings without touching global state.

Two auth modes, selected by GST_TRAINER_UI_AUTH:
  - "oauth" (default): real Google sign-in. The cookie-signing secret is then the
    one required var (no safe default); OAuth client + public URL are validated
    by the auth layer when the flow is wired.
  - "none": authentication disabled for a loopback-only local HUD. The session
    secret becomes optional (an ephemeral per-process key is generated) and the
    OAuth env is ignored. NEVER expose a "none" instance off-host — see
    register_local_session in auth.py and docker-compose.trainer.local.yml.

Everything else defaults to None / empty and is validated only when present.
Publish env (AWS creds, bucket) is parsed here but consumed by the publish
subprocess.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass

DEFAULT_PORT = 8080
MIN_SESSION_SECRET_LEN = 32

AUTH_OAUTH = "oauth"
AUTH_NONE = "none"
VALID_AUTH_MODES = (AUTH_OAUTH, AUTH_NONE)


class ConfigError(ValueError):
    """Raised when the service's environment configuration is missing or invalid."""


@dataclass(frozen=True)
class Settings:
    """Validated trainer-service configuration."""

    session_secret: str
    port: int = DEFAULT_PORT
    auth_mode: str = AUTH_OAUTH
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

        auth_mode = _parse_auth_mode(env.get("GST_TRAINER_UI_AUTH"))
        secret = _resolve_session_secret(env.get("GST_TRAINER_UI_SESSION_SECRET", ""), auth_mode)

        return cls(
            session_secret=secret,
            port=_parse_port(env.get("GST_TRAINER_PORT")),
            auth_mode=auth_mode,
            public_url=_clean(env.get("GST_TRAINER_UI_PUBLIC_URL")),
            oauth_client_id=_clean(env.get("GST_TRAINER_UI_OAUTH_CLIENT_ID")),
            oauth_client_secret=_clean(env.get("GST_TRAINER_UI_OAUTH_CLIENT_SECRET")),
            allowed_emails=_parse_emails(env.get("GST_TRAINER_UI_ALLOWED_EMAILS")),
            artifacts_bucket=_clean(env.get("GST_ARTIFACTS_BUCKET")),
            schedule=_clean(env.get("GST_TRAINER_SCHEDULE")),
            data_dir=_clean(env.get("GST_TRAINER_DATA_DIR")),
        )


def _parse_auth_mode(raw: str | None) -> str:
    mode = (raw or AUTH_OAUTH).strip().lower() or AUTH_OAUTH
    if mode not in VALID_AUTH_MODES:
        raise ConfigError(f"GST_TRAINER_UI_AUTH must be one of {VALID_AUTH_MODES}, got {raw!r}")
    return mode


def _resolve_session_secret(raw: str, auth_mode: str) -> str:
    """The signed session cookie always needs a key. In oauth mode the operator
    must supply a strong one (it protects the allowlist). In none mode the cookie
    guards nothing — every request is the local operator — so an absent secret is
    filled with an ephemeral per-process key rather than being an error."""
    if auth_mode == AUTH_OAUTH:
        if not raw:
            raise ConfigError("GST_TRAINER_UI_SESSION_SECRET is required")
        if len(raw) < MIN_SESSION_SECRET_LEN:
            raise ConfigError(
                "GST_TRAINER_UI_SESSION_SECRET must be at least "
                f"{MIN_SESSION_SECRET_LEN} characters"
            )
        return raw
    if raw:
        return raw
    import secrets

    return secrets.token_urlsafe(MIN_SESSION_SECRET_LEN)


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
