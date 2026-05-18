"""Tests for the featurization pipeline.

The per-message extractor (extract_features) is the contract that the TS
runtime (T13) must reproduce byte-for-byte. These tests pin its behaviour
on a small fixture corpus committed at tests/fixtures/messages/.
"""

from __future__ import annotations

import base64
import json
from pathlib import Path
from typing import Any

import scipy.sparse as sp

from training.prepare import (
    PrepareStats,
    dequote,
    extract_features,
    extract_sender,
    prepare,
    tokenize,
)

FIXTURE_DIR = Path("tests/fixtures/messages")


# ---- tokenize ------------------------------------------------------------


class TestTokenize:
    def test_lowercases_and_splits_on_word_boundaries(self) -> None:
        assert tokenize("Hello, World! Goodbye.") == ["hello", "world", "goodbye"]

    def test_drops_pure_numeric_tokens(self) -> None:
        assert tokenize("Order 12345 confirmed") == ["order", "confirmed"]

    def test_keeps_alphanumeric_starting_with_letter(self) -> None:
        assert tokenize("v2 release abc123") == ["v2", "release", "abc123"]

    def test_drops_tokens_shorter_than_2_chars(self) -> None:
        assert tokenize("a I am here") == ["am", "here"]

    def test_drops_tokens_longer_than_30_chars(self) -> None:
        long_tok = "a" + "b" * 30  # 31 chars
        assert tokenize(f"{long_tok} short") == ["short"]

    def test_empty_input_returns_empty_list(self) -> None:
        assert tokenize("") == []


# ---- extract_sender ------------------------------------------------------


class TestExtractSender:
    def test_extracts_from_display_name_form(self) -> None:
        addr, domain = extract_sender("Amazon Orders <orders@amazon.com>")
        assert addr == "orders@amazon.com"
        assert domain == "amazon.com"

    def test_extracts_from_bare_address(self) -> None:
        addr, domain = extract_sender("alice@friends.com")
        assert addr == "alice@friends.com"
        assert domain == "friends.com"

    def test_lowercases_address_and_domain(self) -> None:
        addr, domain = extract_sender("CamelCase <Alice@Friends.COM>")
        assert addr == "alice@friends.com"
        assert domain == "friends.com"

    def test_returns_none_when_no_address_found(self) -> None:
        assert extract_sender("no address here") == (None, None)


# ---- dequote -------------------------------------------------------------


class TestDequote:
    def test_drops_quoted_lines(self) -> None:
        assert dequote("Hello\n> quoted line\nBye") == "Hello\nBye"

    def test_truncates_at_on_wrote_marker(self) -> None:
        body = "Sounds great!\nOn Mon, Jan 1, Alice wrote:\n> Want to come?"
        assert dequote(body) == "Sounds great!"

    def test_passes_through_when_no_quoting(self) -> None:
        assert dequote("Just a normal email.") == "Just a normal email."


# ---- extract_features: fixture-by-fixture --------------------------------


def _load_fixture(name: str) -> dict[str, Any]:
    return json.loads((FIXTURE_DIR / f"{name}.json").read_text())


class TestExtractFeaturesM1Receipt:
    """m1: text/plain receipt from amazon.com, no list headers."""

    def setup_method(self) -> None:
        self.features = extract_features(_load_fixture("m1"))

    def test_extracts_sender_address_and_domain(self) -> None:
        assert self.features.get("addr:orders@amazon.com") == 1
        assert self.features.get("dom:amazon.com") == 1

    def test_extracts_subject_and_body_tokens(self) -> None:
        # subject: "Your order has shipped" -> order x1, shipped x1
        # body:    "Thank you for your order #12345. Your order total was
        #           42.99 USD. Shipped via UPS ..." -> order x2, shipped x1
        assert self.features.get("tok:order") == 3
        assert self.features.get("tok:shipped") == 2
        assert self.features.get("tok:total") == 1
        assert self.features.get("tok:thank") == 1

    def test_drops_pure_numeric_tokens(self) -> None:
        assert "tok:12345" not in self.features
        assert "tok:42" not in self.features

    def test_no_list_header_features(self) -> None:
        assert "hdr:list-id" not in self.features
        assert "hdr:list-unsubscribe" not in self.features


