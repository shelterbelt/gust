"""Tests for the labeled-data puller.

Uses an in-memory FakeGmailClient that duck-types training.gmail.GmailClient
so no network is touched.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from googleapiclient.errors import HttpError

from training import pull_data
from training.pull_data import (
    _with_backoff,
    is_system_label,
    pull,
)

# ---- Fake Gmail client ---------------------------------------------------


class FakeGmailClient:
    """In-memory stand-in for training.gmail.GmailClient.

    `messages_by_label_name` is a dict mapping a label name to the ordered
    list of message refs returned for `q='label:"<name>"'` queries.
    Pagination chunks them by max_results.
    """

    def __init__(
        self,
        labels: list[dict[str, str]],
        messages_by_label_name: dict[str, list[dict[str, str]]],
        message_details: dict[str, dict[str, Any]],
    ) -> None:
        self.labels = labels
        self.messages_by_label_name = messages_by_label_name
        self.message_details = message_details
        self.calls: list[tuple[Any, ...]] = []

    def list_labels(self) -> list[dict[str, str]]:
        self.calls.append(("list_labels",))
        return self.labels

    def list_messages(
        self,
        query: str = "",
        page_token: str | None = None,
        max_results: int = 100,
    ) -> dict[str, Any]:
        self.calls.append(("list_messages", query, page_token, max_results))
        name = query.removeprefix('label:"').removesuffix('"')
        msgs = self.messages_by_label_name.get(name, [])
        start = int(page_token) if page_token else 0
        chunk = msgs[start : start + max_results]
        result: dict[str, Any] = {"messages": chunk}
        if start + max_results < len(msgs):
            result["nextPageToken"] = str(start + max_results)
        return result

    def get_message(self, message_id: str, fmt: str = "metadata") -> dict[str, Any]:
        self.calls.append(("get_message", message_id, fmt))
        return self.message_details[message_id]

    def get_message_calls(self) -> list[str]:
        return [call[1] for call in self.calls if call[0] == "get_message"]


def _msg(msg_id: str, labels: list[str]) -> dict[str, Any]:
    return {"id": msg_id, "threadId": f"t-{msg_id}", "labelIds": labels, "snippet": ""}


# ---- is_system_label ----------------------------------------------------


class TestIsSystemLabel:
    @pytest.mark.parametrize(
        "label,expected",
        [
            ({"id": "INBOX", "name": "INBOX", "type": "system"}, True),
            ({"id": "UNREAD", "name": "UNREAD", "type": "system"}, True),
            ({"id": "CATEGORY_PERSONAL", "name": "Personal", "type": "system"}, True),
            ({"id": "Label_123", "name": "Receipt", "type": "user"}, False),
            # Belt-and-suspenders: id-based check catches misclassified system labels.
            ({"id": "INBOX", "name": "Inbox", "type": "user"}, True),
            ({"id": "CATEGORY_FORUMS", "name": "Forums", "type": "user"}, True),
        ],
    )
    def test_classifies_labels(self, label: dict[str, str], expected: bool) -> None:
        assert is_system_label(label) == expected


# ---- pull ----------------------------------------------------------------


class TestPull:
    def _baseline(self) -> FakeGmailClient:
        labels = [
            {"id": "Label_1", "name": "Receipt", "type": "user"},
            {"id": "Label_2", "name": "Newsletter", "type": "user"},
            {"id": "INBOX", "name": "INBOX", "type": "system"},
            {"id": "CATEGORY_PROMOTIONS", "name": "Promotions", "type": "system"},
        ]
        return FakeGmailClient(
            labels=labels,
            messages_by_label_name={
                "Receipt": [
                    {"id": "m1", "threadId": "t1"},
                    {"id": "m2", "threadId": "t2"},
                ],
                "Newsletter": [
                    {"id": "m2", "threadId": "t2"},  # shared with Receipt — dedup case
                    {"id": "m3", "threadId": "t3"},
                ],
            },
            message_details={
                "m1": _msg("m1", ["Label_1"]),
                "m2": _msg("m2", ["Label_1", "Label_2"]),
                "m3": _msg("m3", ["Label_2"]),
            },
        )

    def test_skips_system_labels(self, tmp_path: Path) -> None:
        client = self._baseline()
        pull(client, tmp_path, max_per_label=2000)
        list_queries = [c[1] for c in client.calls if c[0] == "list_messages"]
        assert all('label:"INBOX"' not in q for q in list_queries)
        assert all('label:"Promotions"' not in q for q in list_queries)
        assert any('label:"Receipt"' in q for q in list_queries)
        assert any('label:"Newsletter"' in q for q in list_queries)

    def test_deduplicates_messages_across_labels(self, tmp_path: Path) -> None:
        client = self._baseline()
        stats = pull(client, tmp_path, max_per_label=2000)
        # m2 appears in both Receipt and Newsletter — should fetch once.
        fetched = client.get_message_calls()
        assert sorted(fetched) == ["m1", "m2", "m3"]
        assert stats.unique_messages == 3
        assert stats.fetched == 3

    def test_writes_one_json_per_message(self, tmp_path: Path) -> None:
        client = self._baseline()
        pull(client, tmp_path, max_per_label=2000)
        for mid in ("m1", "m2", "m3"):
            assert (tmp_path / f"{mid}.json").exists()
            loaded = json.loads((tmp_path / f"{mid}.json").read_text())
            assert loaded["id"] == mid

    def test_rebuilds_index_with_labelids(self, tmp_path: Path) -> None:
        client = self._baseline()
        pull(client, tmp_path, max_per_label=2000)
        index = [
            json.loads(line)
            for line in (tmp_path / "index.jsonl").read_text().splitlines()
        ]
        by_id = {entry["id"]: entry for entry in index}
        assert by_id["m1"]["labels"] == ["Label_1"]
        assert set(by_id["m2"]["labels"]) == {"Label_1", "Label_2"}
        assert by_id["m3"]["labels"] == ["Label_2"]

    def test_resume_skips_already_cached_messages(self, tmp_path: Path) -> None:
        client = self._baseline()
        # First run
        pull(client, tmp_path, max_per_label=2000)
        assert sorted(client.get_message_calls()) == ["m1", "m2", "m3"]

        # Second run with a fresh client (no shared call log)
        client2 = self._baseline()
        stats = pull(client2, tmp_path, max_per_label=2000)
        assert client2.get_message_calls() == []
        assert stats.fetched == 0
        assert stats.skipped_cached == 3

    def test_paginates_through_multiple_pages(self, tmp_path: Path) -> None:
        # Single label with 7 messages; page_size 3 → expects 3 list_messages calls.
        labels = [{"id": "Label_X", "name": "X", "type": "user"}]
        msg_refs = [{"id": f"m{i}", "threadId": f"t{i}"} for i in range(7)]
        details = {f"m{i}": _msg(f"m{i}", ["Label_X"]) for i in range(7)}
        client = FakeGmailClient(
            labels=labels,
            messages_by_label_name={"X": msg_refs},
            message_details=details,
        )
        pull(client, tmp_path, max_per_label=10, page_size=3)
        page_tokens = [c[2] for c in client.calls if c[0] == "list_messages"]
        assert page_tokens == [None, "3", "6"]
        assert sorted(client.get_message_calls()) == sorted(f"m{i}" for i in range(7))

    def test_respects_max_per_label_cap(self, tmp_path: Path) -> None:
        labels = [{"id": "Label_X", "name": "X", "type": "user"}]
        msg_refs = [{"id": f"m{i}", "threadId": f"t{i}"} for i in range(50)]
        details = {f"m{i}": _msg(f"m{i}", ["Label_X"]) for i in range(50)}
        client = FakeGmailClient(
            labels=labels,
            messages_by_label_name={"X": msg_refs},
            message_details=details,
        )
        stats = pull(client, tmp_path, max_per_label=5, page_size=10)
        assert stats.unique_messages == 5
        assert sorted(client.get_message_calls()) == sorted(f"m{i}" for i in range(5))


# ---- _with_backoff -------------------------------------------------------


class TestBackoff:
    def test_returns_value_on_first_success(self) -> None:
        assert _with_backoff(lambda: 42) == 42

    def test_retries_on_429_then_succeeds(self, monkeypatch: pytest.MonkeyPatch) -> None:
        sleeps: list[float] = []
        monkeypatch.setattr(pull_data.time, "sleep", lambda s: sleeps.append(s))

        calls = {"n": 0}

        def flaky() -> str:
            calls["n"] += 1
            if calls["n"] < 3:
                resp = type("Resp", (), {"status": 429, "reason": "Too Many Requests"})()
                raise HttpError(resp, b"throttled")
            return "ok"

        assert _with_backoff(flaky) == "ok"
        assert calls["n"] == 3
        assert len(sleeps) == 2

    def test_does_not_retry_on_404(self) -> None:
        def gone() -> str:
            resp = type("Resp", (), {"status": 404, "reason": "Not Found"})()
            raise HttpError(resp, b"missing")

        with pytest.raises(HttpError):
            _with_backoff(gone)
