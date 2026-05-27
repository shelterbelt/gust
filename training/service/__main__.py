"""Entrypoint: `python -m training.service` builds settings from the environment
and serves the app with uvicorn. Kept thin so the app factory stays testable."""

from __future__ import annotations

from .app import create_app
from .config import Settings


def main() -> None:
    import logging

    import uvicorn

    # Root logging at INFO so APScheduler + the scheduler ("trainer.scheduler")
    # surface scheduled-retrain activity. uvicorn leaves the root logger alone
    # (it only configures its own loggers), so this handler persists.
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    settings = Settings.from_env()
    uvicorn.run(create_app(settings), host="0.0.0.0", port=settings.port)


if __name__ == "__main__":
    main()