class TestExtractFeaturesM2Newsletter:
    """m2: newsletter with List-Id and List-Unsubscribe headers."""

    def setup_method(self) -> None:
        self.features = extract_features(_load_fixture("m2"))

    def test_list_id_header_present(self) -> None:
        assert self.features.get("hdr:list-id") == 1

    def test_list_id_value_extracted(self) -> None:
        assert self.features.get("lid:weekly.example-news.com") == 1

    def test_list_unsubscribe_header_present(self) -> None:
        assert self.features.get("hdr:list-unsubscribe") == 1

    def test_sender_features(self) -> None:
        assert self.features.get("addr:weekly@example-news.com") == 1
        assert self.features.get("dom:example-news.com") == 1


class TestExtractFeaturesM3Reply:
    """m3: reply that includes a quoted block — must be dropped."""

    def setup_method(self) -> None:
        self.features = extract_features(_load_fixture("m3"))

    def test_keeps_top_reply_tokens(self) -> None:
        assert self.features.get("tok:sounds") == 1
        assert self.features.get("tok:great") == 1

    def test_drops_quoted_block_tokens(self) -> None:
        assert "tok:want" not in self.features
        assert "tok:party" not in self.features
        assert "tok:snacks" not in self.features

    def test_drops_on_wrote_line(self) -> None:
        # "On Mon, Jan 1, Alice wrote:" must not leak through.
        assert "tok:alice" not in self.features
        assert "tok:wrote" not in self.features


class TestExtractFeaturesM4Html:
    """m4: HTML-only body. Tags stripped, script content dropped."""

    def setup_method(self) -> None:
        self.features = extract_features(_load_fixture("m4"))

    def test_strips_html_tags_and_keeps_visible_text(self) -> None:
        # subject: "Big Sale this weekend" -> big x1, sale x1
        # body (html stripped): "Big Sale! 50% off everything this weekend.
        #                        Shop now ." -> big x1, sale x1, shop x1
        assert self.features.get("tok:big") == 2
        assert self.features.get("tok:sale") == 2
        assert self.features.get("tok:shop") == 1

    def test_drops_script_content(self) -> None:
        assert "tok:alert" not in self.features

    def test_does_not_leak_tag_names(self) -> None:
        for tag in ("html", "body", "script"):
            assert f"tok:{tag}" not in self.features


# ---- determinism ---------------------------------------------------------


def test_extract_features_is_deterministic() -> None:
    msg = _load_fixture("m1")
    assert extract_features(msg) == extract_features(msg)


# ---- prepare end-to-end --------------------------------------------------


def _write_synthetic_raw(
    raw_dir: Path,
    msg_id: str,
    label_ids: list[str],
    subject: str = "test",
    body: str = "test body",
) -> None:
    payload = {
        "mimeType": "text/plain",
        "headers": [
            {"name": "From", "value": f"sender-{msg_id}@example.com"},
            {"name": "Subject", "value": subject},
        ],
        "body": {
            "size": len(body),
            "data": base64.urlsafe_b64encode(body.encode()).decode().rstrip("="),
        },
    }
    (raw_dir / f"{msg_id}.json").write_text(
        json.dumps({
            "id": msg_id,
            "threadId": f"t-{msg_id}",
            "labelIds": label_ids,
            "payload": payload,
        })
    )


