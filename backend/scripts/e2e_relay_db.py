"""Prepare a THROWAWAY database for the ledger phone e2e run (ledger/e2e-pwa).

Creates the schema from the models (a fresh database cannot run the alembic
chain from 001: an older revision drops a constraint by a name that only
existed on the original database), empties the relay tables, and creates one
user who can sign in. Refuses to run with ENVIRONMENT=production, or against a
database whose name does not say "e2e" or "test", because it empties the
relay tables.

    POSTGRES_HOST=... POSTGRES_DB=relay_e2e PYTHONPATH=. python scripts/e2e_relay_db.py e2e-phone e2e-password-1
"""
from __future__ import annotations

import sys

from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.database import Base
from app.core.security import hash_password
import app.models  # noqa: F401  (registers every table)
from app.models.user import Role, User, UserRole


def main(username: str, password: str) -> None:
    if settings.ENVIRONMENT == "production":
        raise SystemExit("refusing: ENVIRONMENT=production")
    if "e2e" not in settings.POSTGRES_DB and "test" not in settings.POSTGRES_DB:
        raise SystemExit(f"refusing: database {settings.POSTGRES_DB!r} is not named as a test database")
    engine = create_engine(settings.DATABASE_URL_SYNC)
    Base.metadata.create_all(engine)
    with engine.begin() as conn:
        conn.execute(text("TRUNCATE ledger_rows, ledger_devices RESTART IDENTITY CASCADE"))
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
