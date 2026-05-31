"""Tests for the Gmail client wrapper.

Mocks googleapiclient.discovery.build so no network calls happen; verifies
that the wrapper passes the documented args and returns the response body
unchanged.
"""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from training import gmail as gmail_mod
from training.gmail import GMAIL_SCOPES, GmailClient, load_credentials

# ---- Helpers -------------------------------------------------------------


def _make_service(endpoint_path: list[str], response: dict) -> tuple[MagicMock, MagicMock]:
    """Build a MagicMock service whose chained .users().X().Y()...() returns
    `response` from execute(). Returns the service and the leaf method mock
    so tests can assert on its call args.
    """
    service = MagicMock()
    node = service
    for name in endpoint_path[:-1]:
        node = getattr(node, name).return_value
    leaf = getattr(node, endpoint_path[-1])
    leaf.return_value.execute.return_value = response
    return service, leaf


# ---- list_labels ---------------------------------------------------------


class TestListLabels:
    def test_returns_labels_from_response(self) -> None:
        labels = [
            {"id": "Label_1", "name": "Receipt", "type": "user"},
            {"id": "INBOX", "name": "INBOX", "type": "system"},
        ]
        service, _ = _make_service(["users", "labels", "list"], {"labels": labels})

        with patch.object(gmail_mod, "build", return_value=service):
            client = GmailClient(credentials=MagicMock())
            assert client.list_labels() == labels

    def test_returns_empty_list_when_response_has_no_labels_key(self) -> None:
        service, _ = _make_service(["users", "labels", "list"], {})
        with patch.object(gmail_mod, "build", return_value=service):
            client = GmailClient(credentials=MagicMock())
            assert client.list_labels() == []

    def test_calls_endpoint_with_userid_me(self) -> None:
        service, leaf = _make_service(["users", "labels", "list"], {"labels": []})
        with patch.object(gmail_mod, "build", return_value=service):
            GmailClient(credentials=MagicMock()).list_labels()
        leaf.assert_called_once_with(userId="me")


# ---- list_messages -------------------------------------------------------


class TestListMessages:
    def test_returns_parsed_response_body(self) -> None:
        response = {
            "messages": [{"id": "abc", "threadId": "t1"}],
            "nextPageToken": "tok2",
            "resultSizeEstimate": 1,
        }
        service, _ = _make_service(["users", "messages", "list"], response)
        with patch.object(gmail_mod, "build", return_value=service):
            assert GmailClient(credentials=MagicMock()).list_messages() == response

    def test_omits_q_and_page_token_when_not_provided(self) -> None:
        service, leaf = _make_service(["users", "messages", "list"], {})
        with patch.object(gmail_mod, "build", return_value=service):
            GmailClient(credentials=MagicMock()).list_messages()
        leaf.assert_called_once_with(userId="me", maxResults=100)

    def test_passes_query_string_as_q(self) -> None:
        service, leaf = _make_service(["users", "messages", "list"], {})
        with patch.object(gmail_mod, "build", return_value=service):
            GmailClient(credentials=MagicMock()).list_messages(query="label:Receipt")
        leaf.assert_called_once_with(userId="me", maxResults=100, q="label:Receipt")

    def test_passes_page_token_through(self) -> None:
        service, leaf = _make_service(["users", "messages", "list"], {})
        with patch.object(gmail_mod, "build", return_value=service):
            GmailClient(credentials=MagicMock()).list_messages(page_token="tok")
        leaf.assert_called_once_with(userId="me", maxResults=100, pageToken="tok")

    def test_overrides_max_results(self) -> None:
        service, leaf = _make_service(["users", "messages", "list"], {})
        with patch.object(gmail_mod, "build", return_value=service):
            GmailClient(credentials=MagicMock()).list_messages(max_results=25)
        leaf.assert_called_once_with(userId="me", maxResults=25)


# ---- get_message ---------------------------------------------------------


class TestGetMessage:
    def test_defaults_to_metadata_format(self) -> None:
        service, leaf = _make_service(
            ["users", "messages", "get"],
            {"id": "abc", "threadId": "t1", "labelIds": ["INBOX"]},
        )
        with patch.object(gmail_mod, "build", return_value=service):
            msg = GmailClient(credentials=MagicMock()).get_message("abc")
        leaf.assert_called_once_with(userId="me", id="abc", format="metadata")
        assert msg["id"] == "abc"

    def test_passes_through_full_format(self) -> None:
        service, leaf = _make_service(["users", "messages", "get"], {"id": "abc"})
        with patch.object(gmail_mod, "build", return_value=service):
            GmailClient(credentials=MagicMock()).get_message("abc", fmt="full")
        leaf.assert_called_once_with(userId="me", id="abc", format="full")


