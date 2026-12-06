"""Publish the cloud app's inventory to the ledger relay, once; or report on it.

    PYTHONPATH=. python scripts/ledger_backfill.py status     # what is published, owed, stuck
    PYTHONPATH=. python scripts/ledger_backfill.py backfill   # register the cloud device, publish all
    PYTHONPATH=. python scripts/ledger_backfill.py deliver    # publish what is pending now

The database is the one the settings name (POSTGRES_* / DATABASE_URL).
`backfill` is idempotent: a second run enqueues and publishes nothing. It
prints counts only, never row contents. The same operations are available to
an admin over HTTP: POST /api/v1/ledger/cloud/backfill, GET .../cloud/status.
See docs/LEDGER_CLOUD_BRIDGE.md, "Production rollout".
"""
from __future__ import annotations

import asyncio
import json
import sys

from app.core.database import AsyncSessionLocal, engine
from app.services import ledger_publisher


async def main(command: str) -> int:
    async with AsyncSessionLocal() as session:
        async with session.begin():
            if command == "backfill":
                out = (await ledger_publisher.backfill(session)).as_dict()
            elif command == "deliver":
                out = (await ledger_publisher.deliver(session, limit=None)).as_dict()
            elif command == "status":
                out = await ledger_publisher.outbox_status(session)
            else:
                print(__doc__)
                return 2
    async with AsyncSessionLocal() as session:
        status = await ledger_publisher.outbox_status(session)
    await engine.dispose()
    print(json.dumps({"result": out, "status_after": status}, indent=2, default=str))
    return 1 if status["stuck"] else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "status")))
