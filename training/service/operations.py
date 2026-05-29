"""The operation allowlist and VERSION validation — the service's security spine.

The HUD ultimately runs `make <target>` subprocesses. To keep that surface
closed, the service can run *only* the operations named here, each mapped to a
fixed tuple of make targets, and the sole operator-supplied value (VERSION) is
constrained to a bare integer or YYYYMMDD. No operator string is ever
interpolated into a shell command.
"""

from __future__ import annotations

# Operation name → ordered make targets. The ONLY commands the service can run.
OPERATIONS: dict[str, tuple[str, ...]] = {
    "pull-data": ("pull-data",),
    "prepare": ("prepare",),
    "fit": ("fit",),
    "tune": ("tune",),
    "export": ("export",),
    "train": ("train",),  # full pipeline: pull-data → prepare → fit → tune → export
    "eval": ("eval",),
    "publish": ("publish",),  # promote: upload model-v{N}.json + overwrite current.json
    "train+publish": ("train", "publish"),
}


# How the HUD groups operations into visual sections. Within each group, ops are
# listed in the order they should be run.
OPERATION_GROUPS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("Discrete steps", ("pull-data", "prepare", "fit", "tune", "export", "eval", "publish")),
    ("Two-step", ("train", "publish")),
    ("One-click", ("train+publish",)),
)

# Cheap invariant: any op referenced by a group must exist in the allowlist.
assert all(
    op in OPERATIONS for _, ops in OPERATION_GROUPS for op in ops
), "OPERATION_GROUPS references an op not in OPERATIONS"


class UnknownOperationError(KeyError):
    """Raised when a requested operation is not in the allowlist."""


def resolve(operation: str) -> tuple[str, ...]:
    """Return the make targets for an allowlisted operation, else raise."""
    try:
        return OPERATIONS[operation]
    except KeyError as err:
        raise UnknownOperationError(operation) from err


def validate_version(raw: str) -> str:
    """Return `raw` if it is a bare int (≤6 digits) or YYYYMMDD, else raise.

    Rejects empty, non-numeric, and any shell-injection-shaped input before the
    value can reach a `make VERSION=...` invocation.
    """
    if raw.isdigit() and (len(raw) <= 6 or len(raw) == 8):
        return raw
    raise ValueError(f"invalid VERSION: {raw!r} (expected an integer or YYYYMMDD)")
