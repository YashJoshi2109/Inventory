"""Prepare a THROWAWAY database for the ledger phone e2e run (ledger/e2e-pwa).

Brings the schema to head with the real migration chain (it replays from an
empty database), empties the relay tables, and creates one user who can sign
in. Refuses to run with ENVIRONMENT=production, or against a
database whose name does not say "e2e" or "test", because it empties the
relay tables.

    POSTGRES_HOST=... POSTGRES_DB=relay_e2e PYTHONPATH=. python scripts/e2e_relay_db.py e2e-phone e2e-password-1
"""
from __future__ import annotations

import sys
from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.security import hash_password
from app.models.user import Role, User, UserRole

BACKEND = Path(__file__).resolve().parents[1]


def main(username: str, password: str) -> None:
    if settings.ENVIRONMENT == "production":
        raise SystemExit("refusing: ENVIRONMENT=production")
    if "e2e" not in settings.POSTGRES_DB and "test" not in settings.POSTGRES_DB:
        raise SystemExit(f"refusing: database {settings.POSTGRES_DB!r} is not named as a test database")
    # The real chain rather than create_all: migrations 013 and 014 install
    # the triggers that mint every event's and item's ledger identity, and a
    # schema built from the models alone would lack them.
    cfg = Config(str(BACKEND / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND / "migrations"))
    command.upgrade(cfg, "head")
    engine = create_engine(settings.DATABASE_URL_SYNC)
    with engine.begin() as conn:
        conn.execute(text("TRUNCATE ledger_rows, ledger_devices, ledger_outbox, ledger_location_map, "
                          "ledger_ingest, ledger_review, ledger_settings RESTART IDENTITY CASCADE"))
    with Session(engine) as s:
        role = s.query(Role).filter_by(name="viewer").one_or_none()
        if role is None:
            role = Role(name="viewer", description="read-only")
            s.add(role)
            s.flush()
        user = s.query(User).filter_by(username=username).one_or_none()
        if user is None:
            user = User(email=f"{username}@example.edu", username=username, full_name=username,
                        hashed_password=hash_password(password), is_active=True,
                        is_superuser=False, email_verified=True)
            s.add(user)
            s.flush()
            s.add(UserRole(user_id=user.id, role_id=role.id))
        else:
            user.hashed_password = hash_password(password)
            user.is_active = True
        s.commit()
    print(f"e2e database ready: {settings.POSTGRES_DB}, user {username}")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "e2e-phone",
         sys.argv[2] if len(sys.argv) > 2 else "e2e-password-1")
