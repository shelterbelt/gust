"""Featurize cached Gmail messages into count vectors + label matrix.

This module is the *contract* the TypeScript runtime (T13) must reproduce
byte-for-byte. Any change here demands a corresponding change there, and
both sides must continue to pass the parity fixtures at
tests/fixtures/messages/.

Featurization rules
-------------------
Given a Gmail message JSON (as returned by users.messages.get(format=full)):

1. Subject is read from the first `Subject` header (case-insensitive).

2. Body is the *visible* text of the message:
   - prefer the first `text/plain` MIME part anywhere in the payload tree
   - otherwise the first `text/html` part, with <script>/<style> contents
     dropped, all tags stripped, HTML entities decoded, whitespace
     collapsed
   - quoted-reply content is removed via heuristic: lines starting with
     `>` are dropped; everything from the first `On ... wrote:` line
     onward is truncated.

3. Subject and dequoted body are joined with a single space and tokenized
   using the regex `[A-Za-z][A-Za-z0-9]+`, with each match lowercased.
   Tokens whose length falls outside `[2, 30]` are discarded.

4. Each token contributes one count to the feature named `tok:<token>`.

5. The first `From` header is parsed: the address (lowercased) becomes
   `addr:<email>` and its domain becomes `dom:<domain>`, each with count 1.

6. If a `List-Id` header is present, feature `hdr:list-id` is set to 1;
   the value inside angle brackets becomes `lid:<value>` (lowercased).

7. If a `List-Unsubscribe` header is present, feature
   `hdr:list-unsubscribe` is set to 1.

The `prepare` function applies `extract_features` to every cached message,
drops labels with fewer than `min_examples_per_label` examples, builds a
vocab (sorted alphabetically for determinism), and writes:

  out_dir/
    features.npz       sparse count matrix (n_messages x n_features)
    labels.npz         sparse binary multi-label matrix (n_messages x n_labels)
    vocab.json         { feature_name: column_index }
    label_list.json    [label_id, ...] in column order
    message_ids.json   [message_id, ...] in row order
"""

from __future__ import annotations

import argparse
import base64
import html
import json
import logging
import re
import sys
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import scipy.sparse as sp

logger = logging.getLogger(__name__)


# Bumped whenever extract_features changes in a way that changes feature names
# or counts. The TS runtime checks this when loading an artifact.
FEATURIZATION_VERSION = 1

TOKEN_RE = re.compile(r"[A-Za-z][A-Za-z0-9]+")
EMAIL_RE = re.compile(r"([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})")
HTML_TAG_RE = re.compile(r"<[^>]+>")
HTML_SCRIPT_STYLE_RE = re.compile(
    r"<(script|style)[^>]*>.*?</\1\s*>",
    re.IGNORECASE | re.DOTALL,
)
WHITESPACE_RE = re.compile(r"\s+")
LIST_ID_VALUE_RE = re.compile(r"<([^>]+)>")
ON_WROTE_RE = re.compile(r"^\s*On .+ wrote:\s*$")

TOKEN_MIN_LEN = 2
TOKEN_MAX_LEN = 30


# ---- Tokenization --------------------------------------------------------


def tokenize(text: str) -> list[str]:
    """Lowercased tokens matching the documented regex + length window."""
    return [
        m.group(0).lower()
        for m in TOKEN_RE.finditer(text)
        if TOKEN_MIN_LEN <= len(m.group(0)) <= TOKEN_MAX_LEN
    ]


# ---- Header parsing ------------------------------------------------------


def extract_sender(from_header: str) -> tuple[str | None, str | None]:
    """Return (address, domain) lowercased, or (None, None) if no address."""
    m = EMAIL_RE.search(from_header)
    if not m:
        return None, None
    addr = m.group(1).lower()
    domain = addr.split("@", 1)[1] if "@" in addr else ""
    return addr, domain


def _header(headers: list[dict[str, str]], name: str) -> str | None:
    target = name.lower()
    for h in headers:
        if h.get("name", "").lower() == target:
            return h.get("value", "")
    return None


# ---- Body extraction -----------------------------------------------------


def _decode_body(part: dict[str, Any]) -> str:
    data = part.get("body", {}).get("data", "") or ""
    if not data:
        return ""
    padding = (-len(data)) % 4
    return base64.urlsafe_b64decode(data + "=" * padding).decode(
        "utf-8", errors="replace"
    )


def _find_part(payload: dict[str, Any], mime_type: str) -> dict[str, Any] | None:
    if payload.get("mimeType") == mime_type and payload.get("body", {}).get("data"):
        return payload
    for part in payload.get("parts") or []:
        found = _find_part(part, mime_type)
        if found is not None:
            return found
    return None


def _clean_html(raw: str) -> str:
    no_scripts = HTML_SCRIPT_STYLE_RE.sub(" ", raw)
    stripped = HTML_TAG_RE.sub(" ", no_scripts)
    decoded = html.unescape(stripped)
    return WHITESPACE_RE.sub(" ", decoded).strip()


def extract_body(payload: dict[str, Any]) -> str:
    plain = _find_part(payload, "text/plain")
    if plain is not None:
        return _decode_body(plain)
    html_part = _find_part(payload, "text/html")
    if html_part is not None:
        return _clean_html(_decode_body(html_part))
    return ""


