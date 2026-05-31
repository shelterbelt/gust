"""One-time OAuth flow that writes secrets/gmail-token.json.

Usage:
    python -m training.auth [--client-secrets PATH] [--token-out PATH]

The client-secrets file is downloaded from the GCP console
(APIs & Services -> Credentials -> OAuth 2.0 Client ID -> Download JSON).
The resulting token file is shared read-only with the TS runtime; see
docs/setup.md for the format.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from google_auth_oauthlib.flow import InstalledAppFlow

from training.gmail import GMAIL_SCOPES

DEFAULT_CLIENT_SECRETS = Path("secrets/gmail-oauth-client.json")
DEFAULT_TOKEN_OUT = Path("secrets/gmail-token.json")


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Run Gmail OAuth installed-app flow."
    )
    parser.add_argument(
        "--client-secrets",
        type=Path,
        default=DEFAULT_CLIENT_SECRETS,
        help=f"Path to OAuth client secrets JSON (default: {DEFAULT_CLIENT_SECRETS}).",
    )
    parser.add_argument(
        "--token-out",
        type=Path,
        default=DEFAULT_TOKEN_OUT,
        help=f"Where to write the authorized-user token (default: {DEFAULT_TOKEN_OUT}).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)

    if not args.client_secrets.exists():
        print(
            f"Client secrets file not found: {args.client_secrets}\n"
            "Download it from the GCP console (APIs & Services -> Credentials\n"
            "-> OAuth 2.0 Client ID -> Download JSON) and place it at the path\n"
            "above, or pass --client-secrets to point at it.",
            file=sys.stderr,
        )
        return 1

    flow = InstalledAppFlow.from_client_secrets_file(
        str(args.client_secrets), GMAIL_SCOPES
    )
    creds = flow.run_local_server(port=0)
    args.token_out.parent.mkdir(parents=True, exist_ok=True)
    args.token_out.write_text(creds.to_json())
    args.token_out.chmod(0o600)
    print(f"Wrote token to {args.token_out} (mode 0600).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
