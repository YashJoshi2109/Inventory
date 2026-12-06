"""Seed a THROWAWAY e2e database with a lab inventory and publish it; or clear the relay.

    PYTHONPATH=. python scripts/e2e_seed_inventory.py seed    # fixture + backfill, prints counts
    PYTHONPATH=. python scripts/e2e_seed_inventory.py reset   # empty the relay and the outbox

Used by ledger/e2e-pwa/inventory.spec.ts. The inventory is
scripts/ledger_fixture.py: invented, in production's shape. Refuses to run
with ENVIRONMENT=production or against a database whose name does not say
"e2e" or "test", because `reset` empties the relay.
"""
from __future__ import annotations

import asyncio
import json
import sys

from sqlalchemy import create_engine, text

from app.core.config import settings
from app.core.database import AsyncSessionLocal, engine as async_engine
from app.services import ledger_publisher
from scripts.ledger_fixture import seed


async def _backfill() -> dict:
    async with AsyncSessionLocal() as session:
        async with session.begin():
            report = await ledger_publisher.backfill(session)
    await async_engine.dispose()
    return report.as_dict()


def main(command: str) -> None:
    if settings.ENVIRONMENT == "production":
        raise SystemExit("refusing: ENVIRONMENT=production")
    if "e2e" not in settings.POSTGRES_DB and "test" not in settings.POSTGRES_DB:
        raise SystemExit(f"refusing: database {settings.POSTGRES_DB!r} is not named as a test database")
    eng = create_engine(settings.DATABASE_URL_SYNC)
    if command == "reset":
        with eng.begin() as conn:
            conn.execute(text("TRUNCATE ledger_rows, ledger_devices, ledger_outbox, ledger_location_map "
                              "RESTART IDENTITY CASCADE"))
        print(json.dumps({"reset": True}))
        return
    if command != "seed":
        raise SystemExit(__doc__)
    with eng.begin() as conn:
        seed(conn)
    print(json.dumps(asyncio.run(_backfill()), default=str))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "seed")
