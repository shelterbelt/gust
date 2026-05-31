"""Pull labeled mail from Gmail into data/raw/ for training.

Walks every non-system Gmail label, fetches the most-recent N messages per
label, deduplicates message ids across labels, and writes one JSON file per
message at data/raw/{message_id}.json plus an aggregated index at
data/raw/index.jsonl.

The puller is resumable: re-running skips any message that already has a
cached file on disk.

CLI: `python -m training.pull_data --max-per-label 2000`
"""

from __future__ import annotations

import argparse
import json
import logging
import random
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, TypeVar

from googleapiclient.errors import HttpError

from training.gmail import GmailClient, load_credentials

logger = logging.getLogger(__name__)

# Gmail system labels we never train on. Most are flagged with type='system'
# by the API, but we list them by id too as belt-and-suspenders against
# misclassified entries.
GMAIL_SYSTEM_LABEL_IDS = frozenset(
    {"INBOX", "UNREAD", "STARRED", "IMPORTANT", "SENT", "DRAFT", "SPAM", "TRASH", "CHAT"}
)

# HTTP status codes considered retriable for Gmail API calls.
RETRIABLE_STATUSES = frozenset({429, 500, 502, 503, 504})

DEFAULT_PAGE_SIZE = 500

T = TypeVar("T")


def is_system_label(label: dict[str, Any]) -> bool:
    """True if `label` is a Gmail system label that should never be predicted."""
    if label.get("type") == "system":
        return True
    label_id = label.get("id", "")
    if label_id in GMAIL_SYSTEM_LABEL_IDS:
        return True
    if label_id.startswith("CATEGORY_"):
        return True
    return False


def _with_backoff(
    fn: Callable[..., T],
    *args: Any,
    max_attempts: int = 5,
    **kwargs: Any,
) -> T:
    """Call fn with exponential backoff on retriable Gmail HTTP errors."""
    for attempt in range(max_attempts):
        try:
            return fn(*args, **kwargs)
        except HttpError as err:
            status = getattr(err.resp, "status", 0)
            if status not in RETRIABLE_STATUSES or attempt == max_attempts - 1:
                raise
            backoff = (2**attempt) + random.random()
            logger.warning(
                "Gmail API %s (%s); retrying in %.1fs (attempt %d/%d)",
                status,
                getattr(err.resp, "reason", "?"),
                backoff,
                attempt + 1,
                max_attempts,
            )
            time.sleep(backoff)
    raise RuntimeError("unreachable: max_attempts reached without raising")  # pragma: no cover


@dataclass(frozen=True)
class PullStats:
    labels: int
    unique_messages: int
    fetched: int
    skipped_cached: int


def _fetch_label_message_ids(
    client: GmailClient,
    label_name: str,
    max_per_label: int,
    page_size: int,
) -> list[str]:
    ids: list[str] = []
    page_token: str | None = None
    while len(ids) < max_per_label:
        remaining = max_per_label - len(ids)
        page = _with_backoff(
            client.list_messages,
            query=f'label:"{label_name}"',
            page_token=page_token,
            max_results=min(page_size, remaining),
        )
        for ref in page.get("messages", []):
            ids.append(ref["id"])
            if len(ids) >= max_per_label:
                break
        page_token = page.get("nextPageToken")
        if not page_token:
            break
    return ids


def _rebuild_index(raw_dir: Path) -> None:
    """Walk all cached message files and rewrite data/raw/index.jsonl atomically."""
    index_path = raw_dir / "index.jsonl"
    tmp = raw_dir / "index.jsonl.tmp"
    with tmp.open("w") as f:
        for msg_file in sorted(raw_dir.glob("*.json")):
            msg = json.loads(msg_file.read_text())
            f.write(
                json.dumps({"id": msg["id"], "labels": msg.get("labelIds", [])}) + "\n"
            )
    tmp.replace(index_path)


def pull(
    client: GmailClient,
    out_dir: Path,
    max_per_label: int = 2000,
    page_size: int = DEFAULT_PAGE_SIZE,
) -> PullStats:
    """Pull labeled messages into out_dir as one JSON per message."""
    out_dir.mkdir(parents=True, exist_ok=True)

    all_labels = _with_backoff(client.list_labels)
    user_labels = [label for label in all_labels if not is_system_label(label)]
    logger.info("Found %d user labels (of %d total)", len(user_labels), len(all_labels))

    unique_ids: set[str] = set()
    for label in user_labels:
        ids = _fetch_label_message_ids(client, label["name"], max_per_label, page_size)
        logger.debug("Label %s: %d message ids", label["name"], len(ids))
        unique_ids.update(ids)

    fetched = 0
    skipped_cached = 0
    for message_id in sorted(unique_ids):
        msg_path = out_dir / f"{message_id}.json"
        if msg_path.exists():
            skipped_cached += 1
            continue
        msg = _with_backoff(client.get_message, message_id, fmt="full")
        msg_path.write_text(json.dumps(msg))
        fetched += 1

    _rebuild_index(out_dir)

    return PullStats(
        labels=len(user_labels),
        unique_messages=len(unique_ids),
        fetched=fetched,
        skipped_cached=skipped_cached,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Pull labeled mail from Gmail into data/raw/."
    )
    parser.add_argument("--token", type=Path, default=Path("secrets/gmail-token.json"))
    parser.add_argument("--out", type=Path, default=Path("data/raw"))
    parser.add_argument("--max-per-label", type=int, default=2000)
    parser.add_argument("--page-size", type=int, default=DEFAULT_PAGE_SIZE)
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
    )

    creds = load_credentials(args.token)
    client = GmailClient(creds)
    stats = pull(
        client,
        args.out,
        max_per_label=args.max_per_label,
        page_size=args.page_size,
    )

    print(
        f"Pulled {stats.fetched} new messages "
        f"({stats.skipped_cached} already cached) across {stats.labels} labels; "
        f"{stats.unique_messages} unique ids total."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
