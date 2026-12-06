"""Seed a THROWAWAY e2e database with a lab inventory and publish it; or clear the relay.

    PYTHONPATH=. python scripts/e2e_seed_inventory.py seed    # fixture + backfill, prints counts
    PYTHONPATH=. python scripts/e2e_seed_inventory.py reset   # empty the relay, outbox and two-way state
    PYTHONPATH=. python scripts/e2e_seed_inventory.py admin NAME PASSWORD   # an admin who can sign in

Used by ledger/e2e-pwa/inventory.spec.ts and twoway.spec.ts. The inventory is
scripts/ledger_fixture.py: invented, in production's shape. Refuses to run
with ENVIRONMENT=production or against a database whose name does not say
"e2e" or "test", because `reset` empties the relay.
"""
from __future__ import annotations

import asyncio
import json
import sys

from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.database import AsyncSessionLocal
from app.core.database import engine as async_engine
from app.core.security import hash_password
from app.models.user import User
from app.services import ledger_publisher
from scripts.ledger_fixture import seed


async def _backfill() -> dict:
    async with AsyncSessionLocal() as session:
        async with session.begin():
            report = await ledger_publisher.backfill(session)
    await async_engine.dispose()
    return report.as_dict()


def _admin(eng, username: str, password: str) -> None:
    with Session(eng) as s:
        user = s.query(User).filter_by(username=username).one_or_none()
        if user is None:
            s.add(User(email=f"{username}@example.edu", username=username, full_name=username,
                       hashed_password=hash_password(password), is_active=True, is_superuser=True,
                       email_verified=True))
        else:
            user.hashed_password, user.is_active, user.is_superuser = hash_password(password), True, True
        s.commit()
    print(json.dumps({"admin": username}))


def main(command: str, args: list[str]) -> None:
    if settings.ENVIRONMENT == "production":
        raise SystemExit("refusing: ENVIRONMENT=production")
    if "e2e" not in settings.POSTGRES_DB and "test" not in settings.POSTGRES_DB:
        raise SystemExit(f"refusing: database {settings.POSTGRES_DB!r} is not named as a test database")
    eng = create_engine(settings.DATABASE_URL_SYNC)
    if command == "reset":
        with eng.begin() as conn:
            conn.execute(text("TRUNCATE ledger_rows, ledger_devices, ledger_outbox, ledger_location_map, "
                              "ledger_ingest, ledger_review, ledger_settings RESTART IDENTITY CASCADE"))
        print(json.dumps({"reset": True}))
        return
    if command == "admin" and len(args) == 2:
        _admin(eng, *args)
        return
    if command != "seed":
        raise SystemExit(__doc__)
    with eng.begin() as conn:
        seed(conn)
    print(json.dumps(asyncio.run(_backfill()), default=str))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "seed", sys.argv[2:])