# ---- load_credentials ----------------------------------------------------


class TestLoadCredentials:
    @pytest.fixture(autouse=True)
    def _clear_token_env(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """File-based tests must not see a GST_GMAIL_TOKEN from the shell;
        env-based tests opt back in explicitly via monkeypatch.setenv."""
        monkeypatch.delenv("GST_GMAIL_TOKEN", raising=False)

    def test_errors_clearly_when_token_file_missing(self, tmp_path: Path) -> None:
        with pytest.raises(FileNotFoundError, match="training.auth"):
            load_credentials(tmp_path / "missing.json")

    def test_refreshes_expired_credentials_and_writes_back(self, tmp_path: Path) -> None:
        token = tmp_path / "token.json"
        token.write_text(json.dumps({
            "client_id": "x",
            "client_secret": "y",
            "refresh_token": "z",
            "token_uri": "https://oauth2.googleapis.com/token",
            "scopes": GMAIL_SCOPES,
        }))

        fake_creds = MagicMock(expired=True, refresh_token="z")
        fake_creds.to_json.return_value = '{"refreshed": true}'

        with patch.object(
            gmail_mod.Credentials,
            "from_authorized_user_file",
            return_value=fake_creds,
        ):
            load_credentials(token)

        fake_creds.refresh.assert_called_once()
        assert json.loads(token.read_text()) == {"refreshed": True}

    def test_does_not_refresh_unexpired_credentials(self, tmp_path: Path) -> None:
        token = tmp_path / "token.json"
        token.write_text(json.dumps({
            "client_id": "x",
            "client_secret": "y",
            "refresh_token": "z",
            "token_uri": "https://oauth2.googleapis.com/token",
            "scopes": GMAIL_SCOPES,
        }))

        fake_creds = MagicMock(expired=False, refresh_token="z")
        original_text = token.read_text()

        with patch.object(
            gmail_mod.Credentials,
            "from_authorized_user_file",
            return_value=fake_creds,
        ):
            load_credentials(token)

        fake_creds.refresh.assert_not_called()
        assert token.read_text() == original_text

    # ---- GST_GMAIL_TOKEN env var --------------------------------------

    _ENV_TOKEN = {
        "client_id": "x",
        "client_secret": "y",
        "refresh_token": "z",
        "token_uri": "https://oauth2.googleapis.com/token",
        "scopes": GMAIL_SCOPES,
    }

    def test_loads_from_env_var_without_touching_disk(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("GST_GMAIL_TOKEN", json.dumps(self._ENV_TOKEN))
        missing = tmp_path / "token.json"  # deliberately never created

        fake_creds = MagicMock(expired=False, refresh_token="z")
        with patch.object(
            gmail_mod.Credentials,
            "from_authorized_user_info",
            return_value=fake_creds,
        ) as from_info:
            creds = load_credentials(missing)

        assert creds is fake_creds
        from_info.assert_called_once_with(self._ENV_TOKEN, GMAIL_SCOPES)
        assert not missing.exists()  # env path never reads or writes a file

    def test_env_var_takes_precedence_over_file(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        token = tmp_path / "token.json"
        token.write_text(json.dumps({"client_id": "from-file"}))
        monkeypatch.setenv("GST_GMAIL_TOKEN", json.dumps(self._ENV_TOKEN))

        with patch.object(
            gmail_mod.Credentials,
            "from_authorized_user_info",
            return_value=MagicMock(expired=False),
        ), patch.object(
            gmail_mod.Credentials, "from_authorized_user_file"
        ) as from_file:
            load_credentials(token)

        from_file.assert_not_called()

    def test_env_var_refresh_is_not_persisted(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("GST_GMAIL_TOKEN", json.dumps(self._ENV_TOKEN))
        missing = tmp_path / "token.json"

        fake_creds = MagicMock(expired=True, refresh_token="z")
        with patch.object(
            gmail_mod.Credentials,
            "from_authorized_user_info",
            return_value=fake_creds,
        ):
            load_credentials(missing)

        fake_creds.refresh.assert_called_once()  # refreshed in memory only
        assert not missing.exists()  # nothing written back

    def test_errors_clearly_on_invalid_json_in_env(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("GST_GMAIL_TOKEN", "{not valid json")
        with pytest.raises(ValueError, match="not valid JSON"):
            load_credentials("ignored.json")
