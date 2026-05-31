"""Local development entrypoint for the trainer HUD.

Thin wrapper over the production app run in GST_TRAINER_UI_AUTH=none mode (see
`register_local_session` in auth.py): no Google OAuth, every request is treated
as the local operator, so you can iterate on the HUD/CSS without configuring the
full prod env. The only thing this adds over `python -m training.service` with
auth=none is uvicorn --reload watching `training/service`.

Run with `make trainer-dev` or directly:

    .venv/bin/python -m training.service.dev

Visit http://127.0.0.1:8080. For real OAuth / production behavior,
use `make trainer-serve` (which calls `python -m training.service`).
"""

from __future__ import annotations

from .app import create_app
from .config import AUTH_NONE, MIN_SESSION_SECRET_LEN, Settings

_DEV_SECRET = "dev-secret-not-for-production-use".ljust(MIN_SESSION_SECRET_LEN, "x")

# auth=none wires the permissive loopback session (seeder + /auth login/logout
# stubs) for us, so this module no longer duplicates that plumbing.
app = create_app(Settings(session_secret=_DEV_SECRET, auth_mode=AUTH_NONE))


def main() -> None:
    import logging

    import uvicorn

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    uvicorn.run(
        "training.service.dev:app",
        host="127.0.0.1",
        port=8080,
        reload=True,
        reload_dirs=["training/service"],
    )


if __name__ == "__main__":
    main()
