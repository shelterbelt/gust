"""Minimal typed wrapper around the Gmail API used by the training pipeline.

The training side only reads from Gmail (label list, message list, message
fetch). All writes happen on the TS side at runtime.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Literal, TypedDict

from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
from googleapiclient.discovery import build

GMAIL_SCOPES = ["https://www.googleapis.com/auth/gmail.modify"]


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
    """Load OAuth credentials from disk, refreshing the access token if needed.

    Raises FileNotFoundError pointing at training.auth if the token file is
    missing. If the credentials are expired and we have a refresh token, the
    refreshed credentials are written back to the same file (mode 0600).
    """
    p = Path(token_path)
    if not p.exists():
        raise FileNotFoundError(
            f"OAuth token file not found at {p}. "
            "Run `python -m training.auth` to create it."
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
    "Credentials",
    "GmailClient",
    "GmailLabel",
    "ListMessagesResponse",
    "MessageFormat",
    "MessageRef",
    "load_credentials",
]