def dequote(body: str) -> str:
    """Drop quoted lines and truncate at the 'On ... wrote:' marker."""
    kept: list[str] = []
    for line in body.splitlines():
        if line.lstrip().startswith(">"):
            continue
        if ON_WROTE_RE.match(line):
            break
        kept.append(line)
    return "\n".join(kept).strip()


# ---- Per-message feature extraction -------------------------------------


def extract_features(message: dict[str, Any]) -> dict[str, int]:
    """Return {feature_name: count} for one Gmail message JSON."""
    counts: Counter[str] = Counter()
    payload = message.get("payload") or {}
    headers = payload.get("headers") or []

    subject = _header(headers, "Subject") or ""
    body = dequote(extract_body(payload))

    for tok in tokenize(f"{subject} {body}"):
        counts[f"tok:{tok}"] += 1

    from_value = _header(headers, "From")
    if from_value:
        addr, domain = extract_sender(from_value)
        if addr:
            counts[f"addr:{addr}"] += 1
        if domain:
            counts[f"dom:{domain}"] += 1

    list_id = _header(headers, "List-Id")
    if list_id:
        counts["hdr:list-id"] += 1
        m = LIST_ID_VALUE_RE.search(list_id)
        if m:
            counts[f"lid:{m.group(1).lower()}"] += 1

    if _header(headers, "List-Unsubscribe") is not None:
        counts["hdr:list-unsubscribe"] += 1

    return dict(counts)


# ---- Whole-corpus prepare ------------------------------------------------


@dataclass(frozen=True)
class PrepareStats:
    messages: int
    vocab_size: int
    labels_kept: int
    labels_dropped: int


def _iter_messages(raw_dir: Path) -> Iterable[dict[str, Any]]:
    for p in sorted(raw_dir.glob("*.json")):
        if p.name == "index.jsonl":
            continue
        yield json.loads(p.read_text())


def prepare(
    raw_dir: Path,
    out_dir: Path,
    min_examples_per_label: int = 30,
) -> PrepareStats:
    out_dir.mkdir(parents=True, exist_ok=True)

    messages = list(_iter_messages(raw_dir))
    if not messages:
        raise ValueError(f"No messages found under {raw_dir}.")
    message_ids = [m["id"] for m in messages]

    label_counts: Counter[str] = Counter()
    for m in messages:
        for lbl in m.get("labelIds", []) or []:
            label_counts[lbl] += 1
    kept_labels = sorted(
        lbl for lbl, n in label_counts.items() if n >= min_examples_per_label
    )
    label_to_col = {lbl: i for i, lbl in enumerate(kept_labels)}
    dropped = len(label_counts) - len(kept_labels)
    logger.info(
        "Kept %d/%d labels (cutoff >= %d examples)",
        len(kept_labels),
        len(label_counts),
        min_examples_per_label,
    )

    per_message_features: list[dict[str, int]] = [extract_features(m) for m in messages]

    feature_names = sorted({name for feats in per_message_features for name in feats})
    vocab = {name: i for i, name in enumerate(feature_names)}

    rows, cols, data = [], [], []
    for row, feats in enumerate(per_message_features):
        for name, count in feats.items():
            rows.append(row)
            cols.append(vocab[name])
            data.append(count)
    features_matrix = sp.csr_matrix(
        (np.asarray(data, dtype=np.float64),
         (np.asarray(rows, dtype=np.int32), np.asarray(cols, dtype=np.int32))),
        shape=(len(messages), len(vocab)),
    )

    lrows, lcols = [], []
    for row, m in enumerate(messages):
        for lbl in m.get("labelIds", []) or []:
            col = label_to_col.get(lbl)
            if col is not None:
                lrows.append(row)
                lcols.append(col)
    labels_matrix = sp.csr_matrix(
        (np.ones(len(lrows), dtype=np.int8),
         (np.asarray(lrows, dtype=np.int32), np.asarray(lcols, dtype=np.int32))),
        shape=(len(messages), len(kept_labels)),
    )

    sp.save_npz(out_dir / "features.npz", features_matrix)
    sp.save_npz(out_dir / "labels.npz", labels_matrix)
    (out_dir / "vocab.json").write_text(json.dumps(vocab, sort_keys=True, indent=2))
    (out_dir / "label_list.json").write_text(json.dumps(kept_labels, indent=2))
    (out_dir / "message_ids.json").write_text(json.dumps(message_ids, indent=2))

    return PrepareStats(
        messages=len(messages),
        vocab_size=len(vocab),
        labels_kept=len(kept_labels),
        labels_dropped=dropped,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Featurize cached Gmail messages.")
    parser.add_argument("--raw", type=Path, default=Path("data/raw"))
    parser.add_argument("--out", type=Path, default=Path("data/prepared"))
    parser.add_argument("--min-examples", type=int, default=30)
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
    )

    stats = prepare(args.raw, args.out, min_examples_per_label=args.min_examples)
    print(
        f"Prepared {stats.messages} messages, "
        f"{stats.vocab_size} features, "
        f"{stats.labels_kept} labels kept "
        f"({stats.labels_dropped} dropped at < {args.min_examples} examples)."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
