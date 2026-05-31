"""Tests for the operation allowlist and VERSION validation.

These two functions are the security spine of the service: the HUD shells out to
`make`, so the only commands that can run are the fixed allowlist, and the only
operator-supplied value (VERSION) must be a bare int or YYYYMMDD — never anything
that could reach the shell as an argument or injection.
"""

from __future__ import annotations

import pytest

from training.service.operations import (
    OPERATIONS,
    UnknownOperationError,
    resolve,
    validate_version,
)


class TestResolve:
    @pytest.mark.parametrize(
        ("operation", "targets"),
        [
            ("pull-data", ("pull-data",)),
            ("prepare", ("prepare",)),
            ("fit", ("fit",)),
            ("tune", ("tune",)),
            ("export", ("export",)),
            ("train", ("train",)),
            ("eval", ("eval",)),
            ("publish", ("publish",)),
            ("train+publish", ("train", "publish")),
        ],
    )
    def test_known_operations_resolve_to_make_targets(
        self, operation: str, targets: tuple[str, ...]
    ) -> None:
        assert resolve(operation) == targets

    def test_every_operation_in_allowlist_resolves(self) -> None:
        for operation in OPERATIONS:
            assert resolve(operation) == OPERATIONS[operation]

    def test_unknown_operation_raises(self) -> None:
        with pytest.raises(UnknownOperationError, match="bogus"):
            resolve("bogus")

    def test_operation_is_not_shell_interpolatable(self) -> None:
        # An attacker-supplied op name must never be treated as a command.
        with pytest.raises(UnknownOperationError):
            resolve("train; rm -rf /")


class TestValidateVersion:
    @pytest.mark.parametrize("raw", ["1", "42", "123456", "20260526"])
    def test_accepts_int_or_yyyymmdd(self, raw: str) -> None:
        assert validate_version(raw) == raw

    @pytest.mark.parametrize(
        "raw",
        [
            "",
            "   ",
            "abc",
            "v1",
            "1.0",
            "1; rm -rf /",
            "$(date)",
            "2026-05-26",
            "1234567",  # 7 digits: neither a small int nor YYYYMMDD
        ],
    )
    def test_rejects_non_version_input(self, raw: str) -> None:
        with pytest.raises(ValueError, match="VERSION"):
            validate_version(raw)
