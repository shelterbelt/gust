"""Minimal typed wrapper around the Gmail API used by the training pipeline.

The training side only reads from Gmail (label list, message list, message
fetch). All writes happen on the TS side at runtime.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Literal, TypedDict

from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
from googleapiclient.discovery import build

GMAIL_SCOPES = ["https://www.googleapis.com/auth/gmail.modify"]

#: Env var holding the authorized-user token JSON inline — the same shape
#: this module writes to disk. When set, it takes precedence over the token
#: file, so a containerized run needs no token file on disk.
GMAIL_TOKEN_ENV_VAR = "GST_GMAIL_TOKEN"


class GmailLabel(TypedDict):
    id: str
    name: str
    type: str  # "user" | "system"


class MessageRef(TypedDict):
    id: str
    threadId: str


class ListMessagesResponse(TypedDict, total=False):
    messages: list[MessageRef]
    nextPageToken: str
    resultSizeEstimate: int


MessageFormat = Literal["minimal", "metadata", "full", "raw"]


def load_credentials(token_path: Path | str) -> Credentials:
    """Load OAuth credentials, preferring the GST_GMAIL_TOKEN env var.

    If GST_GMAIL_TOKEN is set, its value is parsed as authorized-user token
    JSON and used directly; any refresh happens in memory and is never
    persisted, since there is no file to write (the refresh_token, which is
    what matters, is stable across refreshes). Otherwise the token is read
    from `token_path` and a refreshed token is written back to that file
    (mode 0600).

    Raises FileNotFoundError pointing at training.auth when neither the env
    var nor the token file is available.
    """
    raw_env = os.environ.get(GMAIL_TOKEN_ENV_VAR)
    if raw_env and raw_env.strip():
        try:
            info = json.loads(raw_env)
        except json.JSONDecodeError as exc:
            raise ValueError(
                f"{GMAIL_TOKEN_ENV_VAR} is set but is not valid JSON: {exc}"
            ) from exc
        creds = Credentials.from_authorized_user_info(info, GMAIL_SCOPES)
        if creds.expired and creds.refresh_token:
            creds.refresh(Request())  # in-memory only; nothing to persist
        return creds

    p = Path(token_path)
    if not p.exists():
        raise FileNotFoundError(
            f"OAuth token file not found at {p}. "
            "Run `python -m training.auth` to create it, "
            f"or set {GMAIL_TOKEN_ENV_VAR}."
        )
    creds = Credentials.from_authorized_user_file(str(p), GMAIL_SCOPES)
    if creds.expired and creds.refresh_token:
        creds.refresh(Request())
        p.write_text(creds.to_json())
        p.chmod(0o600)
    return creds


class GmailClient:
    """Thin wrapper exposing only the methods the training pipeline needs."""

    def __init__(self, credentials: Credentials) -> None:
        self._service = build(
            "gmail", "v1", credentials=credentials, cache_discovery=False
        )

    def list_labels(self) -> list[GmailLabel]:
        resp = self._service.users().labels().list(userId="me").execute()
        return resp.get("labels", [])

    def list_messages(
        self,
        query: str = "",
        page_token: str | None = None,
        max_results: int = 100,
    ) -> ListMessagesResponse:
        kwargs: dict[str, Any] = {"userId": "me", "maxResults": max_results}
        if query:
            kwargs["q"] = query
        if page_token:
            kwargs["pageToken"] = page_token
        return self._service.users().messages().list(**kwargs).execute()

    def get_message(
        self,
        message_id: str,
        fmt: MessageFormat = "metadata",
    ) -> dict[str, Any]:
        return (
            self._service.users()
            .messages()
            .get(userId="me", id=message_id, format=fmt)
            .execute()
        )


__all__ = [
    "GMAIL_SCOPES",
    "GMAIL_TOKEN_ENV_VAR",
    "Credentials",
    "GmailClient",
    "GmailLabel",
    "ListMessagesResponse",
    "MessageFormat",
    "MessageRef",
    "load_credentials",
]
