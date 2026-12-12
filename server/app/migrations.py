from __future__ import annotations

from pathlib import Path

from alembic import command
from alembic.config import Config


def upgrade_database() -> None:
    server_root = Path(__file__).resolve().parents[1]
    configuration = Config(str(server_root / "alembic.ini"))
    configuration.set_main_option("script_location", str(server_root / "alembic"))
    # The CLI owns its log configuration. Inside the API leave the existing
    # application, HTTP access and diagnostics loggers untouched.
    configuration.attributes["configure_logging"] = False
    command.upgrade(configuration, "head")