class TestPrepare:
    def _setup_corpus(self, tmp_path: Path) -> Path:
        raw = tmp_path / "raw"
        raw.mkdir()
        # 30 messages of Label_A — meets min-examples cutoff
        for i in range(30):
            _write_synthetic_raw(raw, f"a{i}", ["Label_A"], body=f"alpha word {i}")
        # 5 messages of Label_B — below cutoff
        for i in range(5):
            _write_synthetic_raw(raw, f"b{i}", ["Label_B"], body=f"beta word {i}")
        return raw

    def test_filters_labels_below_min_examples(self, tmp_path: Path) -> None:
        raw = self._setup_corpus(tmp_path)
        out = tmp_path / "prepared"
        stats: PrepareStats = prepare(raw, out, min_examples_per_label=30)

        labels = json.loads((out / "label_list.json").read_text())
        assert labels == ["Label_A"]
        assert stats.labels_kept == 1
        assert stats.labels_dropped == 1

    def test_writes_all_expected_artifacts(self, tmp_path: Path) -> None:
        raw = self._setup_corpus(tmp_path)
        out = tmp_path / "prepared"
        prepare(raw, out, min_examples_per_label=30)

        expected = (
            "features.npz",
            "labels.npz",
            "vocab.json",
            "label_list.json",
            "message_ids.json",
        )
        for f in expected:
            assert (out / f).exists(), f"missing {f}"

    def test_matrix_dimensions_match_corpus(self, tmp_path: Path) -> None:
        raw = self._setup_corpus(tmp_path)
        out = tmp_path / "prepared"
        prepare(raw, out, min_examples_per_label=30)

        features = sp.load_npz(out / "features.npz")
        labels = sp.load_npz(out / "labels.npz")
        vocab = json.loads((out / "vocab.json").read_text())
        message_ids = json.loads((out / "message_ids.json").read_text())

        assert features.shape == (35, len(vocab))  # 30 A + 5 B
        assert labels.shape == (35, 1)  # only Label_A kept
        assert len(message_ids) == 35

    def test_vocab_is_sorted_alphabetically_for_determinism(self, tmp_path: Path) -> None:
        raw = self._setup_corpus(tmp_path)
        out = tmp_path / "prepared"
        prepare(raw, out, min_examples_per_label=30)

        vocab = json.loads((out / "vocab.json").read_text())
        names_in_index_order = [
            name for name, _ in sorted(vocab.items(), key=lambda kv: kv[1])
        ]
        assert names_in_index_order == sorted(names_in_index_order)

    def test_runs_are_reproducible(self, tmp_path: Path) -> None:
        raw = self._setup_corpus(tmp_path)
        out1 = tmp_path / "prepared1"
        out2 = tmp_path / "prepared2"
        prepare(raw, out1, min_examples_per_label=30)
        prepare(raw, out2, min_examples_per_label=30)

        assert (out1 / "vocab.json").read_bytes() == (out2 / "vocab.json").read_bytes()
        assert (out1 / "label_list.json").read_bytes() == (out2 / "label_list.json").read_bytes()
        assert (out1 / "message_ids.json").read_bytes() == (out2 / "message_ids.json").read_bytes()

        f1 = sp.load_npz(out1 / "features.npz")
        f2 = sp.load_npz(out2 / "features.npz")
        l1 = sp.load_npz(out1 / "labels.npz")
        l2 = sp.load_npz(out2 / "labels.npz")
        assert (f1 != f2).nnz == 0
        assert (l1 != l2).nnz == 0

    def test_correctly_marks_label_membership_in_matrix(self, tmp_path: Path) -> None:
        raw = tmp_path / "raw"
        raw.mkdir()
        # Two labels, both above cutoff, with controlled membership.
        for i in range(30):
            _write_synthetic_raw(raw, f"a{i}", ["Label_A"], body=f"a body {i}")
        for i in range(30):
            _write_synthetic_raw(raw, f"b{i}", ["Label_B"], body=f"b body {i}")
        # 10 multi-label messages
        for i in range(10):
            _write_synthetic_raw(raw, f"ab{i}", ["Label_A", "Label_B"], body=f"ab body {i}")

        out = tmp_path / "prepared"
        prepare(raw, out, min_examples_per_label=30)

        labels = sp.load_npz(out / "labels.npz").toarray()
        label_list = json.loads((out / "label_list.json").read_text())
        message_ids = json.loads((out / "message_ids.json").read_text())
        a_col = label_list.index("Label_A")
        b_col = label_list.index("Label_B")

        # Each multi-label message should have both columns set.
        for i in range(10):
            row = message_ids.index(f"ab{i}")
            assert labels[row, a_col] == 1
            assert labels[row, b_col] == 1


